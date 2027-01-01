import { spawn, type ChildProcessByStdio } from "node:child_process";
import { once } from "node:events";
import { closeSync, mkdirSync, openSync, readSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { CommandDelivery } from "./command_delivery.js";
import { isObject, type Payload } from "./common.js";
import { pi_action, type ObservedAction } from "./execution_evidence.js";
import { PROBE_AFTER_MS, PROBE_TIMEOUT_MS, type ExecutionEvent } from "./execution_observation.js";
import { worker_event } from "./logging_utils.js";
import { force_stop_runtime, WINDOWS_CMD } from "./runtime_process.js";
import { NO_SESSION_RESULT, has_output, nonblank } from "./session_result.js";

class PiRpcError extends Error {}
export class PiTransportError extends PiRpcError {
  constructor(message: string, readonly reason = "pi_ipc_closed", options?: ErrorOptions) { super(message, options); }
}

export interface PiTurnResult {
  status: "completed" | "failed" | "interrupted";
  text: string;
  error: string | null;
  settled: boolean;
  result_source: "assistant" | "tool" | null;
}

export interface PiRunOptions {
  session_id: string;
  operation_id: string;
  cwd: string;
  resume: boolean;
  message: string;
  timeout: number;
  on_accepted: (disposition: string) => void;
  on_progress: (text: string) => void;
  on_observation?: (event: ExecutionEvent) => void;
  on_interrupt?: (stage: "requested" | "acknowledged" | "rejected") => void;
  on_settled?: (result: PiTurnResult) => void;
  on_selection: (selection: Record<string, string>) => void;
  before_prompt: () => void;
  provider?: string | null;
  model_id?: string | null;
  thinking_level?: string | null;
  signal?: AbortSignal;
}

const MAX_LINE = 8 * 1024 * 1024;
const MAX_TIMER_MS = 2_147_483_647;
const INVALID_LINE = "Pi RPC sent invalid or oversized JSONL.";
const EMPTY_RESULT = { text: "", error: null, settled: false, result_source: null } as const;

// Read the header *before* launching Pi: it can initialize native tools with
// the persisted cwd before it responds to the host's first get_state.
function has_bound_session_file(path: string, cwd: string): boolean {
  let fd: number | undefined;
  let header: unknown;
  try {
    fd = openSync(path, "r");
    const chunks: Buffer[] = [];
    for (let size = 0; size <= MAX_LINE; ) {
      const chunk = Buffer.allocUnsafe(4096);
      const bytes = readSync(fd, chunk);
      const index = chunk.subarray(0, bytes).indexOf(10);
      chunks.push(chunk.subarray(0, index < 0 ? bytes : index));
      size += bytes;
      if (!bytes || index >= 0) break;
    }
    header = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new PiRpcError("Pi RPC could not validate the persisted session header.", { cause: error });
  } finally {
    if (fd != null) closeSync(fd);
  }
  if (!isObject(header) || header.type !== "session" || typeof header.id !== "string" || header.cwd !== cwd) {
    throw new PiRpcError("The persisted Pi session is not bound to the registered project cwd.");
  }
  return true;
}

function extension_error(record: Payload): string {
  return typeof record.error === "string" && record.error
    ? "Pi extension failed: " + record.error.slice(0, 500) : "Pi extension failed.";
}

function response_data(record: Payload, command: string, request_id: string): Payload {
  if (record.type !== "response" || record.id !== request_id || record.command !== command) {
    throw new PiRpcError(`Pi RPC sent an unexpected response to ${command}.`);
  }
  if (record.success !== true) {
    const detail = typeof record.error === "string" && record.error ? ": " + record.error.slice(0, 500) : ".";
    throw new PiRpcError(`Pi RPC rejected ${command}${detail}`);
  }
  return isObject(record.data) ? record.data : {};
}

// Expiring the observation must not abandon a pending read: the next line
// might itself be the settlement. The turn loop keeps that same promise.
async function read_before(read: Promise<Payload>, at: number): Promise<Payload | null> {
  if (at === Infinity) return read;
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([read, new Promise<null>(resolve => {
      timer = setTimeout(() => resolve(null), Math.max(0, Math.ceil(at - performance.now()))).unref();
    })]);
  } finally { clearTimeout(timer); }
}

function probe_observation(record: Payload, path: string): ExecutionEvent {
  const state = record.data;
  // Unlike a missing/unsupported observation, a positive change of session
  // makes subsequent untagged events unsafe to attribute to this operation.
  if (record.command === "get_state" && record.success === true && typeof state?.sessionFile === "string" && state.sessionFile !== path) {
    throw new PiTransportError("Pi RPC session binding changed during the turn.", "pi_session_mismatch");
  }
  if (record.command !== "get_state" || record.success !== true || state?.sessionFile !== path
    || typeof state.isStreaming !== "boolean" || typeof state.isCompacting !== "boolean"
    || !Number.isSafeInteger(state.pendingMessageCount) || state.pendingMessageCount < 0) {
    return { kind: "unknown", reason: "pi_state_unverified", connection: "connected" };
  }
  if (!state.isStreaming && !state.isCompacting && !state.pendingMessageCount) {
    return { kind: "unknown", reason: "pi_settlement_missing", connection: "connected" };
  }
  return { kind: "probe", method: "get_state", stage: state.isCompacting ? "background" : undefined };
}

// Avoid readline's unbounded buffering for a missing newline. A paused
// consumer naturally applies backpressure to the child's stdout.
async function* records(output: Readable): AsyncGenerator<Payload> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const chunks: Buffer[] = [];
  let size = 0;
  function parse() {
    let record: unknown;
    try {
      record = JSON.parse(decoder.decode(Buffer.concat(chunks, size)));
    } catch (error) {
      throw new PiRpcError(INVALID_LINE, { cause: error });
    }
    chunks.length = size = 0;
    if (!isObject(record) || typeof record.type !== "string") throw new PiRpcError("Pi RPC sent an invalid record.");
    return record;
  }
  for await (const bytes of output.iterator({ destroyOnReturn: false })) {
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(10, offset);
      const piece = bytes.subarray(offset, newline < 0 ? bytes.length : newline);
      size += piece.length;
      if (size > MAX_LINE) throw new PiRpcError(INVALID_LINE);
      chunks.push(piece);
      if (newline < 0) break;
      yield parse();
      offset = newline + 1;
    }
  }
  if (size) {
    // A broken pipe can truncate a valid settlement in the middle of a
    // frame. Do not confuse that EOF with a complete, invalid JSONL line.
    try { yield parse(); }
    catch (error) { throw new PiTransportError("Pi RPC closed mid-record.", "pi_ipc_closed", { cause: error }); }
  }
}

type PiChild = ChildProcessByStdio<Writable, Readable, null>;

class Session {
  child: PiChild | null = null;
  constructor(readonly cwd: string) {}
  private output!: AsyncGenerator<Payload>;
  private closed!: Promise<void>;
  private closing?: Promise<boolean>;
  private request_id = 0;
  readonly lifetime = new AbortController();
  operation_id: string | null = null;
  prompt: "pending" | "accepted" | "settled" = "pending";
  abort?: { delivery?: CommandDelivery; stage: "deferred" | "dispatching" | "replied"; on_sent?: () => void };
  on_interrupt?: PiRunOptions["on_interrupt"];
  on_observation?: PiRunOptions["on_observation"];
  probe_pending: string | null = null;
  persisted = false;
  signal!: AbortSignal;

  private get accepted(): boolean { return this.prompt === "accepted"; }

  get live(): boolean {
    const child = this.child;
    return !!child && !this.closing && child.exitCode == null && child.signalCode == null
      && child.stdin.writable && !child.stdout.readableEnded && !child.stdout.destroyed;
  }

  async start(executable: string, path: string): Promise<void> {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const args = ["--mode", "rpc", "--session", path];
    // Windows cannot directly execute npm's .cmd launcher. Neither the prompt
    // nor any other request data ever goes on the command line.
    const batch = process.platform === "win32" && /\.(cmd|bat)$/i.test(executable);
    if (batch && /["%\r\n]/.test(executable + path)) throw new PiRpcError("Invalid Pi launcher or session path.");
    const child = this.child = spawn(batch ? WINDOWS_CMD : executable,
      batch ? ["/d", "/v:off", "/s", "/c", `""${executable}" --mode rpc --session "${path}""`] : args,
      { cwd: this.cwd, stdio: ["pipe", "pipe", "ignore"], windowsVerbatimArguments: batch, windowsHide: true });
    this.output = records(child.stdout);
    this.closed = new Promise(resolve => {
      child.once("exit", (exitCode, signal) => {
        worker_event("process_exit", { runtime: "pi_rpc", operation_id: this.operation_id, exitCode, signal });
        resolve();
        // A tool may inherit stdout and outlive Pi. Give already-written
        // settlement records a chance to drain, but don't wait for that tool.
        if (!child.stdout.destroyed) {
          const drain = setTimeout(() => child.stdout.destroy(new PiTransportError("Pi RPC process exited.")), 100).unref();
          child.stdout.once("close", () => clearTimeout(drain));
        }
      });
      child.once("close", () => resolve()); // A spawn error has no exit event.
    });
    // The single read loop owns stream failures, including EPIPE on stdin.
    child.on("error", error => child.stdout.destroy(error));
    child.stdout.on("error", () => {}); // Observed by the reader, if active.
    child.stdout.once("close", () => { if (!this.operation_id) void this.close(); });
    child.stdin.on("error", error => child.stdout.destroy(error));
    await once(child, "spawn");
  }

  send(command: string, id: string, params: Payload = {}, on_sent?: () => void): void {
    this.signal.throwIfAborted();
    if (!this.live) throw new PiTransportError("Pi RPC closed its input before the expected request.");
    const frame = JSON.stringify({ type: command, id, ...params }) + "\n";
    this.child!.stdin.write(frame, on_sent && (error => { if (!error) on_sent(); }));
  }

  async read(): Promise<Payload> {
    for (;;) {
      this.signal.throwIfAborted();
      let next;
      try { next = await this.output.next(); }
      catch (error) {
        this.signal.throwIfAborted();
        if (error instanceof PiRpcError) throw error;
        throw new PiTransportError("Pi RPC stream disconnected.", "pi_ipc_closed", { cause: error });
      }
      this.signal.throwIfAborted();
      if (next.done) throw new PiTransportError("Pi RPC closed its output before the expected response.");
      const record = next.value;
      if (record.type !== "extension_ui_request") return record;
      if (["notify", "setStatus", "setWidget", "setTitle", "set_editor_text"].includes(record.method)) continue;
      const kind = ["select", "confirm", "input", "editor"].includes(record.method) ? record.method : "unsupported request";
      throw new PiRpcError(`Pi interaction blocked (${kind}): this host cannot relay the request; no response was sent.`);
    }
  }

  async request(command: string, params?: Payload): Promise<Payload> {
    // Never accept an idle state replayed from an earlier prompt or an
    // earlier selection check as confirmation of the current session.
    const id = this.operation_id + ":" + command + ":" + ++this.request_id;
    this.send(command, id, params);
    let checkAt = performance.now() + PROBE_TIMEOUT_MS;
    for (;;) {
      const reading = this.read();
      let record = await read_before(reading, checkAt);
      if (!record) {
        checkAt = Infinity;
        this.on_observation?.({ kind: "unknown", connection: "unresponsive", reason: "pi_setup_unconfirmed" });
        record = await reading;
      }
      if (record.type === "extension_error") throw new PiRpcError(extension_error(record));
      if (record.type === "response" && record.id === id) return response_data(record, command, id);
    }
  }

  async check_idle(path: string): Promise<Payload> {
    const state = await this.request("get_state");
    if (state.sessionFile !== path || state.isStreaming !== false || state.isCompacting !== false || state.pendingMessageCount !== 0) {
      throw new PiRpcError("Pi RPC is not bound to the requested idle session.");
    }
    return state;
  }

  async select(path: string, state: Payload, { provider, model_id, thinking_level }: PiRunOptions) {
    if (provider != null) await this.request("set_model", { provider, modelId: model_id });
    if (thinking_level != null) await this.request("set_thinking_level", { level: thinking_level });
    // Pi can acknowledge a new thinking level while silently clamping it.
    if (provider != null || thinking_level != null) state = await this.check_idle(path);
    const selection: Record<string, string> = {};
    const { model, thinkingLevel } = state;
    if (typeof model?.provider === "string" && typeof model.id === "string") {
      selection.provider = model.provider;
      selection.modelId = model.id;
    }
    if (typeof thinkingLevel === "string") selection.thinkingLevel = thinkingLevel;
    if (provider != null && (selection.provider !== provider || selection.modelId !== model_id)) {
      throw new PiRpcError("Pi RPC state did not confirm the requested provider/model.");
    }
    if (thinking_level != null && thinkingLevel !== thinking_level) {
      throw new PiRpcError(`Pi RPC did not apply the requested thinking level ${thinking_level}.`);
    }
    return selection;
  }

  request_abort(delivery?: CommandDelivery): boolean | { alreadyRequested: true } {
    if (this.prompt === "settled" || (this.child && !this.live)) return false;
    // Only a deferred intent can be replaced. A write without a receipt
    // may have taken effect, even after the command's own deadline.
    if (this.abort?.stage === "deferred") {
      try { this.abort.delivery?.check(); }
      catch { this.abort = undefined; }
    }
    if (this.abort) return delivery ? { alreadyRequested: true } : true;
    this.abort = { delivery, stage: "deferred" };
    if (this.accepted) this.apply_abort("immediate");
    return true;
  }

  apply_abort(mode: "immediate" | "deferred"): boolean {
    if (this.abort?.stage !== "deferred") return false;
    const { delivery } = this.abort;
    try {
      delivery?.check();
      this.signal.throwIfAborted();
      if (!this.live) throw new PiTransportError("Pi RPC closed its input before the interrupt.");
      this.on_interrupt?.("requested");
      // Recording intent can block on a writer. Revalidate immediately
      // before cancelling locally or handing an abort to this process.
      if (this.accepted) {
        delivery?.before_send();
        this.abort.stage = "dispatching";
        let sent = false;
        this.abort.on_sent = () => {
          if (!sent) delivery?.mark("sent");
          sent = true;
        };
        this.send("abort", this.operation_id + ":abort", {}, this.abort.on_sent);
      } else delivery?.check();
      return true;
    } catch (error) {
      if (this.abort.stage === "deferred") this.abort = undefined;
      if (mode === "immediate") throw error;
      // A control failure must not escape through the prompt read loop.
      worker_event("pi_interrupt_skipped", { operation_id: this.operation_id }, error);
      return false;
    }
  }

  async turn(path: string, { operation_id, message, on_accepted, on_progress }: PiRunOptions): Promise<PiTurnResult> {
    this.send("prompt", operation_id, { message });
    let text = "", preview = "", last_update = -Infinity, last_event = -Infinity;
    let result_source: PiTurnResult["result_source"] = null;
    let settled = false, aborted = false;
    let error: string | null = null, extensionError: string | null = null;
    let reading: Promise<Payload> | null = null;
    let checkAt = performance.now() + PROBE_TIMEOUT_MS;
    let probe = 0, superseded = false;
    const commands = new Map<string, { test: string | null; label: string | null }>();
    const activity = (method?: string, stage?: string, actions?: ObservedAction[]) => {
      if (!this.accepted) return;
      if (this.probe_pending) superseded = true;
      else checkAt = performance.now() + PROBE_AFTER_MS;
      if (method) this.on_observation?.({ kind: "progress", method, stage, actions });
    };
    // Only events for this prompt count. In particular, agent_end can contain
    // history from a previous turn and isn't proof the process is idle.
    while (!this.accepted || !settled) {
      reading ??= this.read();
      const record = await read_before(reading, checkAt);
      if (!record) {
        // No automatic retries after an unanswered probe. Continue consuming
        // the original stream, including a late reply or terminal event.
        checkAt = Infinity;
        if (!this.accepted || this.probe_pending) {
          if (!superseded) this.on_observation?.({ kind: "unknown", connection: "unresponsive",
            reason: this.accepted ? "pi_probe_timeout" : "pi_prompt_unconfirmed" });
        } else {
          this.probe_pending = operation_id + ":state:" + ++probe;
          superseded = false;
          this.send("get_state", this.probe_pending);
          checkAt = performance.now() + PROBE_TIMEOUT_MS;
        }
        continue;
      }
      reading = null;
      // A fast settlement can precede the prompt receipt. Freeze the first
      // terminal record while still requiring the accepted prompt identity.
      if (settled && record.type !== "response") continue;
      switch (record.type) {
        case "response": {
          if (this.probe_pending && record.id === this.probe_pending) {
            this.probe_pending = null;
            const event = probe_observation(record, path);
            if (!superseded) this.on_observation?.(event);
            checkAt = superseded || event.kind === "probe" ? performance.now() + PROBE_AFTER_MS : Infinity;
            break;
          }
          if (record.command === "get_state") break; // Old or duplicate reply.
          if (record.id === operation_id + ":abort") {
            if (this.abort?.stage === "dispatching" && record.command === "abort" && typeof record.success === "boolean") {
              this.abort.stage = "replied";
              // The matched response proves handoff even before the write
              // callback, but neither ACK nor refusal is a turn outcome.
              this.abort.on_sent?.();
              const stage = record.success ? "acknowledged" : "rejected";
              this.abort.delivery?.mark(stage);
              this.on_interrupt?.(stage);
            }
            break;
          }
          if (record.id !== operation_id || this.accepted) break;
          const { disposition } = response_data(record, "prompt", operation_id);
          if (disposition !== "started" && disposition !== "handled") throw new PiRpcError("Pi RPC did not start the requested prompt.");
          on_accepted(disposition);
          if (disposition === "handled") {
            this.prompt = "settled";
            await this.check_idle(path);
            return { ...EMPTY_RESULT, status: extensionError ? "failed" : "completed", error: extensionError };
          }
          this.prompt = "accepted";
          activity();
          if (!settled) this.apply_abort("deferred");
          break;
        }
        case "extension_error":
          extensionError = extension_error(record);
          break;
        case "message_update": {
          const event = record.assistantMessageEvent;
          if (event?.type === "text_delta" && typeof event.delta === "string") {
            preview = Array.from(preview + event.delta).slice(-2000).join("");
            const now = performance.now();
            if (this.accepted && now - last_update >= 250) {
              on_progress(preview);
              activity();
              last_update = now;
            }
          } else if (["thinking_delta", "toolcall_delta"].includes(event?.type) && performance.now() - last_event >= 250) {
            // Record activity, never the private reasoning or tool arguments.
            activity(event.type, "waiting_for_model");
            last_event = performance.now();
          }
          break;
        }
        case "agent_start":
        case "turn_start":
        case "message_start":
          activity(record.type, "waiting_for_model");
          break;
        case "tool_execution_start": {
          const { toolName, toolCallId, args } = record;
          const action = toolName && toolCallId ? pi_action({ toolName, toolCallId, args }) : undefined;
          if (action?.kind === "command" && commands.size < 64) {
            commands.set(toolCallId, { test: action.test, label: action.command });
          }
          activity(record.type, "executing_tool", action && [action]);
          break;
        }
        case "tool_execution_update":
          if (performance.now() - last_event >= 250) {
            activity(record.type, "executing_tool");
            last_event = performance.now();
          }
          break;
        case "tool_execution_end":
          if (!record.isError && has_output(record.result)) result_source ??= "tool";
          activity(record.type, "waiting_for_model", [pi_action(record, commands.get(record.toolCallId))]);
          commands.delete(record.toolCallId);
          break;
        case "agent_end":
          activity(record.type, "settling");
          break;
        case "message_end": {
          const end = record.message;
          activity(record.type);
          if (end?.role === "toolResult" && has_output(end)) result_source ??= "tool";
          if (end?.role !== "assistant") break;
          if (!Array.isArray(end.content)) throw new PiRpcError("Pi RPC sent invalid assistant content.");
          const response = end.content.filter((block: unknown) => isObject(block) && block.type === "text" && typeof block.text === "string")
            .map((block: Payload) => block.text).join("");
          if (nonblank(response)) {
            text = response;
            result_source = "assistant";
          }
          if (end.stopReason === "error") {
            error = nonblank(end.errorMessage) ? end.errorMessage.slice(0, 500) : "Pi reported a model error.";
          } else if (end.stopReason === "aborted") aborted = true;
          break;
        }
        case "agent_settled":
          if (typeof record.aborted !== "boolean") throw new PiRpcError("Pi RPC sent invalid terminal run state.");
          settled = true;
          aborted ||= record.aborted;
          break;
      }
    }
    this.prompt = "settled";
    error = extensionError ?? error;
    if (!aborted && !error && !result_source) error = NO_SESSION_RESULT;
    return { status: aborted ? "interrupted" : error ? "failed" : "completed", text, error: aborted ? null : error, settled, result_source };
  }

  close(): Promise<boolean> {
    this.lifetime.abort();
    return this.closing ??= this.reap();
  }

  private async reap(): Promise<boolean> {
    if (!this.child) return true;
    const child = this.child;
    child.stdin.end();
    child.stdout.resume();
    // EOF lets Pi dispose native tools. Escalate only for a stuck child.
    const term = child.spawnfile === WINDOWS_CMD ? undefined : setTimeout(() => child.kill(), 1000);
    let killing: Promise<boolean> | undefined;
    const kill = setTimeout(() => {
      killing = force_stop_runtime(child);
      child.stdout.destroy();
      child.stdin.destroy();
    }, 2000);
    try {
      await this.closed;
      return killing ?? true;
    } finally {
      clearTimeout(term);
      clearTimeout(kill);
      child.stdout.destroy();
      child.stdin.destroy();
    }
  }
}

export class PiRpcRunner {
  readonly executable: string;
  readonly state_dir: string;
  readonly capacity: number;
  private sessions = new Map<string, Session>();

  constructor(executable: string, state_dir: string, { capacity }: { capacity: number }) {
    this.executable = resolve(executable);
    this.state_dir = resolve(state_dir, "pi-rpc");
    this.capacity = Math.max(1, capacity);
  }

  session_file(session_id: string): string {
    // Client-supplied chat paths are never used as session IDs.
    if (!/^[\w-]+$/.test(session_id)) throw new PiRpcError("Invalid Pi session ID.");
    return join(this.state_dir, "sessions", session_id + ".jsonl");
  }

  async run(options: PiRunOptions): Promise<PiTurnResult> {
    const { session_id, operation_id, cwd, resume } = options;
    const path = this.session_file(session_id);
    let session = this.sessions.get(session_id);
    if (session?.operation_id != null) throw new PiRpcError("Another Pi turn is already active in this session.");
    // Handled commands need not create a session file. Reuse must still be
    // bound to the cwd in which Pi initialized its native tools.
    if (session?.live && session.cwd !== cwd) {
      throw new PiRpcError("The live Pi session is not bound to the registered project cwd.");
    }
    let evicted: Session | undefined;
    if (!session || !session.live) {
      if (session) {
        evicted = session;
        this.sessions.delete(session_id);
      }
      if (this.sessions.size >= this.capacity) {
        const idle = [...this.sessions].find(([, current]) => current.operation_id == null);
        if (!idle) throw new PiRpcError("All Pi RPC process slots are busy.");
        evicted = idle[1];
        this.sessions.delete(idle[0]);
      }
      session = new Session(cwd);
      this.sessions.set(session_id, session);
    }
    session.operation_id = operation_id;
    session.prompt = "pending";
    session.on_interrupt = options.on_interrupt;
    session.on_observation = options.on_observation;
    let keep = false, dispatched = false;
    let timer: NodeJS.Timeout | undefined;
    const abort = () => session.child?.stdout.destroy(session.signal.reason);
    try {
      if (evicted) await evicted.close();
      // Node treats delays above a signed 32-bit millisecond count as 1 ms.
      // Recheck the monotonic deadline so a late callback never extends it.
      const deadline = new AbortController();
      const expires = performance.now() + Math.round(options.timeout * 1000);
      function checkDeadline() {
        const remaining = Math.ceil(expires - performance.now());
        if (remaining > 0) timer = setTimeout(checkDeadline, Math.min(remaining, MAX_TIMER_MS)).unref();
        else deadline.abort(new DOMException("The operation was aborted due to timeout", "TimeoutError"));
      }
      checkDeadline();
      const signals = [deadline.signal, session.lifetime.signal];
      if (options.signal) signals.push(options.signal);
      session.signal = AbortSignal.any(signals);
      session.signal.throwIfAborted();
      session.signal.addEventListener("abort", abort, { once: true });
      const persisted = has_bound_session_file(path, cwd);
      if (resume && !persisted && (!session.live || session.persisted)) {
        throw new PiRpcError("The persisted Pi session is missing; a new session was not started.");
      }
      if (!session.live) await session.start(this.executable, path);
      const state = await session.check_idle(path);
      let cancelled = session.apply_abort("deferred");
      if (!cancelled) {
        const selection = await session.select(path, state, options);
        if (Object.keys(selection).length) options.on_selection(selection);
        cancelled = session.apply_abort("deferred");
      }
      let result: PiTurnResult;
      if (cancelled) result = { ...EMPTY_RESULT, status: "interrupted" };
      else {
        options.before_prompt();
        dispatched = true;
        result = await session.turn(path, options);
        // A lost abort ACK must not hide an already confirmed settlement,
        // even if the process takes time to retire or the worker stops.
        if (result.settled) options.on_settled?.(result);
      }
      session.persisted = persisted || !!statSync(path, { throwIfNoEntry: false })?.isFile();
      // Never reuse a stream with an outstanding control request.
      keep = !session.probe_pending && session.abort?.stage !== "dispatching";
      return result;
    } catch (error) {
      worker_event("rpc_failed", { runtime: "pi_rpc", operation_id }, error);
      if (dispatched && (session.signal.aborted || error instanceof PiTransportError)) {
        const child = session.child;
        const exited = child?.exitCode != null || child?.signalCode != null;
        const reason = exited ? "pi_exited" : error instanceof PiTransportError ? error.reason
          : session.signal.reason?.name === "TimeoutError" ? "pi_deadline_expired" : "pi_worker_stopped";
        options.on_observation?.({ kind: "unknown", reason, connection: "disconnected" });
      }
      throw error;
    } finally {
      clearTimeout(timer);
      session.abort = undefined;
      session.on_interrupt = undefined;
      session.on_observation = undefined;
      session.signal?.removeEventListener("abort", abort);
      if (keep) session.operation_id = null;
      else {
        if (this.sessions.get(session_id) === session) this.sessions.delete(session_id);
        const confirmed = await session.close();
        const child = session.child;
        if (confirmed && child && (child.exitCode != null || child.signalCode != null)) {
          options.on_observation?.({ kind: "exit", reason: "pi_exited", exitCode: child.exitCode, signal: child.signalCode });
        }
      }
    }
  }

  interrupt(operation_id: string, delivery?: CommandDelivery): boolean | { alreadyRequested: true } {
    delivery?.check();
    for (const session of this.sessions.values()) {
      if (session.operation_id === operation_id) return session.request_abort(delivery);
    }
    return false;
  }

  async close(): Promise<void> {
    const all = [...this.sessions.values()];
    this.sessions.clear();
    await Promise.all(all.map(session => session.close()));
  }
}
