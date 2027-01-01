#!/usr/bin/env node
import { BUILD, print_version } from "./build.js";
import { accessSync, constants, statSync } from "node:fs";
import { hostname } from "node:os";
import { join, parse, sep } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { parseArgs } from "node:util";
import { worker_active_turns_snapshot } from "./active_work.js";
import { command_delivery, command_target_changed } from "./command_delivery.js";
import { bounded_int, future_iso, json_loads_dict, now_iso, optional_string, stored_resource_keys, type Payload } from "./common.js";
import { clean_windows_path, is_absolute_path, path_key, ServerConfig } from "./config.js";
import { redact_payload, redact_text } from "./diagnostics.js";
import { CodexMcpError } from "./errors.js";
import { operation_consumes_turn_slot, operation_is_write_turn, operation_thread_id, project_key } from "./lock_planner.js";
import { configure_logging, get_logger, worker_event } from "./logging_utils.js";
import { operation_request_from_row } from "./operation_payloads.js";
import { ACTIVE_QUEUE_STATUSES, OPERATION_TERMINAL_STATUSES, TURN_ACTIVE_STATUSES } from "./statuses.js";
import { is_sqlite_busy, sqlite_busy_details } from "./storage_database.js";
import { apply_operation_policy, OPERATION_LEASE_TTL_SECONDS, RESOURCE_LOCK_TTL_SECONDS } from "./tool_inputs.js";
import { WORKER_COMMAND_TOOLS } from "./tool_schemas.js";
import { ToolService } from "./tools.js";
import {
  command_lane, command_target, delivery_hooks, finish_command, owns_target, reconcile_command,
  timeout_result, worker_command, type WorkerCommand,
} from "./worker_commands.js";
import { active_turn_operations, command_signal } from "./worker_service.js";

const log = get_logger("worker");
const message = (error: unknown) => redact_text(error instanceof Error ? error.message : String(error));

function executable(path: string): boolean {
  if (process.platform === "win32" && (!/\.(exe|com|cmd|bat)$/i.test(path)
    || (/\.(cmd|bat)$/i.test(path) && /["%\r\n]/.test(path)))) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

function log_claim(operation_id: string, client_request_id: unknown): void {
  // Only the Delegation run suffix is public. The repo label may contain colons.
  const id = typeof client_request_id === "string"
    ? /^gpt-repo:[^\0\r\n]{1,200}:(\d{4}-\d{2}-\d{2}T\d{6}Z-[a-z0-9][a-z0-9-]{0,79})$/.exec(client_request_id)?.[1] : undefined;
  const run_id = id && redact_text(id) === id ? id : undefined;
  worker_event("claimed", { operation_id, run_id });
}

interface Decision {
  allowed: boolean;
  reason: string | null;
  slotClaim: Payload;
  locks: Payload[];
}

function deny(reason: string): Decision {
  return { allowed: false, reason, locks: [], slotClaim: { claimed: false, reason } };
}

export { worker_command_timeout_seconds } from "./worker_commands.js";

const COMMAND_CONCURRENCY = 4;
const COMMAND_SCAN_PAGE = 64;

export class CentralWorker {
  readonly worker_id: string;
  readonly hostname = hostname();
  readonly started_at = now_iso();
  readonly observe: boolean;
  readonly interval_seconds: number;
  private readonly shutdown = new AbortController();
  private readonly commands = new Map<string, Promise<void>>();
  private scan_after = 0;
  private scan_end = 0;

  constructor(readonly service: ToolService, { observe = false, interval_seconds = 1 } = {}) {
    this.worker_id = service.worker_owner;
    this.observe = observe;
    this.interval_seconds = interval_seconds;
  }

  stop(): void {
    this.shutdown.abort();
  }

  private check_checkout(): void {
    const checkout = this.service.config.local_worktree;
    if (checkout && !checkout.is_current()) throw new Error("Local Git worktree changed; stopping the delegation worker.");
  }

  private async wait(seconds: number): Promise<void> {
    const { signal } = this.shutdown;
    try { await sleep(seconds * 1000, undefined, { signal }); }
    catch (error) { if (!signal.aborted) throw error; }
  }

  private runners() {
    const { config, pi_runner } = this.service;
    // Report what this worker can launch without starting either runtime.
    // null distinguishes a disabled Pi backend from a broken launcher.
    return { build: BUILD, codex_app_server: executable(config.codex_binary_path), pi_rpc: pi_runner && executable(pi_runner.executable) };
  }

  heartbeat({ status, role, last_error }: { status: string; role: string; last_error: string | null }): void {
    const { storage, operation_tasks, app_server, config_fingerprint } = this.service;
    storage.upsert_worker({
      worker_id: this.worker_id, role, status, pid: process.pid, hostname: this.hostname, config_fingerprint, runners: this.runners(),
      started_at: this.started_at, last_heartbeat_at: now_iso(), active_operation_count: operation_tasks.size,
      active_turn_count: worker_active_turns_snapshot(storage).activeTurnCount,
      app_server_generation: app_server?.process_generation ?? null, last_error,
    });
  }

  private degraded(role: string, error: unknown): void {
    // Storage already logged the wait. A second write here would spend
    // another full lock budget on the same tick and delay the heartbeat.
    if (is_sqlite_busy(error)) return;
    const last_error = message(error);
    worker_event("degraded", { role }, error);
    try { this.heartbeat({ status: "degraded", role, last_error }); }
    catch { /* A busy DB may have caused the original failure. Retry at the next heartbeat. */ }
  }

  private async command_loop(role: string): Promise<void> {
    while (!this.shutdown.signal.aborted) {
      try { this.tick_worker_commands(); }
      catch (error) { this.degraded(role, error); }
      await this.wait(Math.max(0.25, Math.min(1, this.interval_seconds)));
    }
  }

  async run_forever(): Promise<void> {
    const role = this.observe ? "observe" : "worker";
    this.service.config.execution_mode = role;
    const running = { role, status: "running", last_error: null };
    let commands: Promise<void> | undefined;
    let heartbeat: NodeJS.Timeout | undefined;
    const pulse = () => {
      try { this.heartbeat(running); }
      catch (error) {
        if (is_sqlite_busy(error)) return false;
        if (!heartbeat) throw error;
        worker_event("heartbeat_failed", { role }, error);
      }
      return true;
    };
    try {
      // Register before dispatching any work. Retry on a later tick, never
      // synchronously, and refresh promptly once another writer releases.
      while (!pulse()) {
        await this.wait(1);
        if (this.shutdown.signal.aborted) return;
      }
      log.info("central worker started worker_id=%s role=%s", this.worker_id, role);
      worker_event("started");
      const tick = () => { heartbeat = setTimeout(tick, pulse() ? 5000 : 1000); };
      heartbeat = setTimeout(tick, 5000);
      // Control commands must progress even if no turn slot is free.
      if (!this.observe) commands = this.command_loop(role);
      while (!this.shutdown.signal.aborted) {
        this.check_checkout();
        if (!this.observe) {
          try {
            this.schedule_startable_operations();
            this.cleanup_terminal_scheduling();
            this.cleanup_terminal_locks();
          } catch (error) { this.degraded(role, error); }
        }
        await this.wait(this.interval_seconds);
      }
    } finally {
      clearTimeout(heartbeat);
      this.stop();
      try {
        await commands;
        await this.drain_worker_commands();
        if (heartbeat) this.heartbeat({ role, status: "stopped", last_error: null });
      } finally {
        await this.service.close();
        log.info("central worker stopped worker_id=%s", this.worker_id);
        worker_event("stopped");
      }
    }
  }

  // Daemon and foreground ticks never join a slow command. Bound each scan
  // and rotate through the current queue, including pages of foreign claims.
  tick_worker_commands(limit = COMMAND_CONCURRENCY): Promise<void>[] {
    const { storage } = this.service;
    const started: Promise<void>[] = [];
    if (this.observe || !this.service.can_execute_operations() || this.shutdown.signal.aborted
        || this.commands.size >= COMMAND_CONCURRENCY) return started;
    this.check_checkout();
    if (!this.scan_end) this.scan_end = storage.get("SELECT MAX(rowid) AS id FROM codex_worker_commands")?.id ?? 0;
    const page = storage.all(`SELECT rowid AS sequence, * FROM codex_worker_commands
      WHERE rowid > ? AND rowid <= ? AND (status = 'queued' OR
        (status = 'running' AND command_type IN ('codex_interrupt_turn','codex_answer_pending_interaction')))
      ORDER BY rowid LIMIT ?`, [this.scan_after, this.scan_end, COMMAND_SCAN_PAGE]);
    for (const row of page) {
      if (this.shutdown.signal.aborted || this.commands.size >= COMMAND_CONCURRENCY || started.length >= limit) return started;
      this.scan_after = row.sequence;
      const command = worker_command(row);
      if (reconcile_command(this.service, command).status !== "queued") continue;
      const target = command_target(storage, command);
      const lane = command_lane(command, target);
      if (this.commands.has(lane) || (command.directed && !owns_target(this.service, target))) continue;
      const claimed = storage.transaction(() => {
        if (command.directed) {
          // Re-resolve any receipt or lease acquired since the initial scan.
          const current = command_target(storage, command);
          if (!owns_target(this.service, current) || lane !== command_lane(command, current)
              || command_target_changed(storage, command.request)) return false;
          if (storage.has_prior_control(row.sequence, current.operation?.operation_id,
            current.turn?.turn_id ?? current.interaction?.turn_id, current.interaction?.interaction_id)) return false;
        }
        const now = now_iso();
        return storage.run(`UPDATE codex_worker_commands SET status = 'running', worker_id = ?, updated_at = ?,
          delivery_json = json_object('claimedAt', ?) WHERE command_id = ? AND status = 'queued'`,
        [this.worker_id, now, now, row.command_id]).changes;
      });
      if (!claimed) continue;
      const task = this.execute_command(command).catch(error => this.degraded("worker", error))
        .finally(() => this.commands.delete(lane));
      this.commands.set(lane, task);
      started.push(task);
    }
    if (page.length < COMMAND_SCAN_PAGE || this.scan_after === this.scan_end) this.scan_after = this.scan_end = 0;
    return started;
  }

  async drain_worker_commands(): Promise<void> {
    await Promise.all(this.commands.values());
  }

  // One-shot callers expect up to ten commands to have finished on return.
  async process_worker_commands(): Promise<void> {
    let remaining = 10;
    const batch = new Set<Promise<void>>();
    do {
      for (const task of this.tick_worker_commands(remaining)) {
        remaining--;
        batch.add(task);
        void task.then(() => batch.delete(task));
      }
      if (!batch.size) break;
      await Promise.race(batch);
    } while (remaining > 0);
    await Promise.all(batch);
  }

  private async execute_command(command: WorkerCommand): Promise<void> {
    const { storage } = this.service;
    const { row: { command_id, command_type }, args, directed, answer, deadline } = command;
    const controller = new AbortController();
    const signal = AbortSignal.any([this.shutdown.signal, controller.signal]);
    const abort = Promise.withResolvers<never>();
    const cancel = () => abort.reject(signal.reason);
    const timer = setTimeout(() => controller.abort(new DOMException("Worker command timed out.", "TimeoutError")),
      Math.max(0, deadline - Date.now()));
    signal.addEventListener("abort", cancel, { once: true });
    let result: Payload;
    try {
      if (!WORKER_COMMAND_TOOLS.has(command_type)) throw new Error("Unsupported worker command: " + command_type);
      const remaining = deadline - Date.now();
      if (remaining <= 0) throw new DOMException("Worker command timed out.", "TimeoutError");
      // Also bound the runtime's own pending request; the worker timer above
      // remains exact if less than one whole RPC timeout second remains.
      const timeout = directed && !answer ? {
        timeout_seconds: Math.min(bounded_int(args.timeout_seconds ?? 30, 1, 120), Math.ceil(remaining / 1000)),
      } : {};
      const call = this.service.call(command_type, {
        ...args, ...timeout, [command_signal]: signal,
        [command_delivery]: directed ? delivery_hooks(this.service, command, signal) : undefined,
      });
      result = await Promise.race([call, abort.promise]);
      this.store_command_status_snapshot(command_type, result);
    } catch (error) {
      result = { ok: false, error: message(error) };
      if (!signal.aborted && Date.now() < deadline) worker_event("command_failed", { command_id }, error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
    }
    const failed = result.ok === false || result.error;
    // An interrupt can exhaust its remaining RPC time just before the
    // worker's wall-clock timer fires. That is still a command timeout.
    const expired = controller.signal.aborted || (failed && Date.now() >= deadline)
      || (command_type === "codex_interrupt_turn" && result.error?.code === "CODEX_TIMEOUT");
    // Turn history can involve filesystem reads. Never retain a SQLite write
    // lock across them, and never accept a different attempt's evidence.
    const settled = failed && directed && !answer && !command_target_changed(storage, command.request)
      ? this.service.lifecycle.settled_interrupt(args) : null;
    await storage.persist_receipt(() => {
      const row = storage.get_worker_command(command_id);
      if (row?.worker_id !== this.worker_id || row.status !== "running") return;
      const delivery = json_loads_dict(row.delivery_json);
      const duplicate = result.alreadyRequested || result.appServerResult?.alreadyRequested;
      const unconfirmed = delivery.dispatchingAt && !delivery.rejectedAt;
      if (delivery.rejectedAt) finish_command(storage, row, "failed", settled ?? result,
        "Runtime rejected the worker command.", "rpc_rejected");
      else if (settled) finish_command(storage, row, "completed", settled, null);
      else if (expired) finish_command(storage, row, "timed_out", timeout_result(row),
        "Worker command timed out before completion.", "deadline_elapsed");
      else if (duplicate && !result.terminalConfirmed && !result.requestAccepted) {
        finish_command(storage, row, "unknown", result, "An earlier interrupt is still unconfirmed.", "already_requested");
      } else if (!failed && directed && !answer && unconfirmed && !delivery.acknowledgedAt && !result.terminalConfirmed) {
        finish_command(storage, row, "unknown", result, "Interrupt delivery is unconfirmed.", "dispatch_unconfirmed");
      } else if (!failed) finish_command(storage, row, "completed", result, null, duplicate ? "already_requested" : null);
      else if (this.shutdown.signal.aborted) {
        const status = unconfirmed ? "unknown" : "cancelled";
        finish_command(storage, row, status, { ok: false, status }, "Worker stopped before command completion.", "worker_stopped");
      } else {
        const error = result.error?.message || (typeof result.error === "string" && result.error) || "Worker command failed.";
        finish_command(storage, row, unconfirmed ? "unknown" : "failed", result, error,
          unconfirmed ? "dispatch_unconfirmed" : "command_failed");
      }
    });
  }

  private store_command_status_snapshot(command_type: string, result: Payload): void {
    if (command_type !== "codex_get_runtime_capabilities") return;
    try {
      this.service.storage.upsert_status_snapshot({
        snapshot_key: "runtime_capabilities:latest", snapshot_type: "runtime_capabilities",
        payload: redact_payload(result), created_at: now_iso(), expires_at: future_iso(15 * 60),
      });
    } catch (error) { log.warning("could not save runtime snapshot: %s", message(error)); }
  }

  schedule_startable_operations(): void {
    if (this.observe || !this.service.can_execute_operations() || this.shutdown.signal.aborted) return;
    const { storage, operations, config, pi_runner, app_server, operation_tasks } = this.service;
    this.check_checkout();
    const now = now_iso();
    if (pi_runner) operations.recover_pi_operations(now);
    // The live monitor is absent after exit and before the first launch.
    if (!app_server?.running) {
      app_server?.flush_exit();
      this.service.interactions?.flush_responses();
    }
    const pressure = (app_server?.status_snapshot().pendingRequests || 0) >= config.max_app_server_pending_requests;
    const options = {
      now, worker_config_fingerprint: this.service.config_fingerprint,
      allow_cross_config_recovery: this.service.allow_cross_config_recovery,
    };
    const runners = this.runners();
    const candidates = storage.list_startable_operations({
      ...options, limit: 50, pi_enabled: !!runners.pi_rpc, codex_enabled: runners.codex_app_server,
      steer_generation: app_server?.process_generation ?? null,
    });
    for (const candidate of candidates) {
      const operation_id = candidate.operation_id;
      if (!operation_id || operation_tasks.has(operation_id)) continue;
      // Serialize the slot check, exclusive locks and lease. The executor
      // renews this same owner-scoped lease after we release the SQLite lock.
      const claimed = storage.transaction(() => {
        const operation = storage.get_operation(operation_id);
        if (!operation || operation.status !== candidate.status || operation.updated_at !== candidate.updated_at
          || (operation.lease_owner && operation.lease_expires_at > now)) return null;
        operations.ensure_operation_scheduling(operation, { queued_reason: "waiting_for_worker" });
        const decision = pressure && operation_request_from_row(operation).runner !== "pi_rpc"
          ? deny("app_server_backpressure") : this.can_start_operation(operation);
        if (!decision.allowed) {
          storage.update_operation_scheduling(operation_id, {
            queue_status: "queued", queued_reason: decision.reason, updated_at: now_iso(),
          });
          return null;
        }
        const leased = storage.acquire_operation_lease(operation_id, {
          ...options, lease_owner: this.worker_id, lease_expires_at: future_iso(OPERATION_LEASE_TTL_SECONDS),
        });
        if (!leased) return null;
        storage.replace_resource_locks_for_operation({ operation_id, locks: decision.locks });
        storage.update_operation_scheduling(operation_id, {
          queue_status: "scheduled", queued_reason: null, updated_at: now_iso(), worker_id: this.worker_id,
          slot_claim: decision.slotClaim, scheduled_at: now_iso(),
        });
        return leased;
      });
      if (!claimed) continue;
      log_claim(operation_id, claimed.client_request_id);
      // The executor starts on a microtask. close() may abort it before its
      // own lease cleanup is installed; don't strand the slot for a full TTL.
      try { operations.schedule_operation_if_needed(claimed); }
      finally {
        const task = operation_tasks.get(operation_id);
        if (task) {
          task.controller.signal.addEventListener("abort", () => this.release_unstarted(claimed), { once: true });
          // Renewal can fail before the executor owns cleanup. The guard
          // below excludes any Pi attempt that could have sent a prompt.
          if (operation_request_from_row(claimed).runner === "pi_rpc") {
            void task.promise.catch(() => this.release_unstarted(claimed));
          }
        } else this.release_unstarted(claimed);
      }
    }
  }

  private release_unstarted(claimed: Payload): void {
    const { storage } = this.service;
    const { operation_id } = claimed;
    try {
      storage.transaction(() => {
        const current = storage.get_operation(operation_id);
        if (current?.lease_owner !== this.worker_id || current.status !== claimed.status
          || current.attempt_count !== claimed.attempt_count) return;
        const updated_at = now_iso();
        storage.release_operation_lease(operation_id, { lease_owner: this.worker_id, updated_at });
        storage.release_resource_locks_for_operation(operation_id);
        storage.update_operation_scheduling(operation_id, {
          queue_status: "queued", queued_reason: "waiting_for_worker", updated_at,
        });
      });
    } catch (error) { log.warning("could not release unstarted operation: %s", message(error)); }
  }

  active_operations(): Payload[] {
    return active_turn_operations(this.service.storage);
  }

  can_start_operation(operation: Payload): Decision {
    const { storage, config } = this.service;
    const request = operation_request_from_row(operation);
    const scheduling = storage.get_operation_scheduling(operation.operation_id) ?? {};
    const agentId = optional_string(scheduling.agent_id) || "unknown";
    const projectKey = project_key(operation);
    const threadId = operation_thread_id(operation, request);
    const identity = { workerId: this.worker_id, projectKey, agentId, threadId };
    if (!operation_consumes_turn_slot(operation, request)) return {
      allowed: true, reason: null, locks: [],
      slotClaim: {
        claimed: false, controlOperation: true, operationType: operation.operation_type || "",
        ...identity, lockKeys: [], claimedAt: now_iso(),
      },
    };

    // Retrying a scheduled record with an expired lease must not count itself.
    const active = this.active_operations().filter(row => row.operation_id !== operation.operation_id);
    if (active.length >= config.max_active_turns_global) return deny("global_slot_limit");
    const inProject = active.filter(row => project_key(row) === projectKey);
    if (inProject.length >= config.max_active_turns_per_project) return deny("project_slot_limit");
    if (active.filter(row => (row.agent_id || "unknown") === agentId).length >= config.max_active_turns_per_agent) {
      return deny("agent_slot_limit");
    }
    if (threadId && active.filter(row => operation_thread_id(row, json_loads_dict(row.request_json)) === threadId).length
        >= config.max_active_turns_per_thread) return deny("thread_slot_limit");

    // Admission plans locks only. A changed local policy must reject at dispatch, not stall the scheduler.
    apply_operation_policy(request, config, true);
    const locks = this.locks_for_operation(operation, request, scheduling);
    const existing = storage.list_resource_locks({ limit: -1 }).filter(row => row.operation_id !== operation.operation_id);
    const writing = locks.some(lock => lock.lock_key.endsWith(":write"));
    let activeWriters = 0;
    if (writing) {
      // Keep the original locks and re-plan from active receipts. A prior
      // worker may have resolved relative keys against its own cwd, or lost
      // its locks to expiry. Either way the operation still owns its scope.
      const owners = new Set(existing.filter(row => row.lock_key.endsWith(":write")).map(row => row.operation_id));
      for (const row of inProject) {
        const prior = operation_request_from_row(row);
        const mayWrite = owners.has(row.operation_id) || prior.sandbox == null || prior._runtime_policy?.source === "codex"
          || (row.worker_config_fingerprint != null
          && row.worker_config_fingerprint !== row.submitter_config_fingerprint);
        const planned = this.locks_for_operation(row, prior, row, mayWrite)
          .filter(lock => lock.lock_key.endsWith(":write"));
        if (!planned.length) continue;
        existing.push(...planned);
        activeWriters++; // One slot per operation, not per resource key.
      }
    }
    const keys = new Set(locks.map(lock => lock.lock_key));
    if (existing.some(row => keys.has(row.lock_key))) return deny("resource_lock_conflict");
    // A project-wide lock (including Pi) overlaps every write in that
    // project, in either acquisition order. IDs and paths can contain ":".
    const broad = new Set([`project:${projectKey}:write`, `pi-project:${projectKey}:write`]);
    if (writing && existing.some(row => broad.has(row.lock_key))) {
      return deny("resource_lock_conflict");
    }
    if (locks.some(lock => broad.has(lock.lock_key))) {
      for (const row of existing) {
        if (!row.lock_key.startsWith("resource:")) continue;
        const owner = row.project_id || project_key(storage.get_operation(row.operation_id) ?? {});
        if (owner === projectKey) return deny("resource_lock_conflict");
      }
    }
    if (writing && activeWriters >= config.max_active_write_turns_per_project) return deny("write_project_slot_limit");
    return {
      allowed: true, reason: null, locks,
      slotClaim: { claimed: true, ...identity, lockKeys: [...keys], claimedAt: now_iso() },
    };
  }

  locks_for_operation(
    operation: Payload, request: Payload, scheduling: Payload, inherit_permissions = this.service.config.inherit_permissions,
  ): Payload[] {
    const project = project_key(operation);
    const thread_id = operation_thread_id(operation, request);
    const keys = new Set<string>();
    if (thread_id) keys.add(`thread:${thread_id}:active-turn`);
    if (operation_is_write_turn(operation, request, { inherit_permissions })) {
      const pi = request.runner === "pi_rpc";
      // Submission collapses whitespace in stored resource keys. If that
      // changes the cwd, absolute hints can no longer identify its files.
      const cwd = operation.cwd;
      const ambiguousCwd = cwd && cwd !== cwd.replace(/\s+/gu, " ");
      const resources = pi || ambiguousCwd ? [] : stored_resource_keys(scheduling.resource_keys_json).map(value => {
        const key = clean_windows_path(value);
        // Drive-relative or drive-less rooted keys depend on ambient Windows
        // state. Resolve ordinary relative names against the actual task cwd.
        if (!key) return "";
        if (parse(key).root) return is_absolute_path(key) ? path_key(key) : "";
        return cwd && is_absolute_path(cwd) ? path_key(cwd + sep + key) : "";
      });
      if (resources.length && resources.every(Boolean)) {
        for (const key of resources) keys.add(`resource:${project}:${key}:write`);
      } else {
        keys.add(`${pi ? "pi-project" : "project"}:${project}:write`);
      }
    }
    const created_at = now_iso();
    const expires_at = future_iso(RESOURCE_LOCK_TTL_SECONDS);
    return [...keys].map(lock_key => ({
      lock_key, operation_id: operation.operation_id, thread_id, project_id: optional_string(operation.project_id),
      worker_id: this.worker_id, lock_mode: "exclusive", created_at, expires_at,
    }));
  }

  cleanup_terminal_locks(): void {
    const { storage } = this.service;
    storage.cleanup_resource_locks({ now: now_iso() });
    const ids = new Set(storage.list_resource_locks({ limit: 500 }).map(row => row.operation_id));
    for (const id of ids) {
      const operation = storage.get_operation(id);
      const request = operation && operation_request_from_row(operation);
      const turn = operation?.turn_id && storage.get_tracked_turn(operation.turn_id);
      const unresolved = operation?.app_server_generation != null && (turn?.thread_id !== operation.thread_id ||
        turn?.process_generation !== operation.app_server_generation || !turn?.completed_at);
      if (!operation || !request || !operation_consumes_turn_slot(operation, request)
        || OPERATION_TERMINAL_STATUSES.has(operation.status)
        || (operation.phase !== "recovery_pending" && operation.turn_id && request.runner !== "pi_rpc"
          && !unresolved && !TURN_ACTIVE_STATUSES.has(turn?.status))) {
        storage.release_resource_locks_for_operation(id);
      }
    }
  }

  cleanup_terminal_scheduling(): void {
    const { storage, operations, config_fingerprint } = this.service;
    const terminal = [...OPERATION_TERMINAL_STATUSES];
    const unsettled_queue = ["queued", ...ACTIVE_QUEUE_STATUSES];
    // The owner can disappear after journaling the final event but before
    // the next Runner poll. Project only exact persisted receipts through
    // the same result/history and permission checks as a normal status read.
    const receipts = storage.all(`
      SELECT op.operation_id FROM codex_operations op
      JOIN tracked_turns t ON t.turn_id = op.turn_id AND t.thread_id = op.thread_id
        AND t.process_generation = op.app_server_generation
      WHERE op.status IN (${[...TURN_ACTIVE_STATUSES].map(() => "?")}) AND op.submitter_config_fingerprint = ?
        AND (op.operation_type != 'steer_turn' OR op.result_json IS NOT NULL)
        AND t.completed_at IS NOT NULL AND t.status IN (${terminal.map(() => "?")})
      LIMIT 100`, [...TURN_ACTIVE_STATUSES, config_fingerprint, ...terminal]);
    for (const { operation_id } of receipts) {
      try { operations.codex_get_operation_status({ operation_id, progress_events: 0, last_messages: 1 }); }
      catch (error) {
        // A recorded project may no longer be in this worker's grant.
        if (!(error instanceof CodexMcpError)) throw error;
      }
    }
    const rows = storage.all(`
      SELECT sched.operation_id, ops.status FROM codex_operation_scheduling AS sched
      JOIN codex_operations AS ops ON ops.operation_id = sched.operation_id
      WHERE ops.status IN (${terminal.map(() => "?")}) AND sched.queue_status IN (${unsettled_queue.map(() => "?")})
      LIMIT 100`, [...terminal, ...unsettled_queue]);
    const updated_at = now_iso();
    if (rows.length) storage.transaction(() => {
      for (const { operation_id, status } of rows) {
        // The latest poll may have corrected a premature terminal status.
        if (storage.get_operation(operation_id)?.status === status) storage.release_terminal_claim(operation_id, status, updated_at);
      }
    });
  }
}

const usage = `Usage: codex-control-plane-mcp-worker [--observe] [--interval-seconds SECONDS]

Run the Codex Control Plane MCP central worker.
  --observe                   Heartbeat only. Do not acquire leases or start app-server work.
  --interval-seconds SECONDS  Scheduling interval (default: 1, minimum: 0.25).
  -h, --help                  Show this help.`;

async function async_main(argv = process.argv.slice(2)): Promise<number> {
  let worker: CentralWorker;
  const root = join(import.meta.dirname, "..");
  configure_logging(root, { worker: true });
  try {
    const { values } = parseArgs({ args: argv, options: {
      observe: { type: "boolean" }, "interval-seconds": { type: "string", default: "1" },
      help: { type: "boolean", short: "h" },
    } });
    if (values.help) { console.log(usage); return 0; }
    const interval = Number(values["interval-seconds"]);
    if (!Number.isFinite(interval)) throw new Error("Expected a number for --interval-seconds.");
    const config = ServerConfig.load(root);
    config.execution_mode = values.observe ? "observe" : "worker";
    worker = new CentralWorker(new ToolService(config), { observe: values.observe, interval_seconds: Math.max(0.25, interval) });
  } catch (error) {
    worker_event("startup_failed", is_sqlite_busy(error) ? sqlite_busy_details(error) : {}, error);
    return 2;
  }
  const stop = () => worker.stop();
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  try {
    await worker.run_forever();
    return 0;
  } finally {
    process.off("SIGTERM", stop);
    process.off("SIGINT", stop);
  }
}

if (import.meta.main && !print_version()) {
  try { process.exitCode = await async_main(); }
  catch (error) {
    worker_event("failed", {}, error);
    process.exitCode = 1;
  }
}
