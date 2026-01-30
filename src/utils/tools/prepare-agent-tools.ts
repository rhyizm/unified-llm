import type { MCPServerConfig } from '../../types/index.js';
import { setupMcpClientsAndTools } from '../mcp/setup-mcp-tools.js';
import {
  McpToolCatalog,
  type OpenAiTool,
} from '../mcp/mcp-tool-catalog.js';
import {
  normalizeLocalTools,
  type LocalToolsInput,
} from './normalize-local-tools.js';
import type { LocalToolHandler } from './execute-tool-calls.js';

export type PreparedAgentTools = {
  mcpClients: any[];
  toolNameToClient: Map<string, any>;
  openAiTools: OpenAiTool[];
  localToolHandlers?: Map<string, LocalToolHandler>;
};

export async function prepareAgentTools(options: {
  mcpServers?: MCPServerConfig[];
  localTools?: LocalToolsInput;
  clientName: string;
  clientVersion?: string;
}): Promise<PreparedAgentTools> {
  const normalizedLocalTools = normalizeLocalTools(options.localTools);

  const setup = await setupMcpClientsAndTools({
    mcpServers: options.mcpServers,
    clientName: options.clientName,
    clientVersion: options.clientVersion,
  });

  const openAiTools = new McpToolCatalog(setup.mcpTools).toOpenAiTools();

  if (normalizedLocalTools) {
    const seenLocalToolNames = new Set<string>();

    for (const tool of normalizedLocalTools.tools) {
      if (setup.toolNameToClient.has(tool.name)) {
        throw new Error(`Tool name collision between MCP and local tools: ${tool.name}`);
      }
      if (seenLocalToolNames.has(tool.name)) {
        throw new Error(`Duplicate local tool name: ${tool.name}`);
      }
      if (!normalizedLocalTools.handlers.has(tool.name)) {
        throw new Error(`Missing local tool handler: ${tool.name}`);
      }
      seenLocalToolNames.add(tool.name);
    }

    openAiTools.push(...normalizedLocalTools.tools);
  }

  return {
    mcpClients: setup.mcpClients,
    toolNameToClient: setup.toolNameToClient,
    openAiTools,
    localToolHandlers: normalizedLocalTools?.handlers,
  };
}
