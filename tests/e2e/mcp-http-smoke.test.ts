import { describe, it, expect } from 'vitest';
import { callResponsesApiAgent } from '../../src/providers/openai/responses-api-agent.js';
import type { MCPServerConfig } from '../../src/types/index.js';

const apiKey = process.env.OPENAI_API_KEY;
const endpoint = process.env.OPENAI_RESPONSES_ENDPOINT ?? 'https://api.openai.com/v1/responses';
const model = process.env.OPENAI_RESPONSES_MODEL ?? process.env.OPENAI_MODEL ?? 'gpt-4o-mini';
const mcpTestUrl = process.env.PLAYWRIGHT_MCP_TEST_URL ?? 'https://www.misclib.com/ja/';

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

const runIfApiKey = apiKey ? describe : describe.skip;

const playwrightMcpServerConfig: MCPServerConfig = {
  name: 'Playwright MCP',
  type: 'streamable_http',
  url: 'http://192.168.0.222:8931',
  allowedTools: [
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
  ],
};

runIfApiKey('MCP HTTP smoke', () => {
  describe('responses + http mcp', () => {
    it('fetches company info via http mcp', async () => {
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
              'From the company overview, extract corporate_name, established, representative.',
              'Use the original Japanese wording from the website. Do not translate.',
              'Return JSON only and include only those three fields.',
            ].join(' '),
          },
        ],
        structuredOutput: companyInfoSchema,
        config: { temperature: 0 },
        mcpServers: [playwrightMcpServerConfig],
      });

      const outputText = String(response.output).trim();
      const parsed = JSON.parse(outputText) as {
        corporate_name?: string;
        established?: string;
        representative?: string;
      };

      expect(parsed.corporate_name).toBe('Misclib合同会社');
      expect(parsed.established).toBe('2019年12月17日');
      expect(parsed.representative).toBe('今泉 諒平');
    }, 60000);
  });
});
