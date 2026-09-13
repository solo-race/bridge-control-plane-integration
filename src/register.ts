import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { SERVER_INSTRUCTIONS } from "./instructions.js";
import { toolRegistry } from "./tools/registry.js";
import { registerCatalogTool } from "./tools/define-tool.js";
import type { RuntimeContext } from "./runtime/context.js";
import type { ToolDefinition } from "./tools/tool-definition.js";

export { SERVER_INSTRUCTIONS };

export type McpServerOptions = {
  instructions?: string;
  tools?: readonly ToolDefinition[];
};

export function createMcpServer(context: RuntimeContext, options: McpServerOptions = {}): McpServer {
  const server = new McpServer(
    {
      name: "gpt-repo-mcp",
      version: "0.1.0"
    },
    {
      capabilities: {
        tools: {}
      },
      instructions: options.instructions ?? SERVER_INSTRUCTIONS
    }
  );

  for (const tool of options.tools ?? toolRegistry) {
    registerCatalogTool(server, context, tool);
  }

  return server;
}
