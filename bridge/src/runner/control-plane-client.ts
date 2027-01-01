import { BUILD_VERSION } from "../runtime/build.js";
import { constants } from "node:fs";
import { access, realpath, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { ZodError } from "zod";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import { planeCommand } from "../cli/plane-path.js";
import { PLANE_ROUTING_KEYS, type PlaneRouting } from "./steering-runtime.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isRecord } from "../runtime/is-record.js";
import { firstMcpText } from "../runtime/mcp-content.js";
import { redactDiagnostic } from "../runtime/diagnostics.js";
import { serviceEvent } from "../runtime/telemetry.js";
import {
  ControlPlaneErrorResponseSchema,
  ControlPlanePreflightResponseSchema,
  WorkerUnavailableReasonSchema,
  type ControlPlaneRunner,
  type ControlPlaneToolName
} from "./control-plane-contracts.js";

const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const INHERITED_CONTROL_PLANE_ENV_KEYS = [
  "CODEX_BIN",
  "CODEX_BINARY_PATH",
  "CODEX_CONTROL_PLANE_MCP_LOG",
  "CODEX_KB_HISTORY_PROJECTS_ROOT",
  "CODEX_MCP_APPROVAL_RESPONSE_TIMEOUT_SECONDS",
  "CODEX_MCP_CONFIG",
  "CODEX_MCP_DEFAULT_EFFORT",
  "CODEX_MCP_DEFAULT_MODEL",
  "CODEX_MCP_HOOK_HISTORY_ENABLED",
  "CODEX_MCP_HOOK_HISTORY_MAX_TEXT_CHARS",
  "CODEX_MCP_MAX_ACTIVE_TURNS_GLOBAL",
  "CODEX_MCP_MAX_ACTIVE_TURNS_PER_AGENT",
  "CODEX_MCP_MAX_ACTIVE_TURNS_PER_PROJECT",
  "CODEX_MCP_MAX_ACTIVE_TURNS_PER_THREAD",
  "CODEX_MCP_MAX_ACTIVE_WRITE_TURNS_PER_PROJECT",
  "CODEX_MCP_MAX_APP_SERVER_PENDING_REQUESTS",
  "CODEX_MCP_MAX_IMAGE_INPUT_BYTES",
  "CODEX_MCP_MAX_IMAGE_INPUT_ITEMS",
  "CODEX_MCP_STALLED_TURN_ACTION",
  "CODEX_MCP_TAIL_MAX_CHARS",
  "CODEX_MCP_TAIL_MAX_MESSAGES",
  "CODEX_MCP_TURN_STALL_TIMEOUT_SECONDS",
  "CODEX_PROJECTS_REGISTRY"
] as const;

type ControlPlaneClientOptions = {
  executablePath: string;
  runner: ControlPlaneRunner;
  callTimeoutMs?: number;
  routing?: PlaneRouting;
};

type ConnectionState = "disconnected" | "connecting" | "connected" | "closing" | "exited";

export class ControlPlaneClient {
  private readonly executablePath: string;
  private readonly runner: ControlPlaneRunner;
  private readonly callTimeoutMs: number;
  private readonly routing?: PlaneRouting;
  private state: ConnectionState = "disconnected";
  private client: Client | undefined;
  private transport: ControlPlaneTransport | undefined;
  private connectPromise: Promise<void> | undefined;
  private closePromise: Promise<void> | undefined;

  constructor(options: ControlPlaneClientOptions) {
    this.executablePath = options.executablePath;
    this.runner = options.runner;
    this.routing = options.routing;
    this.callTimeoutMs = options.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS;
  }

  async connect(): Promise<void> {
    if (this.state === "connected") return;
    if (this.connectPromise) return this.connectPromise;
    if (this.closePromise) await this.closePromise;
    if (this.connectionState() === "connected") return;
    if (this.connectPromise) return this.connectPromise;

    this.state = "connecting";
    const pending = this.start();
    this.connectPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectPromise === pending) this.connectPromise = undefined;
    }
  }

  async call(tool: ControlPlaneToolName, args: Record<string, unknown>, timeoutMs = this.callTimeoutMs): Promise<Record<string, unknown>> {
    const started = performance.now();
    try {
      return await this.dispatch(tool, args, Math.min(this.callTimeoutMs, timeoutMs));
    } catch (error) {
      serviceEvent("plane_rpc_failed", {
        runner: this.runner, tool, elapsed_ms: Math.round(performance.now() - started),
        operation_id: typeof args.operation_id === "string" ? args.operation_id : undefined,
        ...failureFields(error)
      }, error instanceof RepoReaderError ? error : undefined);
      throw error;
    }
  }

  private async dispatch(tool: ControlPlaneToolName, args: Record<string, unknown>, timeout: number): Promise<Record<string, unknown>> {
    if (this.state === "exited") throw processExitedError(tool, false);
    if (this.state !== "connected" || !this.client || !this.transport) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_CALL_FAILED",
        "Codex control plane is not connected.",
        { retryable: true, diagnostics: { category: "not_connected", tool } }
      );
    }

    try {
      const result = await this.transport.withFrameDiagnostics(this.client.callTool(
        { name: tool, arguments: args },
        undefined,
        { timeout }
      ));
      if (result.isError === true) {
        const payload = extractToolPayload(result, tool, false);
        // The fork marks an unsuccessful readiness report as an MCP tool error,
        // even when it supplies the complete preflight report.
        if (tool === "codex_preflight_project_run" && payload.ok === false
          && ControlPlanePreflightResponseSchema.safeParse(payload).success) {
          return payload;
        }
        throw upstreamCallError(tool, payload);
      }
      return extractToolPayload(result, tool, true);
    } catch (error) {
      if (error instanceof RepoReaderError) throw error;
      if (this.connectionState() === "exited") throw processExitedError(tool);
      const timedOut = isMcpTimeout(error);
      const protocolError = error instanceof McpError || error instanceof ZodError;
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_CALL_FAILED",
        timedOut ? "Codex control-plane MCP call timed out."
          : protocolError ? "Codex control-plane MCP protocol error."
            : "Codex control-plane MCP call failed.",
        { retryable: true, diagnostics: { category: timedOut ? "timeout" : protocolError ? "mcp_protocol" : "mcp_call", tool } }
      );
    }
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    if (this.state === "disconnected" && !this.client && !this.transport) return;

    const pending = this.stop();
    this.closePromise = pending;
    try {
      await pending;
    } finally {
      if (this.closePromise === pending) this.closePromise = undefined;
    }
  }

  private async start(): Promise<void> {
    let transport: ControlPlaneTransport | undefined;
    try {
      const { executable, args } = await validateExecutable(this.executablePath);
      transport = new ControlPlaneTransport({
        command: executable,
        args,
        cwd: tmpdir(),
        env: controlPlaneEnvironment(this.runner, this.routing),
        stderr: "ignore"
      });
      transport.onclose = () => {
        if (this.transport === transport && (this.state === "connecting" || this.state === "connected")) {
          serviceEvent("plane_process_exit", { runner: this.runner, phase: this.state });
          this.state = "exited";
        }
      };
      const client = new Client({ name: "gpt-repo-mcp-control-plane-adapter", version: BUILD_VERSION });
      // SDK exceptions for late responses can quote the entire original
      // frame. Report the symptom once per connection, never the payload.
      client.onerror = () => {
        serviceEvent("plane_protocol_error", { runner: this.runner });
        client.onerror = undefined;
      };
      this.client = client;
      this.transport = transport;
      await transport.withFrameDiagnostics(client.connect(transport, { timeout: this.callTimeoutMs }));
      if (this.state === "exited") throw processExitedError();
      this.state = "connected";
    } catch (error) {
      const failure = startupError(error, transport, this.state);
      serviceEvent("plane_startup_failed", { runner: this.runner, ...failureFields(failure) }, failure);
      this.state = "closing";
      await transport?.close().catch(() => undefined);
      this.client = undefined;
      this.transport = undefined;
      this.state = "disconnected";
      throw failure;
    }
  }

  private async stop(): Promise<void> {
    if (this.connectPromise && this.state === "connecting") {
      await this.connectPromise.catch(() => undefined);
    }
    this.state = "closing";
    const client = this.client;
    const transport = this.transport;
    try {
      if (client) await client.close();
      else if (transport) await transport.close();
    } finally {
      this.client = undefined;
      this.transport = undefined;
      this.state = "disconnected";
    }
  }

  // TypeScript retains pre-await narrowing even when a transport callback can change state.
  private connectionState(): ConnectionState {
    return this.state;
  }
}

class ControlPlaneTransport extends StdioClientTransport {
  started = false;
  private shutdown: Promise<void> | undefined;
  private pending = 0;
  private invalidFrames = 0;

  // Invalid JSON or envelopes have no reliable request ID. Only associate
  // decode errors with a sole outstanding request. Unlike Client.onerror,
  // this transport hook doesn't receive valid responses for expired IDs.
  override onerror = (error: Error) => {
    if (this.pending === 1 && (error instanceof SyntaxError || error instanceof ZodError)) this.invalidFrames++;
  };

  async withFrameDiagnostics<T>(request: Promise<T>): Promise<T> {
    const before = this.invalidFrames;
    this.pending++;
    try {
      return await request;
    } catch (error) {
      // A valid response can follow a bad frame, so retain the SDK deadline.
      if (isMcpTimeout(error) && before !== this.invalidFrames) {
        throw new McpError(ErrorCode.ParseError, "Invalid MCP frame.");
      }
      throw error;
    } finally {
      this.pending--;
    }
  }

  override async start(): Promise<void> {
    await super.start();
    this.started = true;
  }

  override close(): Promise<void> {
    // Client.connect() starts closing the transport without awaiting it when
    // initialization fails. A reconnect must wait on that same shutdown.
    return this.shutdown ??= super.close();
  }
}

function failureFields(error: unknown) {
  const { category, upstream_code, lock_wait_ms, db_retry_count } = error instanceof RepoReaderError ? error.diagnostics : {};
  return {
    category: typeof category === "string" ? category : undefined,
    upstream_code: typeof upstream_code === "string" ? upstream_code : undefined,
    lock_wait_ms: typeof lock_wait_ms === "number" ? lock_wait_ms : undefined,
    db_retry_count: typeof db_retry_count === "number" ? db_retry_count : undefined
  };
}

function sqliteBusyDiagnostics(details: unknown) {
  if (!isRecord(details) || details.category !== "sqlite_busy") return;
  const { lockWaitMs, retryCount } = details;
  return {
    category: "sqlite_busy",
    ...(typeof lockWaitMs === "number" && Number.isSafeInteger(lockWaitMs) && lockWaitMs >= 0 ? { lock_wait_ms: lockWaitMs } : {}),
    ...(typeof retryCount === "number" && Number.isSafeInteger(retryCount) && retryCount >= 0 ? { db_retry_count: retryCount } : {})
  };
}

function startupError(error: unknown, transport: ControlPlaneTransport | undefined, state: ConnectionState): RepoReaderError {
  // Only a typed Plane response establishes contention, even if the
  // server exits immediately after writing the initialize error.
  const busy = error instanceof McpError && error.code === -32010 && sqliteBusyDiagnostics(error.data);
  if (busy) return new RepoReaderError("RUNNER_CONTROL_PLANE_STARTUP_FAILED", "Codex control-plane state DB is busy.", {
    retryable: true, diagnostics: { ...busy, upstream_code: "CODEX_STATE_BUSY" }
  });
  const errno = error instanceof Error && "code" in error ? error.code : undefined;
  let category = "spawn";
  let message = "Could not start the Codex control-plane MCP process.";
  if (errno === "EACCES" || errno === "EPERM") {
    category = "permission_denied";
    message = "Permission denied while starting the Codex control-plane MCP process.";
  } else if (state === "exited") {
    category = "process_exit";
    message = "The Codex control-plane MCP process exited during initialization.";
  } else if (isMcpTimeout(error)) {
    category = "timeout";
    message = "Codex control-plane MCP initialization timed out.";
  } else if (transport?.started) {
    category = "mcp_protocol";
    message = "Codex control-plane MCP protocol initialization failed.";
  }
  return new RepoReaderError("RUNNER_CONTROL_PLANE_STARTUP_FAILED", message, {
    retryable: true,
    diagnostics: { category }
  });
}

function isMcpTimeout(error: unknown): boolean {
  return error instanceof McpError && error.code === ErrorCode.RequestTimeout;
}

async function validateExecutable(executablePath: string) {
  if (!isAbsoluteHostPath(executablePath)) throw new Error("Executable path must be absolute.");
  const resolved = await realpath(executablePath);
  const metadata = await stat(resolved);
  if (!metadata.isFile()) throw new Error("Executable path is not a file.");
  const command = planeCommand(resolved);
  // Compiled TypeScript is a readable Node entrypoint, not an executable shim.
  await access(resolved, command.args.length ? constants.R_OK : constants.X_OK);
  return command;
}

function extractToolPayload(result: Record<string, unknown>, tool: ControlPlaneToolName, requirePayload: boolean): Record<string, unknown> {
  if (isRecord(result.structuredContent)) return result.structuredContent;
  const text = firstMcpText(result.content);
  if (text !== undefined) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (isRecord(parsed)) return parsed;
    } catch {
      // The controlled error below intentionally excludes raw upstream text.
    }
  }
  if (!requirePayload) return {};
  throw new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a malformed MCP tool result.",
    { diagnostics: { category: "tool_result", tool } }
  );
}

function upstreamCallError(tool: ControlPlaneToolName, payload: Record<string, unknown>): RepoReaderError {
  const parsed = ControlPlaneErrorResponseSchema.safeParse(payload);
  if (!parsed.success) {
    return new RepoReaderError(
      "RUNNER_CONTROL_PLANE_CALL_FAILED",
      "Codex control-plane MCP call failed.",
      { diagnostics: { category: "upstream_error", tool } }
    );
  }
  const upstreamCode = parsed.data.error.code;
  const details = parsed.data.error.details;
  if (upstreamCode === "CODEX_PERMISSION_DENIED") {
    const field = isRecord(details) && (details.field === "sandbox" || details.field === "approval_policy")
      ? details.field : undefined;
    return new RepoReaderError("RUNNER_CONTROL_PLANE_INVALID_REQUEST", "Local Codex policy denied the requested permissions.", {
      diagnostics: { category: "permission_denied", tool, upstream_code: upstreamCode, ...(field ? { field } : {}) }
    });
  }
  const busy = upstreamCode === "CODEX_STATE_BUSY" && sqliteBusyDiagnostics(details);
  if (busy) {
    return new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "Codex control-plane state DB is busy.", {
      retryable: true,
      diagnostics: {
        ...busy, tool, upstream_code: upstreamCode,
        ...(tool === "codex_submit_task" && isRecord(details) && details.submissionState === "not_committed"
          ? { submission_state: "not_committed" } : {})
      }
    });
  }
  const workerReason = upstreamCode === "CODEX_WORKER_UNAVAILABLE" && isRecord(details)
    ? WorkerUnavailableReasonSchema.safeParse(details.reason).data : undefined;
  const diagnostics = {
    tool,
    upstream_code: upstreamCode,
    ...(tool === "codex_submit_task"
      ? { upstream_message: redactDiagnostic(parsed.data.error.message).slice(0, 1_000) }
      : {})
  };
  const notFound = upstreamCode.endsWith("_NOT_FOUND")
    || (upstreamCode === "INVALID_ARGUMENT" && /not found/i.test(parsed.data.error.message));
  if (notFound) {
    return new RepoReaderError(
      "RUNNER_CONTROL_PLANE_NOT_FOUND",
      "The requested Codex control-plane resource was not found.",
      { diagnostics: { ...diagnostics, category: "not_found" } }
    );
  }
  if (upstreamCode === "INVALID_ARGUMENT") {
    return new RepoReaderError(
      "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
      "Codex control plane rejected the bounded adapter request.",
      { diagnostics: { ...diagnostics, category: "invalid_request" } }
    );
  }
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_CALL_FAILED",
    "Codex control-plane MCP call failed.",
    {
      retryable: parsed.data.error.retryable ?? false,
      diagnostics: {
        ...diagnostics,
        category: workerReason ? "worker_admission" : upstreamCode === "CODEX_SUBMISSION_UNCONFIRMED"
          ? "submission_unconfirmed" : "upstream_error",
        ...(workerReason ? { worker_reason: workerReason } : {})
      }
    }
  );
}

function processExitedError(tool?: ControlPlaneToolName, dispatched?: false): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_PROCESS_EXITED",
    "The Codex control-plane MCP process exited unexpectedly.",
    { retryable: true, diagnostics: { category: "process_exit", tool, ...(dispatched === false ? { dispatched } : {}) } }
  );
}

function controlPlaneEnvironment(runner: ControlPlaneRunner, routing?: PlaneRouting): Record<string, string> {
  const environment: Record<string, string> = {};
  const keys = runner === "pi_rpc"
    ? [...INHERITED_CONTROL_PLANE_ENV_KEYS, "PI_CODING_AGENT_DIR", "PI_SESSION_DIR"]
    : INHERITED_CONTROL_PLANE_ENV_KEYS;
  for (const key of keys) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  for (const key of PLANE_ROUTING_KEYS) {
    const value = (routing ?? process.env)[key];
    if (value !== undefined) environment[key] = value;
  }
  environment.CODEX_MCP_EXECUTION_MODE = "client";
  return environment;
}
