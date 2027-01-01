import { realpathSync } from "node:fs";
import { sha256 } from "./runtime/sha256.js";
import { BUILD } from "./runtime/build.js";
import express, { type Request, type Response } from "express";
import type { RuntimeContext } from "./runtime/context.js";
import { createRuntimeContext, resolveServerConfigPath } from "./runtime/bootstrap.js";
import { buildMcpRoutePatterns, isAuthorizedMcpPath, sanitizeMcpRouteForAudit } from "./runtime/mcp-routes.js";
import { isAllowedBrowserOrigin, resolveServerHost } from "./runtime/network-boundary.js";
import {
  createRequestId,
  requestAudit,
  serviceEvent,
  withRequestTelemetry,
  type McpRequestErrorCategory,
  type RequestTelemetryContext
} from "./runtime/telemetry.js";

if (process.argv.length === 3 && process.argv[2] === "--version") {
  console.log(JSON.stringify(BUILD));
  process.exit(0);
}

const port = Number(process.env.PORT ?? 8787);
const host = resolveServerHost(process.env);
const configPath = resolveServerConfigPath(process.env);
const publicPathToken = process.env.GPT_REPO_PUBLIC_PATH_TOKEN ?? process.env.REPO_READER_PUBLIC_PATH_TOKEN;
const httpMode = resolveHttpMode(process.env);
const MCP_REQUEST_BODY_LIMIT = 2 * 1024 * 1024;
const SHUTDOWN_GRACE_MS = 1_000;

const context: RuntimeContext = await createRuntimeContext(configPath);
const mcpHttp = httpMode === "stateless"
  ? (await import("./runtime/stateless-mcp.js")).createStatelessMcpHttp(context, MCP_REQUEST_BODY_LIMIT)
  : (await import("./runtime/stateful-mcp.js")).createStatefulMcpHttp(
      context,
      readBoundedInteger("GPT_REPO_MAX_SESSIONS", 100, 1, 1_000),
      readBoundedInteger("GPT_REPO_SESSION_IDLE_TTL_MS", 30 * 60_000, 1_000, 24 * 60 * 60_000)
    );

const app = express();
app.use((req, res, next) => {
  const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
  const requestHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
  if (!isAllowedBrowserOrigin(origin, requestHost)) {
    res.status(403).send("Forbidden origin");
    return;
  }
  next();
});
app.use(express.json({ limit: MCP_REQUEST_BODY_LIMIT }));

const mcpRoutePatterns = buildMcpRoutePatterns(publicPathToken);

const configId = configPath && sha256(realpathSync.native(configPath));
app.get("/health", (req, res) => {
  const expected = req.get("X-Bridge-Config");
  res.json({ ok: true, name: "gpt-repo-mcp", build: BUILD, ...(expected ? { config_match: configId === expected } : {}) });
});

function createMcpRequestContext(req: Request): RequestTelemetryContext {
  const method = typeof req.body?.method === "string" ? req.body.method : undefined;
  const tool =
    method === "tools/call" && typeof req.body?.params?.name === "string"
      ? req.body.params.name
      : undefined;

  return {
    request_id: createRequestId(),
    http_method: req.method,
    route: sanitizeMcpRouteForAudit(req.path),
    mcp_session: typeof req.headers["mcp-session-id"] === "string" ? "present" : "missing",
    mcp_method: method,
    mcp_tool: tool
  };
}

function attachMcpRequestAuditing(res: Response, context: RequestTelemetryContext, startedAt: number): void {
  res.setHeader("X-Request-Id", context.request_id);
  res.on("finish", () => {
    requestAudit({
      event: "mcp_request_finish",
      request_id: context.request_id,
      http_method: context.http_method,
      route: context.route,
      status_code: res.statusCode,
      duration_ms: Date.now() - startedAt,
      mcp_session: context.mcp_session,
      mcp_method: context.mcp_method,
      mcp_tool: context.mcp_tool
    });
  });
}

function rejectUnauthorizedMcpPath(req: Request, res: Response): boolean {
  if (isAuthorizedMcpPath(req.path, publicPathToken)) {
    return false;
  }
  res.status(404).send("Not found");
  return true;
}

type McpRouteHandler = (
  req: Request,
  res: Response,
  auditError: (category: McpRequestErrorCategory, statusCode: number) => void
) => void | Promise<void>;

function mcpRoute(handler: McpRouteHandler) {
  return (req: Request, res: Response) => {
    const requestContext = createMcpRequestContext(req);
    const startedAt = Date.now();
    attachMcpRequestAuditing(res, requestContext, startedAt);
    requestAudit({
      event: "mcp_request_start",
      request_id: requestContext.request_id,
      http_method: req.method,
      route: requestContext.route,
      mcp_session: requestContext.mcp_session,
      mcp_method: requestContext.mcp_method,
      mcp_tool: requestContext.mcp_tool
    });

    if (rejectUnauthorizedMcpPath(req, res)) {
      return;
    }

    return withRequestTelemetry(requestContext, () =>
      handler(req, res, (category, statusCode) => auditMcpRequestError(requestContext, startedAt, category, statusCode))
    );
  };
}

app.post(mcpRoutePatterns, mcpRoute(mcpHttp.post));
app.get(mcpRoutePatterns, mcpRoute(mcpHttp.get));
app.delete(mcpRoutePatterns, mcpRoute(mcpHttp.delete));

const httpServer = app.listen(port, host, (error?: Error) => {
  const urlHost = host.includes(":") ? `[${host}]` : host;
  if (error) {
    serviceEvent("bridge_listen_failed", { port }, error);
    void mcpHttp.close();
    console.error(`${new Date().toISOString()} gpt-repo-mcp failed to listen on ${urlHost}:${port}: ${(error as NodeJS.ErrnoException).code ?? "unknown"}`);
    process.exitCode = 1;
    return;
  }
  const address = httpServer.address();
  const boundPort = address && typeof address !== "string" ? address.port : port;
  const localPath = publicPathToken ? "/t/[token]/mcp" : "/mcp";
  console.error(`${new Date().toISOString()} gpt-repo-mcp listening on http://${urlHost}:${boundPort}${localPath}`);
});

let shuttingDown = false;
async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  const listenerClosed = new Promise<void>((resolve) => {
    httpServer.close(() => resolve());
  });
  const forceClose = setTimeout(() => httpServer.closeAllConnections(), SHUTDOWN_GRACE_MS);
  try {
    await Promise.all([listenerClosed, mcpHttp.close()]);
    serviceEvent("bridge_stopped", {});
  } catch (error) {
    serviceEvent("bridge_shutdown_failed", {}, error);
    process.exitCode = 1;
  } finally {
    clearTimeout(forceClose);
  }
}

process.once("SIGINT", () => { void shutdown(); });
process.once("SIGTERM", () => { void shutdown(); });

type HttpMode = "stateful" | "stateless";

function resolveHttpMode(env: NodeJS.ProcessEnv): HttpMode {
  const raw = env.GPT_REPO_HTTP_MODE?.trim().toLowerCase() || "stateless";
  if (raw !== "stateful" && raw !== "stateless") {
    throw new Error("GPT_REPO_HTTP_MODE must be either stateful or stateless.");
  }
  return raw;
}

function readBoundedInteger(name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(`${name} must be an integer from ${minimum} to ${maximum}.`);
  }
  return value;
}

function auditMcpRequestError(
  context: RequestTelemetryContext,
  startedAt: number,
  errorCategory: McpRequestErrorCategory,
  statusCode: number
): void {
  requestAudit({
    event: "mcp_request_error",
    request_id: context.request_id,
    http_method: context.http_method,
    route: context.route,
    status_code: statusCode,
    duration_ms: Date.now() - startedAt,
    error_category: errorCategory,
    mcp_session: context.mcp_session,
    mcp_method: context.mcp_method,
    mcp_tool: context.mcp_tool
  });
}
