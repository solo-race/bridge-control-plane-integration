import { randomUUID } from "node:crypto";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Request, Response } from "express";
import { createMcpServer } from "../register.js";
import type { RuntimeContext } from "./context.js";
import { TransportSessionStore, type SessionReservation } from "./transport-session-store.js";
import { requestFailure, serviceEvent, type McpRequestErrorCategory } from "./telemetry.js";

type AuditError = (category: McpRequestErrorCategory, status: number) => void;

export function createStatefulMcpHttp(context: RuntimeContext, maxSessions: number, idleTtlMs: number) {
  const transports = new TransportSessionStore({ maxSessions, idleTtlMs });
  const cleanupTimer = setInterval(() => { void transports.sweepExpired(); }, Math.min(idleTtlMs, 60_000));
  cleanupTimer.unref();

  return {
    async post(req: Request, res: Response, auditError: AuditError): Promise<void> {
      const sessionId = req.headers["mcp-session-id"];
      let transport: StreamableHTTPServerTransport | undefined;
      let reservation: SessionReservation | undefined;
      let errorCategory: McpRequestErrorCategory = "internal";
      try {
        if (typeof sessionId === "string") {
          transport = transports.get(sessionId);
        }
        if (transport) {
          // Existing session.
        } else if (!sessionId && isInitializeRequest(req.body)) {
          reservation = await transports.reserve();
          if (!reservation) {
            auditError("session_capacity", 503);
            res.status(503).json({
              jsonrpc: "2.0",
              error: { code: -32001, message: "MCP session capacity reached" },
              id: (req.body as { id?: unknown }).id ?? null
            });
            return;
          }
          transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: () => randomUUID(),
            onsessioninitialized: (newSessionId) => {
              if (transport && reservation) {
                reservation.commit(newSessionId, transport);
                reservation = undefined;
              }
            }
          });
          errorCategory = "server_initialization";
          transport.onclose = () => {
            const closedSessionId = transport?.sessionId;
            if (closedSessionId) {
              transports.remove(closedSessionId);
            }
          };
          await createMcpServer(context).connect(transport);
        } else {
          auditError("invalid_session", 400);
          res.status(400).json({
            jsonrpc: "2.0",
            error: { code: -32000, message: "Bad Request: no valid MCP session" },
            id: null
          });
          return;
        }

        errorCategory = "transport_request";
        await transport.handleRequest(req, res, req.body);
      } catch (error) {
        if (transport?.sessionId) {
          await transports.close(transport.sessionId).catch(cause => serviceEvent("mcp_transport_close_failed", {}, cause));
        }
        auditError(errorCategory, 500);
        const failure = requestFailure(errorCategory, error);
        if (!res.headersSent) {
          res.status(500).json({
            jsonrpc: "2.0",
            error: failure,
            id: req.body?.id ?? null
          });
        }
      } finally {
        // The SDK can reject initialization (e.g. 406) without throwing or
        // creating a session. Return the unused slot in either case.
        if (reservation) {
          reservation.release();
          await transport?.close().catch(cause => serviceEvent("mcp_transport_close_failed", {}, cause));
        }
      }
    },

    async get(req: Request, res: Response, auditError: AuditError): Promise<void> {
      try {
        const sessionId = req.headers["mcp-session-id"];
        const transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
        if (!transport) {
          auditError("invalid_session", 400);
          res.status(400).send("Invalid or missing MCP session id");
          return;
        }
        await transport.handleRequest(req, res);
      } catch (error) {
        auditError("transport_request", 500);
        const failure = requestFailure("transport_request", error);
        if (!res.headersSent) {
          res.status(500).json({ jsonrpc: "2.0", error: failure, id: null });
        }
      }
    },

    async delete(req: Request, res: Response, auditError: AuditError): Promise<void> {
      try {
        const sessionId = req.headers["mcp-session-id"];
        const transport = typeof sessionId === "string" ? transports.get(sessionId) : undefined;
        if (!transport || typeof sessionId !== "string") {
          auditError("invalid_session", 400);
          res.status(400).send("Invalid or missing MCP session id");
          return;
        }
        await transport.handleRequest(req, res);
        await transports.close(sessionId);
      } catch (error) {
        auditError("transport_close", 500);
        const failure = requestFailure("transport_close", error);
        if (!res.headersSent) {
          res.status(500).json({ jsonrpc: "2.0", error: failure, id: null });
        }
      }
    },

    async close(): Promise<void> {
      clearInterval(cleanupTimer);
      await transports.closeAll();
    }
  };
}
