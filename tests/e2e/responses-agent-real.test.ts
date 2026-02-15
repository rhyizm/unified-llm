import { describe, it, expect } from 'vitest';
import { callResponsesApiAgent } from '../../src/providers/openai/responses-api-agent.js';
import type { OpenAiTool } from '../../src/utils/mcp/mcp-tool-catalog.js';
import type { LocalToolHandler } from '../../src/utils/tools/execute-tool-calls.js';
import type { Logger, MCPServerConfig } from '../../src/types/index.js';
import { normalizeSnippetValue, parseJsonFromText } from '../_helpers/json.js';

const apiKey = process.env.OPENAI_API_KEY;
const mcpTestUrl = process.env.PLAYWRIGHT_MCP_TEST_URL ?? 'https://www.misclib.com/ja/';

const endpoint = process.env.OPENAI_RESPONSES_ENDPOINT ?? 'https://api.openai.com/v1/responses';
const model = process.env.OPENAI_RESPONSES_MODEL ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
const structuredOutputSample = {
  format: {
    type: 'json_schema' as const,
    name: 'uuid_response',
    schema: {
      type: 'object',
      properties: {
        uuid: { type: 'string' },
        note: { type: 'string' },
      },
      required: ['uuid', 'note'],
      additionalProperties: false,
    },
    strict: true,
  },
};

const debugLogger: Logger | undefined = process.env.RESPONSES_DEBUG
  ? ({
      debug: (event: string, meta?: Record<string, unknown>) => {
        console.log('[responses.debug]', event, meta ?? {});
      },
      info: (event: string, meta?: Record<string, unknown>) => {
        console.log('[responses.info]', event, meta ?? {});
      },
      warn: (event: string, meta?: Record<string, unknown>) => {
        console.warn('[responses.warn]', event, meta ?? {});
      },
      error: (event: string, meta?: Record<string, unknown>) => {
        console.error('[responses.error]', event, meta ?? {});
      },
      child: () => debugLogger as Logger,
    } satisfies Logger)
  : undefined;

const companyInfoSchema = {
  format: {
    type: 'json_schema' as const,
    name: 'company_info',
    schema: {
      type: 'object',
      properties: {
        corporate_name: { type: 'string' },
        established: { type: 'string' },
        representative: { type: 'string' },
      },
      required: ['corporate_name', 'established', 'representative'],
      additionalProperties: false,
    },
    strict: true,
  },
};

const streamModes = [
  {
    label: 'json',
    isStream: false,
  },
  {
    label: 'sse',
    isStream: true,
  },
] as const;

const playwrightAllowedTools = [
  'browser_close',
  'browser_handle_dialog',
  'browser_file_upload',
  'browser_fill_form',
  'browser_install',
  'browser_press_key',
  'browser_type',
  'browser_navigate',
  'browser_navigate_back',
  'browser_network_requests',
  'browser_snapshot',
  'browser_click',
  'browser_drag',
  'browser_hover',
  'browser_select_option',
  'browser_tabs',
  'browser_wait_for',
];

const playwrightMcpServerConfig: MCPServerConfig = {
  name: 'Playwright MCP',
  type: 'stdio',
  command: 'npx',
  env: {
    ...process.env,
    NODE_ENV: 'development',
    PWDEBUG: '0',
    PLAYWRIGHT_MCP_HEADLESS: '1',
  },
  args: [
    '-y',
    '@playwright/mcp@0.0.68',
    '--browser',
    'chrome',
    '--no-sandbox',
    '--allowed-hosts',
    '*',
    '--user-agent',
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
    '--isolated',
  ],
  allowedTools: playwrightAllowedTools,
};

const saveRecordTool: OpenAiTool = {
  type: 'function',
  name: 'save_record',
  description: 'Store a record in a mock database.',
  parameters: {
    type: 'object',
    properties: {
      key: { type: 'string' },
      value: { type: 'string' },
    },
    required: ['key', 'value'],
    additionalProperties: false,
  },
};

const createDbHandler = (store: Array<{ key: string; value: string }>) => {
  const handler: LocalToolHandler = async (args) => {
    const key = String(args.key ?? '');
    const value = String(args.value ?? '');
    store.push({ key, value });
    return { ok: true, stored: { key, value } };
  };
  return handler;
};

const runIfApiKey = apiKey ? describe : describe.skip;

runIfApiKey('Responses API Agent (real API)', () => {
  streamModes.forEach(({ label, isStream }) => {
    describe(label, () => {
      it('handles a normal call', async () => {
        const response = await callResponsesApiAgent({
          endpoint,
          model,
          apiKey,
          baseInput: [
            {
              role: 'user',
              content: 'Say hello in one short sentence.',
            },
          ],
          isStream,
        });

        expect(typeof response.output).toBe('string');
        expect(String(response.output).length).toBeGreaterThan(0);
        expect(response.usage.totalTokens).toBeGreaterThan(0);
      }, 60000);

      it('handles structured output (json schema)', async () => {
        const response = await callResponsesApiAgent({
          endpoint,
          model,
          apiKey,
          baseInput: [
            {
              role: 'user',
              content:
                'Return JSON only. Set uuid to "00000000-0000-4000-8000-000000000000" and note to "ok".',
            },
          ],
          structuredOutput: structuredOutputSample,
          config: { temperature: 0 },
          isStream,
        });

        const outputText = String(response.output).trim();
        const parsed = JSON.parse(outputText) as { uuid?: string; note?: string };
        expect(parsed.uuid).toBe('00000000-0000-4000-8000-000000000000');
        expect(parsed.note).toBe('ok');
        expect(Object.keys(parsed).sort()).toEqual(['note', 'uuid']);
        expect(response.usage.totalTokens).toBeGreaterThan(0);
      }, 60000);

      it('handles a local tool call (mock DB save)', async () => {
        const db: Array<{ key: string; value: string }> = [];
        const handler = createDbHandler(db);

        const response = await callResponsesApiAgent({
          endpoint,
          model,
          apiKey,
          baseInput: [
            {
              role: 'user',
              content:
                'Use the save_record tool to store key="alpha" and value="bravo". After calling the tool, reply with "saved".',
            },
          ],
          localTools: {
            tools: [saveRecordTool],
            handlers: new Map<string, LocalToolHandler>([
              ['save_record', handler],
            ]),
          },
          isStream,
        });

        expect(db).toEqual([{ key: 'alpha', value: 'bravo' }]);
        expect(String(response.output).toLowerCase()).toContain('saved');
        expect(response.usage.totalTokens).toBeGreaterThan(0);
      }, 60000);

      it('handles an MCP tool call', async () => {
        const response = await callResponsesApiAgent({
          endpoint,
          model,
          apiKey,
          baseInput: [
            {
              role: 'user',
              content: [
                'Use the MCP browser tools to open the page at this URL:',
                mcpTestUrl,
                'Use MCP browser tools as needed, and use ONLY MCP tool outputs as your source.',
                'From the company overview, extract the following fields:',
                'corporate_name, established, representative.',
                'Use the original Japanese wording from the website. Do not translate.',
                'Return JSON only and include only those three fields.',
              ].join(' '),
            },
          ],
          structuredOutput: companyInfoSchema,
          config: { temperature: 0 },
          ...(debugLogger ? { logger: debugLogger } : {}),
          mcpServers: [playwrightMcpServerConfig],
          isStream,
        });

        const outputText = String(response.output).trim();
        const parsed = parseJsonFromText<{
          corporate_name?: string;
          established?: string;
          representative?: string;
        }>(outputText);
        const corporateName = normalizeSnippetValue(parsed.corporate_name);
        const established = normalizeSnippetValue(parsed.established);
        const representative = normalizeSnippetValue(parsed.representative);
        expect(corporateName).toBe('Misclib合同会社');
        expect(established).toBe('2019年12月17日');
        expect(representative).toBe('今泉 諒平');
        expect(Object.keys(parsed).sort()).toEqual([
          'corporate_name',
          'established',
          'representative',
        ]);
        expect(response.usage.totalTokens).toBeGreaterThan(0);
      }, 60000);

      it('handles local tools + MCP tools together', async () => {
        const db: Array<{ key: string; value: string }> = [];
        const handler: LocalToolHandler = async (args) => {
          const key = String(args.key ?? '');
          const value = String(args.value ?? '');
          db.push({ key, value });
          console.log('responses.mcp.local_tool.call', { key, value, count: db.length });
          return { ok: true, stored: { key, value } };
        };

        const response = await callResponsesApiAgent({
          endpoint,
          model,
          apiKey,
          baseInput: [
            {
              role: 'user',
              content: [
                'Use Playwright MCP browser tools to open the page at this URL:',
                mcpTestUrl,
                'After navigating, read the company overview, extract corporate_name, established, representative.',
                'Use the original Japanese wording from the website. Do not translate.',
                'Call save_record exactly once with key="company_profile" and value set to the JSON string of that data.',
                'Do not call any tools after that.',
                'Finally, reply with JSON only and include only those three fields.',
              ].join(' '),
            },
          ],
          structuredOutput: companyInfoSchema,
          config: { temperature: 0 },
          ...(debugLogger ? { logger: debugLogger } : {}),
          localTools: {
            tools: [saveRecordTool],
            handlers: new Map<string, LocalToolHandler>([
              ['save_record', handler],
            ]),
          },
          mcpServers: [playwrightMcpServerConfig],
          isStream,
        });

        console.log('responses.mcp.local_tool.db', db);
        console.log('responses.mcp.local_tool.output', response.output);
        expect(db.length).toBe(1);
        expect(db[0]?.key).toBe('company_profile');
        const savedValue = String(db[0]?.value ?? '');
        const savedParsed = parseJsonFromText<{
          corporate_name?: string;
          established?: string;
          representative?: string;
        }>(savedValue);
        const savedCorporateName = normalizeSnippetValue(savedParsed.corporate_name);
        const savedEstablished = normalizeSnippetValue(savedParsed.established);
        const savedRepresentative = normalizeSnippetValue(savedParsed.representative);
        expect(savedCorporateName).toBe('Misclib合同会社');
        expect(savedEstablished).toBe('2019年12月17日');
        expect(savedRepresentative).toBe('今泉 諒平');

        const outputText = String(response.output).trim();
        const outputParsed = parseJsonFromText<{
          corporate_name?: string;
          established?: string;
          representative?: string;
        }>(outputText);
        const outputCorporateName = normalizeSnippetValue(outputParsed.corporate_name);
        const outputEstablished = normalizeSnippetValue(outputParsed.established);
        const outputRepresentative = normalizeSnippetValue(outputParsed.representative);
        expect(outputCorporateName).toBe(savedCorporateName);
        expect(outputEstablished).toBe(savedEstablished);
        expect(outputRepresentative).toBe(savedRepresentative);
        expect(response.usage.totalTokens).toBeGreaterThan(0);
      }, 60000);
    });
  });
});
