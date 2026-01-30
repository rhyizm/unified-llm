import { describe, it, expect } from 'vitest';
import { __test__ } from '../../src/providers/anthropic/claude-agent.js';

const { toAnthropicSystemAndMessagesFromBaseInput, openAiToolsToAnthropicTools, extractToolUses } =
  __test__;

describe('claude-agent helpers', () => {
  it('maps system/developer and user/assistant messages', () => {
    const baseInput = [
      { role: 'system', content: 'System A' },
      { role: 'developer', content: 'System B' },
      { role: 'user', content: 'Hello' },
      { role: 'assistant', content: 'Hi there' },
    ];

    const { system, messages } = toAnthropicSystemAndMessagesFromBaseInput(baseInput);

    expect(system).toBe('System A\nSystem B');
    expect(messages).toEqual([
      { role: 'user', content: [{ type: 'text', text: 'Hello' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'Hi there' }] },
    ]);
  });

  it('handles OpenAI response message items in base input', () => {
    const baseInput = [
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: 'From response' }],
      },
    ];

    const { system, messages } = toAnthropicSystemAndMessagesFromBaseInput(baseInput);
    expect(system).toBeUndefined();
    expect(messages).toEqual([
      { role: 'assistant', content: [{ type: 'text', text: 'From response' }] },
    ]);
  });

  it('converts OpenAI tool schema to Anthropic tools', () => {
    const tools = openAiToolsToAnthropicTools([
      {
        type: 'function',
        name: 'lookup',
        description: 'Lookup info',
        parameters: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ]);

    expect(tools).toEqual([
      {
        name: 'lookup',
        description: 'Lookup info',
        input_schema: { type: 'object', properties: { q: { type: 'string' } } },
      },
    ]);
  });

  it('extracts tool_use blocks from responses', () => {
    const response = {
      content: [
        { type: 'text', text: 'Working...' },
        { type: 'tool_use', id: 'tool-1', name: 'save', input: { value: 'ok' } },
        { type: 'tool_use', id: '', name: 'skip', input: {} },
      ],
    };

    const toolUses = extractToolUses(response);
    expect(toolUses).toEqual([
      { type: 'tool_use', id: 'tool-1', name: 'save', input: { value: 'ok' } },
    ]);
  });
});
