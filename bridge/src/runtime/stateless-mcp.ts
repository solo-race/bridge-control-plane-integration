import { toNodeHandler } from "@modelcontextprotocol/node";
import { McpServer, createMcpHandler } from "@modelcontextprotocol/server";
import type { Request, Response } from "express";
import { SERVER_INSTRUCTIONS } from "../instructions.js";
import { MCP_SERVER_INFO, registerMcpTools } from "../tools/register-tools.js";
import type { RuntimeContext } from "./context.js";
import { requestFailure, type McpRequestErrorCategory } from "./telemetry.js";

export function createStatelessMcpHttp(context: RuntimeContext, maxRequestBodySize: number) {
  const handler = createMcpHandler(() => {
    const server = new McpServer(MCP_SERVER_INFO, { instructions: SERVER_INSTRUCTIONS });
    registerMcpTools(server, context);
    return server;
  });
  const options = { maxRequestBodySize };

  return {
    async post(req: Request, res: Response, auditError: (category: McpRequestErrorCategory, status: number) => void) {
      try {
        const parsedBody: unknown = req.body;
        // Pass Express's parsed JSON directly to fetch, not to the adapter
        // that would serialize it again. Unparsed bodies use the adapter's limit.
        await toNodeHandler({
          fetch: (request, requestOptions) => handler.fetch(request, { ...requestOptions, parsedBody })
        }, options)(req, res);
      } catch (error) {
        // Only exceptions escaping the adapter (e.g. writing the response).
        // SDK-generated HTTP rejections are already recorded at finish.
        auditError("transport_request", 500);
        const failure = requestFailure("transport_request", error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: failure,
            id: req.body?.id ?? null
          });
        }
      }
    },
    get: sendMethodNotAllowed,
    delete: sendMethodNotAllowed,
    close: handler.close
  };
}

function sendMethodNotAllowed(_req: Request, res: Response): void {
  res.setHeader("Allow", "POST");
  res.status(405).json({
    jsonrpc: "2.0",
    error: { code: -32000, message: "Method not allowed in stateless MCP mode" },
    id: null
  });
}
