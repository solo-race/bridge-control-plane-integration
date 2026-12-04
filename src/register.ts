import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { toolRegistry } from "./tools/registry.js";
import { registerCatalogTool, type CatalogToolRegistrar } from "./tools/define-tool.js";
import type { RuntimeContext } from "./runtime/context.js";
import type { ToolDefinition } from "./tools/tool-definition.js";

export { SERVER_INSTRUCTIONS };
export const MCP_SERVER_INFO = { name: "gpt-repo-mcp", version: "0.1.0" };

export type McpServerOptions = {
  instructions?: string;
  tools?: readonly ToolDefinition[];
};

export function createMcpServer(context: RuntimeContext, options: McpServerOptions = {}): McpServer {
  const server = new McpServer(MCP_SERVER_INFO, {
    capabilities: { tools: {} },
    instructions: options.instructions ?? SERVER_INSTRUCTIONS
  });
  registerMcpTools(server, context, options.tools);
  return server;
}

export function registerMcpTools(
  server: CatalogToolRegistrar,
  context: RuntimeContext,
  tools: readonly ToolDefinition[] = toolRegistry
): void {
  for (const tool of tools) {
    registerCatalogTool(server, context, tool);
  }
}
