import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { ProjectChatCatalog } from "./catalog.js";
import type { CommandDelivery } from "./command_delivery.js";
import { isObject, json_loads_dict, now_iso, parse_iso, VERSION, type Payload } from "./common.js";
import { is_allowed_path, matches_project_root, type ServerConfig } from "./config.js";
import { app_server_busy, app_server_unavailable, CodexMcpError, pending_interaction_unavailable, send_failed, timeout } from "./errors.js";
import { execution_json, PROBE_AFTER_MS, PROBE_TIMEOUT_MS } from "./execution_observation.js";
import { worker_event } from "./logging_utils.js";
import {
  COMMAND_APPROVAL_METHOD, default_response_for_method, is_supported_interaction_method, PendingInteractionManager,
} from "./pending_interactions.js";
import { force_stop_runtime, WINDOWS_CMD } from "./runtime_process.js";
import { TURN_ACTIVE_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";
import type { McpStorage } from "./storage.js";
import { is_sqlite_busy } from "./storage_database.js";
import { authorize_permissions, sandbox_value_from_policy, validate_fork_config } from "./tool_inputs.js";
import { event_status, event_thread, matches_activity, snapshot_status, TurnTracker, type RegisterTurn } from "./turn_tracker.js";

type Child = ChildProcessWithoutNullStreams;
type Timeout = number | null;
interface Timed { timeout_seconds?: Timeout }
interface ReceiptTarget { turnId?: string; threadId?: string; requestId?: unknown }
interface Paging extends Timed { limit?: number | null; cursor?: string | null }
interface ModelOptions { model?: string | null; reasoning_effort?: string | null }
interface StartOptions extends Timed {
  cwd: string;
  approval_policy: string | null;
  sandbox_policy: Payload | null;
  model: string | null;
}
interface TurnOptions extends StartOptions {
  thread_id: string; input_items: Payload[]; effort: string; summary: string;
  collaboration_mode?: Payload | null; output_schema?: Payload | null;
  chat_id?: string | null; project_id?: string | null; project_path?: string | null;
  before_write?: (id: number, generation: number) => void;
  on_registered?: (turn_id: string, generation: number) => void;
}
interface ForkOptions extends Timed {
  thread_id: string; cwd?: string | null; approval_policy?: string | null; sandbox?: string | null;
  model?: string | null; config?: Payload | null; ephemeral?: boolean;
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const as_object = (value: unknown, key = "result"): Payload => isObject(value) ? value : { [key]: value };
const STOPPED = "Codex app-server was stopped by MCP server.";

function rpc_refusal(reply: Payload) {
  return !("result" in reply) && Number.isInteger(reply.error?.code) && typeof reply.error?.message === "string";
}

// Only inspect commands presented for approval, never the user's free-form
// task or the model's explanation. This is not a shell or OS sandbox.
function requests_worktree_change(params: Payload) {
  const actions = Array.isArray(params.commandActions) ? params.commandActions : [];
  return [params.command, ...actions.map(action => action?.command)].some(worktree_command);
}

function worktree_command(command: unknown): boolean {
  if (typeof command !== "string") return false;
  // Unwrap the shell's command argument, not arbitrary arguments such as
  // a commit message or a search pattern. Keep quoted arguments together.
  // Adjacent fragments such as user.name="A B" form one Git option value.
  const tokens = /(?:"[^"]*"|'[^']*'|[^\s"';&|()])+|[;&|()\n]/g;
  let words = command.match(tokens) ?? [];
  if (/(?:^|[\\/])(?:(?:ba|z)?sh|pwsh|powershell|cmd)(?:\.exe)?["']?$/i.test(words[0] ?? "")) {
    const flag = words.findIndex(word => /^(?:-l?c|-command|\/c)$/i.test(word));
    if (flag !== -1) {
      const body = words.slice(flag + 1).join(" ").replace(/^(['"])([\s\S]*)\1$/, "$2");
      words = body.match(tokens) ?? [];
    }
  }
  let start = true;
  for (let i = 0; i < words.length; i++) {
    const word = words[i].replace(/^["']|["']$/g, "");
    if (/^[;&|()\n]$/.test(words[i])) { start = true; continue; }
    if (!start || /^(?:env|command|exec|[A-Za-z_]\w*=.*)$/.test(word)) continue;
    start = false;
    if (!/(?:^|[\\/])git(?:\.exe)?$/i.test(word)) continue;
    let j = i + 1;
    while (words[j]) {
      const option = words[j].replace(/^["']|["']$/g, "");
      if (!option.startsWith("-")) break;
      j += /^(?:-C|-c|--git-dir|--work-tree|--namespace|--config-env)$/.test(option) ? 2 : 1;
    }
    if (/^["']?worktree["']?$/i.test(words[j])
        && /^["']?(?:add|move|remove|lock|unlock|prune|repair)["']?$/i.test(words[j + 1])) return true;
  }
  return false;
}

const RECEIPT_HIGH_WATER = 32;
const RECEIPT_EVENTS = new Set([
  "item/completed", "turn/completed", "turn/aborted", "turn/cancelled", "turn/canceled",
  "turn/interrupted", "turn/error", "turn/failed", "turn/updated", "turn/status/updated",
]);

type Exit = Parameters<TurnTracker["mark_active_turns_unknown"]>[0];

function reconcile_exit(tracker: TurnTracker, exit: Exit, interactions?: PendingInteractionManager): void {
  const { process_generation, reason } = exit;
  tracker.mark_active_turns_unknown(exit);
  interactions?.flush_responses(sent => sent.generation === process_generation);
  tracker.storage.mark_pending_interactions_orphaned({ process_generation, reason, resolved_at: now_iso() });
}

// A writer can outlive shutdown. The empty file's name is the whole receipt:
// creation is atomic and concurrent executors can safely replay the same exit.
const exit_directory = (storage: McpStorage) => storage.path + ".app-server-exits";
const exit_marker = (storage: McpStorage, exit: Exit) =>
  join(exit_directory(storage), exit.process_generation + (exit.disconnected ? ".disconnected" : ".exited"));

export function recover_app_server_exits(storage: McpStorage): void {
  const dir = exit_directory(storage);
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const match = /^([1-9]\d*)\.(exited|disconnected)$/.exec(name);
    if (!match) continue;
    const disconnected = match[2] === "disconnected";
    storage.transaction(() => reconcile_exit(new TurnTracker(storage), {
      process_generation: Number(match[1]), disconnected,
      reason: disconnected ? "Codex app-server disconnected." : "Codex app-server exited.",
    }));
    rmSync(join(dir, name), { force: true });
  }
}

// Stop waiting for local evidence, not the write that is preserving it.
async function wait_for_receipt(receipt: Promise<void>, deadline: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  const remaining = deadline - performance.now();
  const expired = () => timeout("Control deadline elapsed waiting for a runtime receipt.");
  if (remaining <= 0) throw expired();
  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(signal!.reason);
  const timer = Number.isFinite(remaining) ? setTimeout(() => stopped.reject(expired()), remaining) : undefined;
  signal?.addEventListener("abort", cancel, { once: true });
  try { await Promise.race([receipt, stopped.promise]); }
  finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
  }
}

export class CodexAppServerClient {
  process: Child | null = null;
  readonly tracker: TurnTracker;
  process_generation = 0;
  started_at: string | null = null;
  last_error: string | null = null;
  initialize_result: Payload | null = null;
  private request_id = 0;
  private readonly pending = new Map<number, PromiseWithResolvers<unknown> & { method: string }>();
  private readonly server_requests = new Set<string>();
  private readonly probes = new Map<number, Payload>();
  private readonly interrupts = new Map<number, { turn_id: string; reply(rejected: boolean): void }>();
  private readonly uncertain_turns = new Set<string>();
  private readonly receipts = new Map<Promise<void>, ReceiptTarget>();
  private skip_stream_writes = false;
  private monitor?: NodeJS.Timeout;
  private deferred_exit?: Exit;
  private exit_retry?: NodeJS.Timeout;
  private readonly recent_events: Payload[] = [];
  private starting: Promise<void> | null = null;
  private stopping: Promise<void> | null = null;
  private exited: Promise<void> | null = null;
  private killing?: Promise<boolean>;
  private last_exit: Payload | null = null;
  private disconnected_generation = -1;

  constructor(readonly config: ServerConfig, readonly storage: McpStorage,
    private readonly catalog = new ProjectChatCatalog(config, storage),
    private readonly late_review?: (operation_id: string, response: Payload) => void,
    readonly interactions = new PendingInteractionManager(storage)) {
    this.tracker = new TurnTracker(storage, config, () => this.process ? this.process_generation : null);
  }

  get running(): boolean {
    const child = this.process;
    return !!child && this.disconnected_generation !== this.process_generation && child.exitCode == null && child.signalCode == null
      && !child.stdout.readableEnded && !child.stdin.destroyed && !child.killed;
  }

  async start(timeout_seconds = 30): Promise<void> {
    if (this.stopping) await this.stopping;
    if (this.starting) return this.starting;
    if (this.running) return;
    // Exactly one initialize handshake even if unrelated RPCs start together.
    this.starting = this.launch(timeout_seconds);
    try { await this.starting; }
    finally { this.starting = null; }
  }

  private async launch(timeout_seconds: number): Promise<void> {
    if (this.process) await this.stop();
    this.flush_exit();
    const { codex_binary_path: binary, codex_home, bound_projects, state_db_path, projects_root } = this.config;
    if (!existsSync(binary)) throw app_server_unavailable("Codex binary does not exist: " + binary);
    const batch = process.platform === "win32" && /\.(cmd|bat)$/i.test(binary);
    if (batch && /["%\r\n]/.test(binary)) throw app_server_unavailable("Invalid Codex launcher path.");
    this.process_generation = this.storage.allocate_app_server_generation();
    this.interrupts.clear();
    this.uncertain_turns.clear();
    this.started_at = now_iso();
    this.last_error = null;
    this.last_exit = null;
    this.initialize_result = null;
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: codex_home };
    // An installed journal hook must follow the owning workspace's database.
    if (bound_projects !== null) env.CODEX_MCP_STATE_DB = state_db_path;
    const child = this.process = spawn(batch ? WINDOWS_CMD : binary,
      batch ? ["/d", "/v:off", "/s", "/c", `""${binary}" app-server"`] : ["app-server"],
      { cwd: projects_root, env, windowsVerbatimArguments: batch, windowsHide: true });
    const exited = Promise.withResolvers<void>();
    this.exited = exited.promise;
    const fail = (error: Error) => this.disconnected(child, message(error));
    child.on("error", fail);
    child.stdin.on("error", fail);
    child.stdin.once("close", () => this.disconnected(child, "Codex app-server stdin closed."));
    child.stderr.on("error", error => {
      if (this.process === child) this.last_error = "Codex app-server stderr: " + message(error);
    });
    child.stderr.resume(); // Drain without exposing runtime stderr through MCP.
    const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
    lines.on("error", fail);
    lines.on("line", line => {
      if (this.process === child) this.receive(child, line);
    });
    lines.once("close", () => this.disconnected(child, "Codex app-server stdout closed."));
    child.once("exit", (exitCode, signal) => {
      // 'exit' belongs to the app-server. A tool can inherit its stdout and
      // delay 'close' indefinitely. Drain final protocol bytes, not the tool.
      let timer: NodeJS.Timeout | undefined;
      this.last_exit = { exitCode, signal, exitedAt: now_iso() };
      worker_event("process_exit", { runtime: "codex_app_server", generation: this.process_generation, exitCode, signal });
      const drained = () => {
        clearTimeout(timer);
        lines.off("close", drained);
        lines.close();
        child.stdout.destroy();
        child.stderr.destroy();
        // Let continuations bind a receipt read in the last frame first.
        setImmediate(async () => {
          // The launcher can exit before taskkill finishes the runtime tree.
          const unconfirmed = this.killing && !await this.killing;
          const reason = this.last_error && this.disconnected_generation === this.process_generation
            ? this.last_error : `Codex app-server exited (${signal ?? exitCode}).`;
          this.disconnect_requests(reason);
          // Queue behind the final frames and finish before allowing a new
          // generation. An exit cannot replace a received turn/completed.
          const process_generation = this.process_generation;
          const exit = { process_generation, reason, exitCode, signal, disconnected: unconfirmed };
          const cleanup = () => reconcile_exit(this.tracker, exit, this.interactions);
          await this.save_received("active turn cleanup", cleanup, {}, () => {
            this.deferred_exit = exit;
            this.best_effort("exit marker", () => {
              mkdirSync(exit_directory(this.storage), { recursive: true });
              writeFileSync(exit_marker(this.storage, exit), "");
            });
            if (this.config.execution_mode === "inline") {
              const db = this.storage.connection;
              this.exit_retry = setInterval(() => {
                if (!db.isOpen) clearInterval(this.exit_retry);
                else this.best_effort("deferred exit", () => this.flush_exit());
              }, 2000).unref();
            }
          });
          exited.resolve();
        });
      };
      if (child.stdout.readableEnded || child.stdout.destroyed) drained();
      else {
        timer = setTimeout(drained, 50);
        lines.once("close", drained);
      }
    });
    try {
      const result = await this.rpc("initialize", {
        protocolVersion: "2025-01-10", clientInfo: { name: "codex-control-plane-mcp", version: VERSION },
        capabilities: { experimentalApi: true },
      }, timeout_seconds);
      if (this.process !== child || !this.running) throw app_server_unavailable("Codex app-server closed during initialization.");
      this.initialize_result = as_object(result);
      await this.notify("initialized", {});
      if (this.running && ["inline", "worker"].includes(this.config.execution_mode)) {
        this.monitor = setInterval(() => this.best_effort("turn observation", () => this.observe_quiet_turns()), PROBE_TIMEOUT_MS);
        this.monitor.unref();
      }
    } catch (error) {
      if (this.process === child) await this.stop();
      throw error;
    }
  }

  private disconnected(child: Child, reason: string): void {
    if (this.process !== child || this.stopping || (child.pid && (child.exitCode != null || child.signalCode != null))) return;
    void this.stop(reason);
  }

  private disconnect_requests(reason: string): void {
    clearInterval(this.monitor);
    this.probes.clear();
    this.disconnected_generation = this.process_generation;
    this.last_error = reason;
    for (const future of this.pending.values()) future.reject(app_server_unavailable(reason));
    this.pending.clear();
    const options = { process_generation: this.process_generation, reason };
    this.best_effort("pending interaction cleanup", () => this.interactions.orphan_live(options));
  }

  flush_exit(): void {
    const exit = this.deferred_exit;
    if (!exit) return;
    this.storage.transaction(() => reconcile_exit(this.tracker, exit, this.interactions));
    rmSync(exit_marker(this.storage, exit), { force: true });
    this.deferred_exit = undefined;
    clearInterval(this.exit_retry);
  }

  flush_exit_before_close(): void {
    clearInterval(this.exit_retry);
    // One bounded BEGIN after the ordered receipt queue and tasks have drained.
    try { this.flush_exit(); }
    catch (error) {
      worker_event("exit_cleanup_deferred", { generation: this.process_generation }, error);
      this.deferred_exit = undefined;
    }
  }

  async stop(reason = STOPPED): Promise<void> {
    if (this.stopping) return this.stopping;
    const child = this.process;
    if (!child) return;
    // Serialize restart with both the old handle's exit and the bounded drain.
    // A spawn failure has no pid and will not emit 'exit'.
    this.stopping = child.pid ? this.exited : Promise.resolve();
    let deadline: NodeJS.Timeout | undefined;
    if (!child.pid || (child.exitCode == null && child.signalCode == null)) {
      this.disconnect_requests(reason);
      this.best_effort("disconnected turns", () => this.tracker.mark_active_turns_unknown({
        process_generation: this.process_generation, reason, disconnected: true,
      }));
    }
    if (child.pid && child.exitCode == null && child.signalCode == null) {
      deadline = setTimeout(() => { this.killing = force_stop_runtime(child); }, 5000);
      child.stdin.end();
      // Killing cmd.exe here would orphan its app-server and release the
      // operation's locks early. Let stdin EOF retire the batch launcher.
      if (child.spawnfile !== WINDOWS_CMD) child.kill();
    }
    try { await this.stopping; }
    finally {
      clearTimeout(deadline);
      this.killing = undefined;
      this.process = null;
      this.stopping = null;
    }
  }

  async restart({ start_after_restart, timeout_seconds, force = false }: {
    start_after_restart: boolean; timeout_seconds: number; force?: boolean;
  }): Promise<Payload> {
    if (this.has_active_work() && !force) throw app_server_busy(
      "Codex app-server has active MCP work and was not restarted.", this.active_work_snapshot(),
    );
    const before_pid = this.running ? this.process?.pid ?? null : null;
    const beforeProcessGeneration = this.process_generation;
    await this.stop(force ? "Codex app-server was force-restarted by MCP client." : STOPPED);
    if (start_after_restart) {
      try { await this.start(Math.min(30, timeout_seconds)); }
      catch (error) {
        if (error instanceof CodexMcpError && error.code === "CODEX_TIMEOUT" && timeout_seconds <= 30) {
          throw timeout("Codex app-server restart timed out.", { action: "restart", timeout_seconds });
        }
        throw error;
      }
    }
    const after_pid = this.running ? this.process?.pid ?? null : null;
    const active_work = this.active_work_snapshot();
    return {
      ok: true, restarted: before_pid !== null, started: after_pid !== null,
      before_pid, after_pid, beforePid: before_pid, afterPid: after_pid,
      beforeProcessGeneration, processGeneration: this.process_generation, active_work,
      activeWork: {
        pendingRequests: active_work.pending_requests, activeTurns: active_work.active_turns,
        pendingInteractions: active_work.pending_interactions,
      },
    };
  }

  has_active_work(): boolean {
    const work = this.active_work_snapshot();
    return !!(work.pending_requests || work.active_turns.length || work.pending_interactions);
  }

  active_work_snapshot() {
    return {
      pending_requests: this.pending.size, active_turns: this.tracker.running_turns(this.process_generation),
      pending_interactions: this.storage.count_pending_interactions({ process_generation: this.process_generation }),
    };
  }

  status_snapshot({ include_recent_events = false } = {}): Payload {
    return {
      ok: true, running: this.running, started: this.started_at != null, pid: this.running ? this.process?.pid : null,
      returnCode: this.process?.exitCode ?? this.last_exit?.exitCode ?? null, lastExit: this.last_exit,
      startedAt: this.started_at, processGeneration: this.process_generation,
      pendingRequests: this.pending.size, activeTurns: this.tracker.running_turns(this.process_generation),
      pendingInteractions: this.interactions.list_interactions({
        status: "pending", process_generation: this.process_generation, limit: 50,
      }),
      recentEventCount: this.recent_events.length, lastError: this.last_error,
      codexBinaryPath: this.config.codex_binary_path, codexBinaryExists: existsSync(this.config.codex_binary_path),
      codexHome: this.config.codex_home, ...(include_recent_events ? { recentEvents: this.recent_events.slice(-20) } : {}),
    };
  }

  async request(method: string, params: Payload | null, timeout_seconds: Timeout = null): Promise<unknown> {
    await this.start();
    if (method === "turn/start" && params?.threadId) return this.start_request(params, timeout_seconds);
    return this.rpc(method, params, timeout_seconds);
  }

  private async rpc(method: string, params: Payload | null, timeout_seconds: Timeout,
    before_write?: TurnOptions["before_write"], on_sent?: () => void): Promise<unknown> {
    const id = ++this.request_id;
    const generation = this.process_generation;
    const future = Promise.withResolvers<unknown>();
    this.pending.set(id, { ...future, method });
    const timer = timeout_seconds == null ? null : setTimeout(() => {
      this.last_error = "request timeout: " + method;
      future.reject(timeout("Codex app-server request timed out: " + method, { method }));
    }, timeout_seconds * 1000);
    try {
      const frame = { jsonrpc: "2.0", id, method, params };
      const [result] = await Promise.all([future.promise, this.send(frame, frame, before_write, on_sent)]);
      return isObject(result) ? { ...result, _requestId: id, _processGeneration: generation } : result;
    } catch (error) {
      worker_event("rpc_failed", { runtime: "codex_app_server", method, request_id: id, generation }, error);
      throw error;
    } finally {
      if (timer) clearTimeout(timer);
      this.pending.delete(id);
    }
  }

  notify(method: string, params: Payload) { return this.send({ jsonrpc: "2.0", method, params }); }
  respond_success(id: unknown, result: Payload) { return this.send({ jsonrpc: "2.0", id, result }); }

  private async send(payload: Payload, evidence = payload, before_write?: TurnOptions["before_write"], on_sent?: () => void): Promise<void> {
    const child = this.process;
    if (!child || !this.running) throw app_server_unavailable("Codex app-server is not running.");
    // A single stream write per frame keeps concurrent requests ordered. Use
    // the write callback for backpressure and EPIPE, never another readline.
    const line = JSON.stringify(payload) + "\n";
    before_write?.(payload.id, this.process_generation);
    await new Promise<void>((resolve, reject) => {
      child.stdin.write(line, error => {
        if (error) return reject(error);
        on_sent?.();
        resolve();
      });
    });
    if (child === this.process) this.audit("outbound", evidence, now_iso());
  }

  private best_effort(label: string, fn: () => void, stream = false) {
    if (stream && this.skip_stream_writes) return;
    try { fn(); }
    catch (error) {
      this.last_error = label + " failed: " + message(error);
      // One stdout chunk can contain hundreds of progress frames. Shed
      // only lossy telemetry until timers run, never receipts or controls.
      if (stream && is_sqlite_busy(error)) {
        this.skip_stream_writes = true;
        setImmediate(() => { this.skip_stream_writes = false; });
      }
    }
  }

  get has_pending_receipts(): boolean { return this.receipts.size > 0; }

  // A serverRequest/resolved notification may have no turn ID. Match the
  // exact request on its thread; unrelated turns need not drain first.
  private blocking_receipt(turnId: string, threadId?: string, requestId?: unknown): Promise<void> | undefined {
    for (const [receipt, target] of this.receipts) {
      if ((turnId && target.turnId === turnId && (!threadId || !target.threadId || target.threadId === threadId))
        || (requestId != null && target.requestId === requestId && target.threadId === threadId)) return receipt;
    }
  }

  // Persist only non-repeatable evidence in wire order. Backpressure the
  // stream during contention instead of accumulating an unbounded backlog.
  private save_received(label: string, save: () => void, target: ReceiptTarget = {}, on_loss?: (error: unknown) => void): Promise<void> {
    const child = this.process;
    const receipt = this.storage.persist_receipt(() => {
      if (child === this.process) save();
    }).catch(error => {
      this.last_error = label + " failed: " + message(error);
      if (child === this.process) on_loss?.(error);
    }).finally(() => {
      this.receipts.delete(receipt);
      if (this.receipts.size === RECEIPT_HIGH_WATER - 1) child?.stdout.resume();
    });
    this.receipts.set(receipt, target);
    if (this.receipts.size === RECEIPT_HIGH_WATER) child?.stdout.pause();
    return receipt;
  }

  private audit(direction: string, payload: Payload, received_at: string): void {
    this.best_effort("app-server audit write", () => this.storage.record_app_server_event(
      direction, payload, received_at, { process_generation: this.process_generation },
    ), true);
  }

  private may_observe(turn: Payload): boolean {
    if (!turn.request_id || !turn.project_path || turn.process_generation !== this.process_generation) return false;
    if (this.config.bound_projects === null) return is_allowed_path(turn.project_path, this.config.allowed_roots);
    try {
      this.catalog.require_recorded_project(turn.project_id, turn.project_path);
      return true;
    } catch { return false; }
  }

  // Probe only accepted turns on this exact live handle. Never call request()
  // here: it starts a replacement server if the original is no longer running.
  private observe_quiet_turns(): void {
    if (!this.running) return;
    for (const params of this.interactions.flush_responses()) this.mark_resolved(params);
    const active = this.tracker.running_turns(this.process_generation);
    for (const [id, probe] of this.probes) {
      if (!this.pending.has(id) && (probe.superseded || !active.some(t => t.turn_id === probe.turn_id && t.execution_json === probe.execution_json))) {
        this.probes.delete(id);
      }
    }
    for (const turn of active) {
      if (this.pending.size >= this.config.max_app_server_pending_requests) break;
      const observed = json_loads_dict(turn.execution_json);
      if (observed.reason && observed.reason !== "unrecognized_turn_status") continue;
      if (Date.now() - (parse_iso(observed.lastObservedAt) ?? 0) < PROBE_AFTER_MS
        || [...this.probes.values()].some(p => p.turn_id === turn.turn_id) || !this.may_observe(turn)) continue;
      const params = { threadId: turn.thread_id, includeTurns: true };
      void this.rpc("thread/read", params, PROBE_TIMEOUT_MS / 1000, id => this.probes.set(id, turn)).catch(error => {
        if (!this.running || turn.process_generation !== this.process_generation) return;
        const reason = error instanceof CodexMcpError && error.code === "CODEX_TIMEOUT" ? "turn_probe_timeout" : "turn_probe_failed";
        this.best_effort("turn observation failure", () => this.record_probe(turn, null, reason));
      });
    }
  }

  private probe_target(target: Payload): Payload | undefined {
    if (target.superseded) return;
    const turn = this.storage.get_tracked_turn(target.turn_id);
    // A matching event since dispatch supersedes this potentially old read.
    if (turn && turn.process_generation === target.process_generation && turn.thread_id === target.thread_id
      && turn.request_id === target.request_id && turn.project_id === target.project_id && turn.project_path === target.project_path
      && turn.execution_json === target.execution_json && TURN_ACTIVE_STATUSES.has(turn.status) && this.may_observe(turn)) return turn;
  }

  private probe_snapshot(target: Payload, result: unknown): Payload | null {
    const thread = isObject(result) && result.thread;
    if (!isObject(thread) || thread.id !== target.thread_id || !Array.isArray(thread.turns)
      || (thread.cwd != null && !(typeof thread.cwd === "string" && matches_project_root(thread.cwd, target.project_path)))) return null;
    const turns = thread.turns.filter((t: unknown) => isObject(t) && t.id === target.turn_id);
    return turns.length === 1 ? turns[0] : null;
  }

  private record_probe(target: Payload, snapshot: Payload | null, reason: string): void {
    this.storage.transaction(() => {
      const turn = this.probe_target(target);
      if (!turn) return;
      const at = now_iso();
      if (snapshot) {
        if (this.tracker.record_thread_snapshot({ id: turn.thread_id, turns: [snapshot] }, { received_at: at, method: "thread/read" })) return;
        reason = "turn_state_unverified";
      }
      // Stop polling on inconclusive evidence. Keep the request association
      // after timeout so a late reply or a new event can still recover it.
      target.execution_json = execution_json(turn, {
        kind: "unknown", reason, connection: reason === "turn_probe_timeout" ? "unresponsive" :
          reason === "turn_probe_failed" ? "unknown" : "connected",
      }, at);
      this.storage.update_tracked_turn_status(turn.turn_id, {
        status: turn.status, updated_at: turn.updated_at, execution_json: target.execution_json,
      });
    });
  }

  private receive(child: Child, line: string): void {
    let payload: unknown;
    try { payload = JSON.parse(line); } catch { return; }
    if (!isObject(payload)) return;
    const received_at = now_iso();
    if ("method" in payload) {
      const { method, id } = payload;
      const params = isObject(payload.params) ? payload.params : {};
      if (id != null && this.running) {
        // A response identifies only the pipe and typed JSON-RPC id. Reserve
        // it before SQLite can stall, even if a duplicate names another turn.
        const key = JSON.stringify([this.process_generation, id]);
        if (this.server_requests.has(key)) return;
        this.server_requests.add(key);
        const response = typeof method === "string" ? this.server_request(child, method, id, params, received_at)
          : this.send({ jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid request method." } });
        void response.catch(error => {
          // A failed response write does not authorize a second frame.
          if (child === this.process) this.last_error = "server request handling failed: " + message(error);
        }).finally(() => this.server_requests.delete(key));
      }
      if (typeof method !== "string") return;
      const event = id == null ? payload : { jsonrpc: "2.0", method, params };
      this.recent_events.push(event);
      if (this.recent_events.length > 1000) this.recent_events.shift();
      const turn_id = String(params.turnId || params.reviewTurnId || params.turn?.id || "");
      if (turn_id && (id == null || is_supported_interaction_method(method))) {
        for (const probe of this.probes.values()) {
          if (probe.turn_id === turn_id && !probe.superseded && matches_activity(method, params, probe)) probe.superseded = true;
        }
      }
      const save = () => {
        this.tracker.record_event(event, { received_at });
        if (method.startsWith("turn/")) this.interactions.expire_settled_turn(turn_id);
      };
      if (method === "serverRequest/resolved" && id == null) {
        void this.save_received("interaction resolved", () => {
          const request = this.interactions.server_resolved(params, this.process_generation);
          if (request) this.mark_resolved(request);
        }, { threadId: params.threadId, requestId: params.requestId }, () => {
          this.interactions.server_resolved(params, this.process_generation, false);
        });
      } else if (id == null && RECEIPT_EVENTS.has(method)) {
        // A lost completion makes the active row unsafe for control. A
        // progress update or a different thread's event does not.
        void this.save_received("turn receipt", save, { turnId: turn_id, threadId: event_thread(params) }, () => {
          if (!turn_id || !TURN_COMPLETION_OBSERVED_STATUSES.has(event_status(method, params) ?? "")) return;
          let relevant = true;
          this.best_effort("turn receipt target lookup", () => {
            const turn = this.storage.get_tracked_turn(turn_id);
            if (turn) relevant = turn.process_generation === this.process_generation && matches_activity(method, params, turn);
          });
          if (relevant) this.uncertain_turns.add(turn_id);
        });
      } else if (id == null && !is_supported_interaction_method(method))
        this.best_effort("turn tracker event write", () => this.storage.transaction(save), true);
    } else {
      const future = this.pending.get(payload.id);
      const interrupt = this.interrupts.get(payload.id);
      if (interrupt) {
        // An interrupt reply acknowledges a request, not a turn status.
        // Keep the first valid reply even if the command timed out earlier.
        if ("error" in payload ? "result" in payload || typeof payload.error?.message !== "string" : !isObject(payload.result)) return;
        this.interrupts.delete(payload.id);
        this.pending.delete(payload.id);
        interrupt.reply("error" in payload);
        if ("error" in payload) future?.reject(send_failed(String(payload.error.message || "Interrupt rejected."), { rpcRejected: true }));
        else future?.resolve(payload.result);
        this.audit("inbound", payload, received_at);
        return;
      }
      const probe = this.probes.get(payload.id);
      if (probe) {
        this.probes.delete(payload.id);
        this.pending.delete(payload.id);
        future?.resolve(null);
        const rejected = "error" in payload;
        const snapshot = rejected ? null : this.probe_snapshot(probe, payload.result);
        void this.save_received("turn observation reply", () => {
          this.record_probe(probe, snapshot, rejected ? "turn_probe_rejected" : "turn_not_in_snapshot");
          this.interactions.expire_settled_turn(probe.turn_id);
        }, { turnId: probe.turn_id }, () => {
          if (!snapshot || !TURN_COMPLETION_OBSERVED_STATUSES.has(
            snapshot_status(snapshot, probe.thread_id, probe.turn_id, "thread/read") ?? "")) return;
          // A blocked read cannot disprove the terminal evidence either.
          let superseded = false;
          this.best_effort("probe target lookup", () => { superseded = !this.probe_target(probe); });
          if (!superseded) this.uncertain_turns.add(probe.turn_id);
        });
        return; // Never import or journal the rest of a thread's history.
      }
      if (future) {
        // A matched RPC error is a refusal, unlike a timeout or lost pipe:
        // the caller has a definite answer about this request.
        if ("error" in payload) future.reject(send_failed(String(payload.error?.message || "Codex app-server error"),
          rpc_refusal(payload) ? { rpcRejected: true, method: future.method } : { rpcMalformed: true }));
        else {
          const result = payload.result ?? null;
          this.best_effort("thread snapshot write", () => this.tracker.record_thread_snapshot(result, { received_at }));
          future.resolve(result);
        }
      } else if (Number.isSafeInteger(payload.id)) {
        void this.save_received("late turn receipt", () => this.late_turn_receipt(payload, received_at),
          { turnId: payload.result?.turnId ?? payload.result?.turn?.id });
        if (payload.result?.thread?.turns) return; // Duplicate or superseded read.
      }
    }
    this.audit("inbound", payload, received_at);
  }

  // Never infer a missing receipt from the newest turn on a thread. A late
  // response still has a unique (process generation, request id) binding.
  private late_turn_receipt(reply: Payload, updated_at: string): void {
    const { storage, process_generation } = this;
    storage.transaction(() => {
      const row = storage.get(`SELECT * FROM codex_operations WHERE app_server_generation = ?
        AND turn_id IS NULL AND status = 'running' AND phase = 'recovery_pending'
        AND execution_json ->> 'requestId' = ?`, [process_generation, reply.id]);
      if (!row) return;
      const { operation_id, thread_id, chat_id, cwd, project_id } = row;
      const failed = "error" in reply;
      if (failed && !rpc_refusal(reply)) return;
      if (!failed && row.operation_type === "review_start") {
        this.late_review?.(operation_id, { ...reply.result, _processGeneration: process_generation, _requestId: reply.id });
        return;
      }
      const status = failed ? "failed" : "running";
      const turn_id = reply.result?.turnId || reply.result?.turn?.id;
      if (!failed) {
        if (!turn_id || (reply.result.threadId && reply.result.threadId !== thread_id)) return;
        const request = json_loads_dict(row.request_json);
        this.register_start({ thread_id, chat_id, project_id, project_path: cwd, user_message: request.message,
          turn_id, request_id: String(reply.id), process_generation }, reply.result.turn);
      }
      storage.update_operation(operation_id, {
        status, phase: status, turn_id: failed ? null : turn_id, updated_at, execution_json: null,
        completed_at: failed ? updated_at : null, last_error: failed ? "Codex rejected " + (row.operation_type === "review_start" ? "review/start." : "turn/start.") : null,
      });
      storage.update_prompt_submission_by_operation(operation_id, { status, turn_id: failed ? null : turn_id, updated_at });
      if (failed) storage.release_terminal_claim(operation_id, status, updated_at);
      else storage.update_operation_scheduling(operation_id, { queue_status: status, queued_reason: null, updated_at });
    });
  }

  private async server_request(child: Child, method: string, id: unknown, params: Payload, received_at: string): Promise<void> {
    if (!is_supported_interaction_method(method)) return this.respond_success(id, {});
    if (this.config.bridge_project_ids !== null && method === COMMAND_APPROVAL_METHOD && requests_worktree_change(params)) {
      worker_event("approval_declined", { reason: "bridge_worktree_change", generation: this.process_generation });
      return this.respond_success(id, default_response_for_method(method, params));
    }
    const timeout_seconds = this.config.approval_response_timeout_seconds;
    const process_generation = this.process_generation;
    const interactionId = await this.storage.persist_receipt(() => {
      if (child !== this.process || !this.running) throw app_server_unavailable("The requesting app-server exited.");
      const existing = this.storage.get(`SELECT 1 FROM pending_interactions WHERE process_generation = ?
        AND app_server_request_id = ? AND thread_id IS ? AND turn_id IS ? LIMIT 1`,
      [process_generation, String(id), params.threadId ?? null, params.turnId ?? null]);
      if (existing) throw pending_interaction_unavailable("This app-server request is no longer pending.");
      const turn = params.turnId && this.storage.get_tracked_turn(params.turnId);
      // A turn/start reply and its first request can share one stdout read.
      // Registration may still be pending; reserve() requires the actual turn.
      if (this.uncertain_turns.has(params.turnId) || (turn && (turn.process_generation !== process_generation
        || !TURN_ACTIVE_STATUSES.has(turn.status) || turn.completed_at || (params.threadId && turn.thread_id !== params.threadId))))
        throw pending_interaction_unavailable("The requested turn is not active on this app-server.");
      // A question may describe a turn, but must never create or authorize it.
      if (turn) this.tracker.record_event({ jsonrpc: "2.0", method, params }, { received_at });
      const interaction = this.interactions.create({
        app_server_request_id: id, method, params, process_generation, timeout_seconds,
        send_response: async (result, redacted, reserve, delivery) => {
          // The timeout decline itself runs after the manual answer window.
          const remaining = Date.parse(interaction.expiresAt) - Date.now();
          const deadline = remaining > 0 ? performance.now() + remaining : Infinity;
          let receipt;
          while ((receipt = this.blocking_receipt(params.turnId, params.threadId, id)))
            await wait_for_receipt(receipt, deadline, delivery?.signal);
          delivery?.signal?.throwIfAborted();
          if (child !== this.process || !this.running || this.process_generation !== process_generation
            || this.uncertain_turns.has(params.turnId))
            throw app_server_unavailable("The original interaction is not live on this app-server.");
          await this.send({ jsonrpc: "2.0", id, result }, { jsonrpc: "2.0", id, result: redacted }, reserve,
            () => delivery?.mark("sent"));
        },
      });
      this.best_effort("turn tracker event write", () => this.tracker.mark_pending_interaction(method, params));
      return interaction.interactionId;
    }).catch(error => {
      if (child !== this.process || !this.running) return;
      this.last_error = `server request registration failed: ${method}: ${message(error)}`;
      const rejected = error instanceof CodexMcpError && error.code === "CODEX_PENDING_INTERACTION_UNAVAILABLE";
      return this.send({ jsonrpc: "2.0", id, error: rejected ? { code: -32000, message: error.message }
        : { code: -32603, message: "MCP failed to handle app-server request." } });
    });
    if (!interactionId) return;
    try {
      await this.interactions.wait_for_response(interactionId, { timeout_seconds });
      if (child === this.process) this.mark_resolved(params);
    } catch (error) {
      if (child !== this.process || !this.running) return;
      if (error instanceof CodexMcpError && error.code === "CODEX_PENDING_INTERACTION_UNAVAILABLE") {
        // Only a failed pre-write check on the timeout response needs an
        // error frame. Never answer a cleared request or retry a write.
        if (error.details.reason === "turn_unavailable") {
          await this.send({ jsonrpc: "2.0", id, error: { code: -32000, message: error.message } });
          await this.storage.persist_receipt(() => this.interactions.expire_pending(interactionId, process_generation, "turn_unavailable"));
        }
      } else this.last_error = message(error);
    }
  }

  private mark_resolved(params: Payload): void {
    // A thread-only request must not resume a later turn. A second pending
    // interaction can still be blocking this exact turn.
    const turn = params.turnId && this.storage.get_tracked_turn(params.turnId);
    if (turn && !this.storage.pending_for_turn(turn).length) this.tracker.mark_interaction_resolved(params);
  }

  private async call(method: string, params: Payload | null, seconds: Timeout, key = "result"): Promise<Payload> {
    return as_object(await this.request(method, params, seconds), key);
  }

  private permissions(options: Partial<StartOptions>, turn = false) {
    const sandbox = options.sandbox_policy && sandbox_value_from_policy(options.sandbox_policy);
    if (options.sandbox_policy && !sandbox) throw send_failed("Unsupported sandbox policy.");
    authorize_permissions(this.config, sandbox ?? null, options.approval_policy ?? null);
    return {
      ...(options.approval_policy && { approvalPolicy: options.approval_policy }),
      ...(sandbox && (turn ? { sandboxPolicy: options.sandbox_policy } : { sandbox })),
    };
  }

  thread_start(options: StartOptions & ModelOptions) {
    const { cwd, model, reasoning_effort, timeout_seconds = 60 } = options;
    return this.call("thread/start", {
      cwd, serviceName: "codex-control-plane-mcp", ...this.permissions(options),
      ...(model ? { model } : {}), ...(reasoning_effort != null ? { config: { model_reasoning_effort: reasoning_effort } } : {}),
    }, timeout_seconds);
  }

  thread_resume(thread_id: string, cwd: string, timeout_seconds: Timeout = 60, options: ModelOptions & Partial<StartOptions> = {}) {
    const { model, reasoning_effort } = options;
    return this.call("thread/resume", {
      threadId: thread_id, cwd, ...this.permissions(options), ...(model != null ? { model } : {}),
      ...(reasoning_effort != null ? { config: { model_reasoning_effort: reasoning_effort } } : {}),
    }, timeout_seconds);
  }

  thread_fork({ thread_id, cwd, approval_policy, sandbox, model, config, ephemeral = false, timeout_seconds = 60 }: ForkOptions) {
    const params: Payload = { threadId: thread_id, ephemeral };
    if (cwd) params.cwd = cwd;
    authorize_permissions(this.config, sandbox ?? null, approval_policy ?? null);
    validate_fork_config(config);
    if (approval_policy) params.approvalPolicy = approval_policy;
    if (sandbox) params.sandbox = sandbox;
    if (config != null) params.config = config;
    if (model) params.model = model;
    return this.call("thread/fork", params, timeout_seconds);
  }

  thread_name_set(thread_id: string, name: string) { return this.call("thread/name/set", { threadId: thread_id, name }, 30); }
  thread_archive(thread_id: string, timeout_seconds: Timeout = 30) {
    return this.call("thread/archive", { threadId: thread_id }, timeout_seconds);
  }
  thread_unarchive(thread_id: string, timeout_seconds: Timeout = 30) {
    return this.call("thread/unarchive", { threadId: thread_id }, timeout_seconds);
  }
  thread_compact_start(thread_id: string, timeout_seconds: Timeout = 30) {
    return this.call("thread/compact/start", { threadId: thread_id }, timeout_seconds);
  }
  thread_goal_get(thread_id: string, timeout_seconds: Timeout = 2) {
    return this.call("thread/goal/get", { threadId: thread_id }, timeout_seconds, "goal");
  }
  thread_goal_set(thread_id: string, { objective, status = "active", token_budget, timeout_seconds = 5 }: Timed & {
    objective: string | null; status?: string | null; token_budget?: number | null;
  }) {
    const params: Payload = { threadId: thread_id };
    if (objective != null) params.objective = objective;
    if (status != null) params.status = status;
    if (token_budget != null) params.tokenBudget = Math.trunc(token_budget);
    return this.call("thread/goal/set", params, timeout_seconds, "goal");
  }
  async thread_goal_clear(thread_id: string, timeout_seconds: Timeout = 5) {
    const result = await this.request("thread/goal/clear", { threadId: thread_id }, timeout_seconds);
    return isObject(result) ? result : { cleared: Boolean(result) };
  }

  async review_start({ thread_id, target, delivery, timeout_seconds = 60, before_write }: Timed & {
    thread_id: string; target: Payload; delivery?: string | null; before_write?: TurnOptions["before_write"];
  }) {
    if (!before_write) await this.start();
    return as_object(await this.rpc("review/start", { threadId: thread_id, target, ...(delivery ? { delivery } : {}) },
      timeout_seconds, before_write));
  }

  async turn_start(options: TurnOptions): Promise<Payload> {
    const { thread_id, input_items, cwd, model, effort, summary, collaboration_mode, output_schema, timeout_seconds = 60 } = options;
    const params: Payload = { threadId: thread_id, input: input_items, cwd, effort, summary, ...this.permissions(options, true) };
    if (model) params.model = model;
    if (collaboration_mode != null) params.collaborationMode = collaboration_mode;
    if (output_schema != null) params.outputSchema = output_schema;
    if (!options.before_write) await this.start();
    return this.start_request(params, timeout_seconds, options);
  }

  // Even for a raw request the matched start receipt, not an adjacent
  // question, is what binds the turn to this process and thread.
  private async start_request(params: Payload, timeout_seconds: Timeout, options?: TurnOptions): Promise<Payload> {
    const { threadId: thread_id, cwd, model } = params;
    const result = as_object(await this.rpc("turn/start", params, timeout_seconds, options?.before_write));
    if (result.threadId && result.threadId !== thread_id) throw send_failed("turn/start returned another thread.");
    const turn_id = result.turnId || result.turn?.id;
    if (turn_id) {
      const generation = Number(result._processGeneration || this.process_generation);
      // A replacement worker must see either an unresolved send or the
      // receipt and its operation binding together, never a detached turn.
      const started_at = now_iso();
      await this.storage.persist_receipt(() => {
        if (generation !== this.process_generation) throw send_failed("The turn receipt belongs to a previous app-server.");
        this.register_start({
          turn_id: String(turn_id), thread_id, chat_id: options?.chat_id, project_id: options?.project_id,
          project_path: options?.project_path || cwd,
          started_at, model, permission_mode: params.approvalPolicy,
          user_message: options?.input_items.find(item => typeof item?.text === "string" && item.text)?.text ?? null,
          request_id: result._requestId != null ? String(result._requestId) : null,
          process_generation: generation,
        }, result.turn);
        options?.on_registered?.(String(turn_id), generation);
      });
    }
    return result;
  }

  register_start(options: RegisterTurn, turn?: Payload): void {
    // A response and its first approval can arrive in the same read.
    const current = this.storage.get_tracked_turn(options.turn_id);
    if (turn && ((turn.id != null && turn.id !== options.turn_id)
      || (turn.turnId != null && turn.turnId !== options.turn_id)
      || (turn.threadId != null && turn.threadId !== options.thread_id)))
      throw send_failed("turn/start returned conflicting turn identifiers.");
    if (current?.request_id && current.request_id !== options.request_id)
      throw send_failed("turn/start returned a turn bound to another request.");
    if (current?.process_generation != null && current.process_generation !== options.process_generation)
      throw send_failed("turn/start returned a turn owned by another app-server generation.");
    const status = current && ["waiting_for_user_input", "waiting_for_approval", "first_message_received"].includes(current.status)
      ? current.status : "running";
    const registered = this.tracker.register_turn({ ...options, status });
    // A short turn can already be settled in the receipt. An in-progress
    // receipt, however, cannot supersede a notification in the same read.
    if (turn && TURN_COMPLETION_OBSERVED_STATUSES.has(turn.status?.type ?? turn.status)) {
      this.tracker.record_thread_snapshot({ id: options.thread_id, turns: [{ ...turn, id: options.turn_id }] },
        { method: "turn/start" });
    } else {
      // The first question can precede both turn/started and this receipt.
      const [question] = this.storage.pending_for_turn(registered);
      if (question) this.tracker.mark_pending_interaction(question.method, { turnId: options.turn_id, threadId: options.thread_id });
    }
  }

  async turn_interrupt({ thread_id, turn_id, timeout_seconds = 30, delivery }: Timed & { thread_id: string; turn_id: string; delivery?: CommandDelivery }) {
    const deadline = timeout_seconds == null ? Infinity : performance.now() + timeout_seconds * 1000;
    delivery?.check();
    // Never auto-start an app-server to interrupt an older process's turn.
    const generation = this.process_generation;
    let pending;
    while ((pending = this.blocking_receipt(turn_id, thread_id))) await wait_for_receipt(pending, deadline, delivery?.signal);
    delivery?.signal?.throwIfAborted();
    const turn = this.storage.get_tracked_turn(turn_id);
    if (!this.running || generation !== this.process_generation || this.uncertain_turns.has(turn_id)
      || !turn || turn.thread_id !== thread_id || turn.process_generation !== generation
      || !TURN_ACTIVE_STATUSES.has(turn.status)) throw send_failed("The target turn is not live on this app-server.");
    const prior = json_loads_dict(turn.interrupt_json);
    if (prior.requestedAt && !prior.rejectedAt) return { alreadyRequested: true };
    // Keep late reply routing only for live turns or in-flight RPCs.
    for (const [id, target] of this.interrupts) {
      if (!this.pending.has(id) && !TURN_ACTIVE_STATUSES.has(this.storage.get_tracked_turn(target.turn_id)?.status)) this.interrupts.delete(id);
    }
    let requestId: number | undefined;
    let receipt: Promise<void> | undefined;
    // A matched reply also proves handoff, even if the local stream
    // callback has not run yet. Preserve wire order without duplicate marks.
    let sent = false;
    const on_sent = () => {
      if (!sent) delivery?.mark("sent");
      sent = true;
    };
    const record = (id: number, field: string) => {
      const at = now_iso();
      return this.save_received("interrupt receipt", () => this.storage.run(`UPDATE tracked_turns
        SET interrupt_json = json_set(interrupt_json, ?, ?)
        WHERE turn_id = ? AND thread_id = ? AND process_generation = ? AND interrupt_json ->> 'requestId' = ?`,
      ["$." + field, at, turn_id, thread_id, generation, id]), { turnId: turn_id });
    };
    const reserve = (id: number) => {
      // Commit the exact target and the command reservation together, before
      // the single write. A refusal here must not leave a phantom interrupt.
      this.storage.transaction(() => {
        const saved = this.storage.run(`UPDATE tracked_turns SET interrupt_json = ?
          WHERE turn_id = ? AND thread_id = ? AND process_generation = ?
            AND status = ? AND completed_at IS NULL AND interrupt_json IS ?`,
        [JSON.stringify({ requestedAt: now_iso(), requestId: id }), turn_id, thread_id, generation, turn.status, turn.interrupt_json]);
        if (!saved.changes) throw send_failed("The interrupt target changed before dispatch.");
        if (performance.now() >= deadline) throw timeout("Interrupt deadline elapsed before dispatch.");
        delivery?.before_send();
      });
      requestId = id;
      this.interrupts.set(id, { turn_id, reply: rejected => {
        on_sent();
        delivery?.mark(rejected ? "rejected" : "acknowledged");
        receipt = record(id, rejected ? "rejectedAt" : "acknowledgedAt");
      } });
    };
    try {
      const remaining = timeout_seconds == null ? null : (deadline - performance.now()) / 1000;
      return as_object(await this.rpc("turn/interrupt", { threadId: thread_id, turnId: turn_id }, remaining, reserve, on_sent));
    } finally {
      if (requestId != null) await (receipt ?? record(requestId, "unconfirmedAt"));
    }
  }

  async turn_steer({ thread_id, expected_turn_id, input_items, client_user_message_id, timeout_seconds = 60, on_sent }: Timed & {
    thread_id: string; expected_turn_id: string; input_items: Payload[]; client_user_message_id?: string | null;
    on_sent?: () => void;
  }) {
    // A durable sender has already pinned this exact live process.
    if (!on_sent) await this.start();
    return as_object(await this.rpc("turn/steer", {
      threadId: thread_id, expectedTurnId: expected_turn_id, input: input_items,
      ...(client_user_message_id ? { clientUserMessageId: client_user_message_id } : {}),
    }, timeout_seconds, undefined, on_sent));
  }

  model_list({ limit = 100, include_hidden = false, cursor, timeout_seconds = 2 }: Paging & { include_hidden?: boolean | null } = {}) {
    return this.call("model/list", { limit, includeHidden: include_hidden, ...(cursor ? { cursor } : {}) }, timeout_seconds, "data");
  }

  permission_profile_list({ cwd, limit = 100, cursor, timeout_seconds = 2 }: Paging & { cwd?: string | null } = {}) {
    return this.call("permissionProfile/list", { limit, ...(cwd ? { cwd } : {}), ...(cursor ? { cursor } : {}) }, timeout_seconds, "data");
  }

  windows_sandbox_readiness({ timeout_seconds = 2 }: Timed = {}) {
    return this.call("windowsSandbox/readiness", null, timeout_seconds, "status");
  }

  hooks_list({ cwds, timeout_seconds = 2 }: Timed & { cwds: string[] }) {
    return this.call("hooks/list", { cwds }, timeout_seconds, "data");
  }

  skills_list({ cwds, force_reload = false, timeout_seconds = 2 }: Timed & { cwds: string[]; force_reload?: boolean }) {
    return this.call("skills/list", { cwds, forceReload: force_reload }, timeout_seconds, "data");
  }

  model_provider_capabilities_read({ timeout_seconds = 2 }: Timed = {}) {
    return this.call("modelProvider/capabilities/read", {}, timeout_seconds);
  }

  account_read({ refresh_token = false, timeout_seconds = 2 }: Timed & { refresh_token?: boolean } = {}) {
    return this.call("account/read", { refreshToken: refresh_token }, timeout_seconds, "account");
  }

  account_usage_read({ timeout_seconds = 2 }: Timed = {}) {
    return this.call("account/usage/read", {}, timeout_seconds, "summary");
  }

  account_rate_limits_read({ timeout_seconds = 2 }: Timed = {}) {
    return this.call("account/rateLimits/read", {}, timeout_seconds, "rateLimits");
  }
}
