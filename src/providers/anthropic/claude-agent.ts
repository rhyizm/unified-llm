import Anthropic from '@anthropic-ai/sdk';
import { accumulateUsage } from '../../utils/token-utils.js';
import { Thread } from '../../thread.js';
import type { AgentCallOptions, Logger, StructuredOutput } from '../../types/index.js';
import type { Usage } from '../../types/usage.js';
import { logTimed, NOOP_LOGGER } from '../../utils/logging.js';
import { Clock, createDefaultClock } from '../../utils/timing.js';
import type { OpenAiTool } from '../../utils/mcp/mcp-tool-catalog.js';
import {
  executeToolCalls,
  type LocalToolHandler,
  type NormalizedToolCall,
} from '../../utils/tools/execute-tool-calls.js';
import { prepareAgentTools } from '../../utils/tools/prepare-agent-tools.js';

type AnthropicTextBlock = {
  type: 'text';
  text: string;
};

type AnthropicToolUseBlock = {
  type: 'tool_use';
  id: string;
  name: string;
  input?: Record<string, unknown>;
};

type AnthropicToolResultBlock = {
  type: 'tool_result';
  tool_use_id: string;
  content: string;
  is_error?: boolean;
};

type AnthropicContentBlock =
  | AnthropicTextBlock
  | AnthropicToolUseBlock
  | AnthropicToolResultBlock;

type AnthropicMessageParam = {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
};

type AnthropicTool = {
  name: string;
  description?: string;
  input_schema: unknown;
};

type ClaudeStreamDecoratedResponse = Anthropic.Message & {
  __accumulatedText?: string;
};

function sanitizeAssistantContent(
  blocks: AnthropicContentBlock[],
): AnthropicContentBlock[] {
  return blocks.map((block) => {
    if (block.type === 'text') {
      return { type: 'text', text: block.text };
    }
    if (block.type === 'tool_use') {
      return {
        type: 'tool_use',
        id: block.id,
        name: block.name,
        input: block.input,
      };
    }
    return {
      type: 'tool_result',
      tool_use_id: block.tool_use_id,
      content: block.content,
      is_error: block.is_error,
    };
  });
}

function createLocalId(prefix: string) {
  return `${prefix}_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

function openAiToolsToAnthropicTools(openAiTools: OpenAiTool[]): AnthropicTool[] {
  return openAiTools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters ?? { type: 'object', properties: {} },
  }));
}

function coerceTextFromOpenAiContent(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (!c || typeof c !== 'object') return '';
        if (typeof (c as any).text === 'string') return (c as any).text;
        return '';
      })
      .filter((t) => t.length > 0)
      .join('');
  }
  return '';
}

function toAnthropicSystemAndMessagesFromBaseInput(baseInput: any[]): {
  system?: string;
  messages: AnthropicMessageParam[];
} {
  const systemTexts: string[] = [];
  const messages: AnthropicMessageParam[] = [];

  const pushText = (role: 'user' | 'assistant', text: string) => {
    const trimmed = text ?? '';
    if (!trimmed) return;
    messages.push({
      role,
      content: [{ type: 'text', text: trimmed }],
    });
  };

  for (const item of baseInput) {
    if (typeof item === 'string') {
      pushText('user', item);
      continue;
    }
    if (!item || typeof item !== 'object') continue;

    const roleRaw = (item as any).role;
    const typeRaw = (item as any).type;

    if (roleRaw === 'system' || roleRaw === 'developer') {
      const text = coerceTextFromOpenAiContent((item as any).content);
      if (text) systemTexts.push(text);
      continue;
    }

    if (typeRaw === 'message') {
      const role =
        (item as any).role === 'assistant'
          ? 'assistant'
          : (item as any).role === 'user'
            ? 'user'
            : undefined;

      const contentArr = Array.isArray((item as any).content) ? (item as any).content : [];
      const text = contentArr
        .filter((c: any) => c?.type === 'output_text' && typeof c.text === 'string')
        .map((c: any) => c.text)
        .join('');

      if (role && text) pushText(role, text);
      continue;
    }

    if (roleRaw === 'user' || roleRaw === 'assistant') {
      const role: 'user' | 'assistant' = roleRaw === 'assistant' ? 'assistant' : 'user';
      const text = coerceTextFromOpenAiContent((item as any).content);
      if (text) pushText(role, text);
    }
  }

  const system = systemTexts.length > 0 ? systemTexts.join('\n') : undefined;
  return { system, messages };
}

function applyStructuredOutputSystemSuffix(
  system: string | undefined,
  structuredOutput?: StructuredOutput,
): string | undefined {
  if (!structuredOutput || structuredOutput.format?.type !== 'json_schema') {
    return system;
  }
  const schemaJson = JSON.stringify(structuredOutput.format.schema, null, 2);
  const suffix = `\n\nRespond ONLY with JSON that matches this schema:\n${schemaJson}`;
  return system ? `${system}${suffix}` : suffix;
}

function getOutputText(response: any): string {
  if (typeof response?.__accumulatedText === 'string') {
    return response.__accumulatedText;
  }

  const blocks = Array.isArray(response?.content) ? response.content : [];
  const texts = blocks
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text);
  if (texts.length > 0) return texts.join('');

  throw new Error('No text output found in Claude result.');
}

function extractToolUses(response: any): AnthropicToolUseBlock[] {
  const blocks = Array.isArray(response?.content) ? response.content : [];
  return blocks
    .filter((block: any) => block?.type === 'tool_use' && typeof block.name === 'string')
    .map((block: any) => ({
      type: 'tool_use',
      id: String(block.id ?? ''),
      name: block.name,
      input:
        block.input && typeof block.input === 'object' && !Array.isArray(block.input)
          ? (block.input as Record<string, unknown>)
          : {},
    }))
    .filter((block: AnthropicToolUseBlock) => block.id.length > 0);
}

async function readClaudeStream(
  stream: AsyncIterable<any>,
  opts: {
    sseCallback?: (event: any) => void;
    model: string;
  },
): Promise<ClaudeStreamDecoratedResponse> {
  const { sseCallback, model } = opts;
  const canProgress = typeof sseCallback === 'function';

  const contentBlocks: any[] = [];
  let accumulatedText = '';
  let stopReason: string | null = null;
  let messageId: string | undefined;
  let usage: any;

  const emitDelta = (delta: string) => {
    if (!canProgress || !delta) return;
    sseCallback!({ type: 'response.output_text.delta', delta });
  };

  for await (const chunk of stream) {
    if (chunk.type === 'message_start') {
      const message = chunk.message ?? {};
      messageId = messageId ?? message.id;
      if (message.usage) usage = message.usage;
      continue;
    }

    if (chunk.type === 'content_block_start') {
      contentBlocks.push({ ...chunk.content_block });
      continue;
    }

    if (chunk.type === 'content_block_delta') {
      const blockIndex = chunk.index;
      if (blockIndex < contentBlocks.length) {
        const block = contentBlocks[blockIndex];
        if (block.type === 'text' && chunk.delta?.type === 'text_delta') {
          block.text = (block.text || '') + chunk.delta.text;
          accumulatedText += chunk.delta.text;
          emitDelta(chunk.delta.text);
        } else if (block.type === 'tool_use' && chunk.delta?.type === 'input_json_delta') {
          block._rawInput = (block._rawInput || '') + chunk.delta.partial_json;
        }
      }
      continue;
    }

    if (chunk.type === 'content_block_stop') {
      const blockIndex = chunk.index;
      if (blockIndex < contentBlocks.length) {
        const block = contentBlocks[blockIndex];
        if (block.type === 'tool_use' && block._rawInput) {
          try {
            block.input = JSON.parse(block._rawInput);
          } catch {
            block.input = {};
          }
          delete block._rawInput;
        }
      }
      continue;
    }

    if (chunk.type === 'message_delta') {
      if (chunk.delta?.stop_reason) {
        stopReason = chunk.delta.stop_reason;
      }
      if (chunk.usage) usage = chunk.usage;
      continue;
    }
  }

  const response: ClaudeStreamDecoratedResponse = {
    id: messageId ?? createLocalId('claude_msg'),
    model,
    role: 'assistant',
    content: contentBlocks,
    stop_reason: stopReason,
    usage: usage ?? { input_tokens: 0, output_tokens: 0 },
    type: 'message',
    __accumulatedText: accumulatedText,
  } as ClaudeStreamDecoratedResponse;

  if (canProgress) {
    sseCallback!({ type: 'response.completed', response });
  }

  return response;
}

async function callClaudeMessages(
  client: Anthropic,
  body: Anthropic.MessageCreateParams,
  opts: {
    isStream?: boolean;
    sseCallback?: (event: any) => void;
    signal?: AbortSignal;
  },
): Promise<Anthropic.Message> {
  const { isStream, sseCallback, signal } = opts;

  if (!isStream) {
    return (await client.messages.create(
      { ...body, stream: false },
      signal ? { signal } : undefined,
    )) as Anthropic.Message;
  }

  const stream = await client.messages.create(
    { ...body, stream: true },
    signal ? { signal } : undefined,
  );
  return await readClaudeStream(stream as AsyncIterable<any>, {
    sseCallback,
    model: body.model as string,
  });
}

type TruncationOption = string;
type TemperatureOption = number;

async function runToolCallingLoop(options: {
  baseInput: any[];
  openAiTools: OpenAiTool[];
  toolNameToClient: Map<string, any>;
  localToolHandlers?: Map<string, LocalToolHandler>;
  usage: Usage;
  model: string;
  apiKey: string;
  isStream?: boolean;
  thread?: Thread;
  structuredOutput?: StructuredOutput;
  temperature?: TemperatureOption;
  truncation?: TruncationOption;
  sseCallback?: (event: any) => void;
  signal?: AbortSignal;
  logger: Logger;
  clock: Clock;
}): Promise<Anthropic.Message> {
  const {
    baseInput,
    openAiTools,
    toolNameToClient,
    localToolHandlers,
    usage,
    model,
    apiKey,
    isStream,
    thread,
    structuredOutput,
    temperature,
    sseCallback,
    signal,
    logger,
    clock,
  } = options;

  const maxLoops = Number(process.env.RESPONSES_MAX_LOOPS) || 10;
  const client = new Anthropic({ apiKey });

  let initialInput = baseInput;
  try {
    if (thread && typeof (thread as any).buildRequestContextForResponsesAPI === 'function') {
      const ctx = (thread as any).buildRequestContextForResponsesAPI(baseInput);
      if (ctx && Array.isArray(ctx.input)) initialInput = ctx.input;
    }
  } catch {
    // ignore
  }

  const { system: baseSystem, messages: baseMessages } =
    toAnthropicSystemAndMessagesFromBaseInput(initialInput);

  const system = applyStructuredOutputSystemSuffix(baseSystem, structuredOutput);

  const tools = openAiToolsToAnthropicTools(openAiTools);

  let messages: AnthropicMessageParam[] =
    baseMessages.length > 0 ? [...baseMessages] : [{ role: 'user', content: [{ type: 'text', text: '' }] }];

  let lastResponse: Anthropic.Message | null = null;

  for (let loop = 0; loop < maxLoops; loop++) {
    const response = await logTimed(
      logger,
      clock,
      'llm.step.completed',
      { model, loop },
      async () =>
        callClaudeMessages(
          client,
          {
            model: model as Anthropic.Model,
            messages: messages as any,
            system: system,
            tools: tools.length > 0 ? (tools as any) : undefined,
            max_tokens: 4096,
            temperature,
          },
          {
            isStream,
            sseCallback,
            signal,
          },
        ),
      'info',
    );

    logger.debug('claude.api.result', {
      responseJson: JSON.stringify(response, null, 2),
    });

    accumulateUsage(usage, response?.usage);
    lastResponse = response;

    const toolUses = extractToolUses(response);
    if (toolUses.length === 0) {
      break;
    }

    const normalizedCalls: NormalizedToolCall[] = toolUses.map((toolUse) => ({
      name: toolUse.name,
      callId: toolUse.id,
      arguments: toolUse.input ?? {},
    }));

    const normalizedResults = await executeToolCalls(
      normalizedCalls,
      toolNameToClient,
      localToolHandlers,
      { logger, clock },
    );

    const toolResults: AnthropicToolResultBlock[] = normalizedResults.map((result) => ({
      type: 'tool_result',
      tool_use_id: result.callId,
      content: result.output,
    }));

    const assistantContent = Array.isArray((response as any)?.content)
      ? sanitizeAssistantContent((response as any).content as AnthropicContentBlock[])
      : toolUses;

    messages = [
      ...messages,
      {
        role: 'assistant',
        content: assistantContent,
      },
      {
        role: 'user',
        content: toolResults,
      },
    ];
  }

  if (!lastResponse) throw new Error('No response from Claude API.');
  return lastResponse;
}

export async function callClaudeAgent(options: AgentCallOptions): Promise<{
  output: string | unknown;
  usage: Usage;
  rawResponse: unknown;
}> {
  const {
    mcpServers,
    model,
    apiKey,
    isStream,
    baseInput,
    thread,
    structuredOutput,
    config,
    localTools,
    sseCallback,
    signal,
    logger: loggerOption,
    clock: clockOption,
  } = options;

  const logger = loggerOption ?? NOOP_LOGGER;
  const clock = clockOption ?? createDefaultClock();

  const resolvedApiKey = apiKey ?? process.env.ANTHROPIC_API_KEY;
  if (!resolvedApiKey) {
    throw new Error('ANTHROPIC_API_KEY is missing.');
  }

  const temperature = config?.temperature ?? undefined;
  const truncation = config?.truncation ?? undefined;
  void truncation;

  let mcpClients: any[] = [];
  let toolNameToClient = new Map<string, any>();
  let openAiTools: OpenAiTool[] = [];
  let localToolHandlers: Map<string, LocalToolHandler> | undefined;

  const usage: Usage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedInputTokens: 0,
  };

  let lastResponse: any;

  try {
    const prepared = await prepareAgentTools({
      mcpServers,
      localTools,
      clientName: 'local-mcp-claude-client',
      clientVersion: '1.0.0',
    });

    mcpClients = prepared.mcpClients;
    toolNameToClient = prepared.toolNameToClient;
    openAiTools = prepared.openAiTools;
    localToolHandlers = prepared.localToolHandlers;

    lastResponse = await runToolCallingLoop({
      baseInput,
      openAiTools,
      toolNameToClient,
      localToolHandlers,
      usage,
      model,
      apiKey: resolvedApiKey,
      isStream,
      thread,
      structuredOutput,
      temperature,
      truncation,
      sseCallback,
      signal,
      logger,
      clock,
    });

    if (!lastResponse) {
      throw new Error('No response from Claude API.');
    }

    const outputText = getOutputText(lastResponse);
    logger.info('responses.output_text', { outputText });

    if (thread) {
      thread.appendToHistory([
        {
          role: 'assistant',
          content: outputText,
        },
      ]);
    }

    return { output: outputText, usage, rawResponse: lastResponse };
  } finally {
    await Promise.allSettled(
      mcpClients.map(async (client) => {
        try {
          if (typeof client?.close === 'function') await client.close();
        } catch {
          // ignore
        }
      }),
    );
  }
}

export const __test__ = {
  toAnthropicSystemAndMessagesFromBaseInput,
  openAiToolsToAnthropicTools,
  extractToolUses,
};
