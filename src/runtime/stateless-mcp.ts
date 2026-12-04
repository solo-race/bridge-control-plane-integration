import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import { MCP_SERVER_INFO, SERVER_INSTRUCTIONS, registerMcpTools } from "../register.js";
import type { RuntimeContext } from "./context.js";

export function createStatelessMcpHttp(context: RuntimeContext, maxRequestBodySize: number) {
  const handler = createMcpHandler(() => {
    const server = new McpServer(MCP_SERVER_INFO, { instructions: SERVER_INSTRUCTIONS });
    registerMcpTools(server, context);
    return server;
  }, { legacy: "stateless", maxRequestBodySize });

  return {
    post: toNodeHandler(handler, { maxRequestBodySize }),
    close: handler.close
  };
}
