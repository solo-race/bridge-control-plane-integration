import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { MCP_SERVER_INFO, registerMcpTools } from "./tools/register-tools.js";
import type { RuntimeContext } from "./runtime/context.js";
import type { ToolDefinition } from "./tools/tool-definition.js";

export { MCP_SERVER_INFO, SERVER_INSTRUCTIONS, registerMcpTools };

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
