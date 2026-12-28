import { existsSync } from "node:fs";
import { join } from "node:path";
import { worker_active_turns_snapshot } from "./active_work.js";
import { build_post_repair_guidance, guidance_text } from "./agent_guidance.js";
import { CodexAppServerClient } from "./codex_app_server.js";
import {
  bounded_int, canonical_json, isObject, now_iso, optional_string, parse_iso, sha256,
  staleness_seconds, type Payload,
} from "./common.js";
import { is_allowed_path, path_key, project_id_for_path } from "./config.js";
import { redact_payload, redact_text } from "./diagnostics.js";
import { CodexMcpError, invalid_argument, project_not_found } from "./errors.js";
import { hook_status } from "./hook_installer.js";
import {
  compact_account_status, compact_account_usage, compact_hooks, compact_initialize_result, compact_models,
  compact_permission_profiles, compact_provider_capabilities, compact_rate_limits, compact_sandbox_readiness,
  compact_skills, RUNTIME_CAPABILITIES_CACHE_TTL_SECONDS, runtime_health_subset, schema_methods_block,
} from "./runtime_capabilities.js";
import type { McpStorage } from "./storage.js";
import { sandbox_value_from_policy } from "./tool_inputs.js";
import type { ToolService } from "./tools.js";
import { command_signal, type CommandArgs } from "./worker_service.js";

const INVENTORY_METHODS = [
  "model/list", "permissionProfile/list", "windowsSandbox/readiness", "hooks/list", "skills/list",
  "modelProvider/capabilities/read", "account/read", "account/usage/read", "account/rateLimits/read",
];

function heartbeat_age(row: Payload | undefined): number | null {
  const heartbeat = parse_iso(row?.last_heartbeat_at);
  return heartbeat == null ? null : Math.trunc((Date.now() - heartbeat) / 1000);
}

function runtime_workers(storage: McpStorage) {
  const workers = storage.list_workers({ limit: 20 }).filter(row => row.role === "worker");
  const live = workers.find(row => row.status === "running" && (heartbeat_age(row) ?? Infinity) < 120);
  return { live, latest: live ?? workers[0] };
}

export class RuntimeService {
  constructor(readonly ctx: ToolService) {}

  async codex_restart_app_server(args: CommandArgs): Promise<Payload> {
    const start_after_restart = Boolean(args.start_after_restart ?? true);
    const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 120);
    const force = Boolean(args.force);
    if (!this.ctx.app_server) {
      if (!start_after_restart) return {
        ok: true, restarted: false, started: false, before_pid: null, after_pid: null,
        active_work: { pending_requests: 0, active_turns: [] }, activeWork: { pendingRequests: 0, activeTurns: [] },
      };
      this.ctx.app_server = new CodexAppServerClient(this.ctx.config, this.ctx.storage, this.ctx.catalog);
    }
    const result = await this.ctx.app_server.restart({ start_after_restart, timeout_seconds, force });
    const signal = args[command_signal];
    // A restart already dispatched when SIGTERM arrived can finish spawning
    // after close() stopped the previous generation. Do not leave it running.
    if (signal?.aborted && signal.reason?.name === "AbortError") await this.ctx.app_server.stop();
    signal?.throwIfAborted();
    if (!args._from_repair) {
      const action = force ? "force_restart_app_server" : "restart_app_server_idle";
      const loop_guard = this.ctx.record_guidance_attempt({
        action, args, result, status: result.ok === false ? "failed" : "succeeded", count_attempt: true, force,
      });
      result.loopGuard = loop_guard;
      result.postRepairGuidance = build_post_repair_guidance({
        changed: Boolean(result.restarted || result.started), ...result,
      }, { action, scope_type: loop_guard.scopeType, scope_id: loop_guard.scopeId, loop_guard });
      result.postRepairGuidanceText = guidance_text(result.postRepairGuidance);
    }
    return result;
  }

  codex_get_app_server_status(args: Payload): Payload {
    const { app_server, config, storage } = this.ctx;
    const binary = { codexBinaryPath: config.codex_binary_path, codexBinaryExists: existsSync(config.codex_binary_path) };
    if (config.execution_mode === "client" || config.execution_mode === "observe") {
      const snapshot = worker_active_turns_snapshot(storage);
      const { live, latest } = runtime_workers(storage);
      const age = heartbeat_age(latest);
      const stale = age !== null && age >= 120;
      const local = app_server?.status_snapshot();
      return {
        ok: true, running: !!live, started: false, scope: "worker_managed", workerManaged: true,
        runningMeaning: "worker_heartbeat", pidMeaning: "worker",
        pid: latest?.pid ?? null, workerId: latest?.worker_id ?? null, processGeneration: latest?.app_server_generation || 0,
        pendingRequests: 0, activeTurns: snapshot.activeTurns, activeTurnCount: snapshot.activeTurns.length,
        workerDerivedActiveTurns: snapshot.activeTurns, appServerReportedActiveTurns: [],
        appServerLiveState: live ? "worker_live" : latest ? "unknown_stale_worker" : "unknown_no_worker",
        workerState: {
          workerId: latest?.worker_id ?? null, status: latest?.status ?? null, heartbeatAgeSeconds: age, heartbeatStale: stale,
        },
        workerHeartbeatStale: stale, staleActiveRecordsExcluded: snapshot.staleActiveRecordsExcluded, ...binary,
        ...(!live && { warning: "No live worker is registered for this client-mode MCP process." }),
        ...(local && { ignoredLocalProcess: {
          running: local.running, pid: local.pid, processGeneration: local.processGeneration,
        } }),
      };
    }
    return app_server?.status_snapshot({ include_recent_events: !!args.include_recent_events }) ?? {
      ok: true, running: false, started: false, scope: "local_process", workerManaged: false, pid: null,
      processGeneration: 0, pendingRequests: 0, activeTurns: [], ...binary,
    };
  }

  worker_runtime_snapshot_for_client(): Payload | null {
    const { live } = runtime_workers(this.ctx.storage);
    if (!live) return null;
    return {
      workerId: live.worker_id, role: live.role, status: live.status, pid: live.pid, hostname: live.hostname,
      lastHeartbeatAt: live.last_heartbeat_at, heartbeatAgeSeconds: heartbeat_age(live),
      activeOperationCount: live.active_operation_count, activeTurnCount: live.active_turn_count,
      appServerGeneration: live.app_server_generation,
    };
  }

  latest_runtime_capabilities_snapshot(): Payload | null {
    const row = this.ctx.storage.get_latest_status_snapshot("runtime_capabilities");
    if (!row || (row.expires_at && (parse_iso(row.expires_at) ?? 0) <= Date.now())) return null;
    try {
      const payload: unknown = JSON.parse(row.payload_json);
      if (!isObject(payload)) return null;
      return { payload, ageSeconds: staleness_seconds(row.created_at) ?? 0, createdAt: row.created_at };
    } catch { return null; }
  }

  async codex_get_runtime_capabilities(args: CommandArgs): Promise<Payload> {
    const { config, catalog } = this.ctx;
    const signal = args[command_signal];
    const refresh = !!args.refresh;
    const includeModels = Boolean(args.include_models ?? true);
    const includeHooks = Boolean(args.include_hooks ?? true);
    const includeSkills = Boolean(args.include_skills ?? true);
    const includeAccount = Boolean(args.include_account ?? true);
    const timeout_seconds = bounded_int(args.timeout_seconds ?? 2, 1, 30);
    let cwd = optional_string(args.cwd) || config.projects_root;
    if (config.bound_projects !== null) cwd = catalog.require_bound_project(null, cwd).path;
    this.check_allowed_root(cwd);
    const key = canonical_json({ cwd: path_key(cwd), includeModels, includeHooks, includeSkills, includeAccount });
    const cache = { ttlSeconds: RUNTIME_CAPABILITIES_CACHE_TTL_SECONDS, cacheKey: sha256(key) };
    const cacheAge = performance.now() / 1000 - (this.ctx.runtime_capabilities_cache_at ?? -Infinity);
    if (!refresh && this.ctx.runtime_capabilities_cache && this.ctx.runtime_capabilities_cache_key === key
        && cacheAge < cache.ttlSeconds) {
      return {
        ...structuredClone(this.ctx.runtime_capabilities_cache),
        cacheState: { hit: true, ageSeconds: Math.trunc(cacheAge), ...cache },
      };
    }
    const save = (value: Payload): Payload => {
      this.ctx.runtime_capabilities_cache = structuredClone(value);
      this.ctx.runtime_capabilities_cache_key = key;
      this.ctx.runtime_capabilities_cache_at = performance.now() / 1000;
      return value;
    };
    const methodResults: Record<string, Payload> = {};
    const warnings: Payload[] = [];
    const before = this.codex_get_app_server_status({});
    const appServer = {
      running: before.running, started: before.started, processGeneration: before.processGeneration, initialize: null,
    };
    const runtimeCapabilities: Payload = {
      generatedAt: now_iso(), schemaMethods: schema_methods_block(), appServer,
      models: null, permissionProfiles: null, sandboxReadiness: null, hooks: null, skills: null,
      modelProviderCapabilities: null, accountStatus: null, accountUsage: null, rateLimits: null,
    };
    const result: Payload = {
      ok: true, runtimeCapabilities, cacheState: { hit: false, ageSeconds: 0, ...cache },
      methodResults, warnings, recommendedPollAfterSeconds: 0, pollRecommended: false,
    };
    function skip(method: string, reason: string): null {
      methodResults[method] = { status: "skipped", reason, elapsedMs: 0 };
      return null;
    }
    if ((config.execution_mode === "client" || config.execution_mode === "observe") && !this.ctx.app_server) {
      const snapshot = this.worker_runtime_snapshot_for_client();
      const cached = this.latest_runtime_capabilities_snapshot();
      if (cached) {
        const value = cached.payload;
        if (isObject(value.runtimeCapabilities)) {
          value.runtimeCapabilities.cacheSource = "worker_status_snapshot";
          value.runtimeCapabilities.workerRuntimeSnapshot ??= snapshot;
        }
        value.cacheState = { hit: true, source: "worker_status_snapshot", ageSeconds: cached.ageSeconds, ...cache };
        value.recommendedPollAfterSeconds ??= 0;
        value.pollRecommended ??= false;
        return save(value);
      }
      const reason = "execution_mode=" + config.execution_mode + "; live inventory is owned by the worker process";
      for (const method of INVENTORY_METHODS) skip(method, reason);
      warnings.push({
        method: "runtime/inventory", code: "WORKER_MANAGED_RUNTIME", status: "skipped", retryable: false,
        message: "Runtime inventory was not collected in client/observe mode because the worker owns codex-app-server.",
      });
      const source = snapshot ? "worker_registry" : "none";
      Object.assign(runtimeCapabilities, {
        status: "passive", cacheSource: source, workerRuntimeSnapshot: snapshot,
        appServer: { ...appServer, workerManaged: before.workerManaged, workerId: before.workerId },
      });
      result.cacheState.source = source;
      return save(result);
    }

    let client: CodexAppServerClient;
    try {
      client = await this.ctx.app();
    } catch (error) {
      if (!(error instanceof CodexMcpError)) throw error;
      warnings.push({
        method: "app-server/start", code: error.code, message: redact_text(error.message, { max_chars: 500 }),
        retryable: error.retryable,
      });
      methodResults["app-server/start"] = {
        status: "error", elapsedMs: 0, errorCode: error.code, retryable: error.retryable,
      };
      runtimeCapabilities.status = "unavailable";
      appServer.running = false;
      return result;
    }

    // Inventory methods are independent: a missing optional endpoint cannot
    // suppress the rest of the capabilities or turn an inventory into a write.
    async function run(
      method: string, request: () => Promise<unknown>, compact: (value: unknown) => Payload,
    ): Promise<Payload | null> {
      signal?.throwIfAborted();
      const start = performance.now();
      try {
        const raw = await request();
        methodResults[method] = { status: "ok", elapsedMs: Math.trunc(performance.now() - start) };
        return compact(raw);
      } catch (error) {
        const code = error instanceof CodexMcpError ? error.code : error instanceof Error ? error.name : "Error";
        const retryable = error instanceof CodexMcpError && error.retryable;
        const status = code === "CODEX_TIMEOUT" ? "timeout" : "error";
        const message = redact_text(error instanceof Error ? error.message : error, { max_chars: 500 });
        methodResults[method] = { status, elapsedMs: Math.trunc(performance.now() - start), errorCode: code, retryable };
        warnings.push({ method, code, status, message, retryable });
        return null;
      }
    }
    runtimeCapabilities.models = includeModels
      ? await run("model/list", () => client.model_list({ limit: 100, include_hidden: true, timeout_seconds }), compact_models)
      : skip("model/list", "include_models=false");
    runtimeCapabilities.permissionProfiles = await run("permissionProfile/list",
      () => client.permission_profile_list({ cwd, limit: 100, timeout_seconds }), compact_permission_profiles);
    runtimeCapabilities.sandboxReadiness = await run("windowsSandbox/readiness",
      () => client.windows_sandbox_readiness({ timeout_seconds }), compact_sandbox_readiness);
    runtimeCapabilities.hooks = includeHooks
      ? await run("hooks/list", () => client.hooks_list({ cwds: [cwd], timeout_seconds }), compact_hooks)
      : skip("hooks/list", "include_hooks=false");
    runtimeCapabilities.skills = includeSkills
      ? await run("skills/list", () => client.skills_list({ cwds: [cwd], force_reload: refresh, timeout_seconds }), compact_skills)
      : skip("skills/list", "include_skills=false");
    runtimeCapabilities.modelProviderCapabilities = await run("modelProvider/capabilities/read",
      () => client.model_provider_capabilities_read({ timeout_seconds }), compact_provider_capabilities);
    const account = runtimeCapabilities.accountStatus = includeAccount
      ? await run("account/read", () => client.account_read({ refresh_token: false, timeout_seconds }), compact_account_status)
      : skip("account/read", "include_account=false");
    if (account?.authenticated) {
      runtimeCapabilities.accountUsage = await run("account/usage/read",
        () => client.account_usage_read({ timeout_seconds }), compact_account_usage);
      runtimeCapabilities.rateLimits = await run("account/rateLimits/read",
        () => client.account_rate_limits_read({ timeout_seconds }), compact_rate_limits);
    } else {
      const reason = !includeAccount ? "include_account=false" : account ? "unauthenticated" : "account_status_unavailable";
      skip("account/usage/read", reason);
      skip("account/rateLimits/read", reason);
    }
    signal?.throwIfAborted();
    const after = this.codex_get_app_server_status({});
    const initialize = compact_initialize_result(client.initialize_result);
    runtimeCapabilities.appServer = {
      running: after.running, started: after.started, processGeneration: after.processGeneration,
      platform: initialize.platform, userAgent: initialize.userAgent, initialize,
    };
    runtimeCapabilities.status = warnings.length ? "partial" : "ok";
    return save(redact_payload(result));
  }

  private check_allowed_root(cwd: string): void {
    if (!is_allowed_path(cwd, this.ctx.config.allowed_roots)) {
      throw invalid_argument("cwd is outside configured allowed roots.", { cwd: redact_text(cwd, { max_chars: 300 }) });
    }
  }

  hook_history_snapshot(): Payload {
    const { config, storage } = this.ctx;
    const counts = storage.hook_history_status();
    let installed: Payload;
    try { installed = hook_status({ codex_home: config.codex_home }); }
    catch (error) { installed = { installed: false, error: String(error) }; }
    let dbError = null;
    try { storage.get("SELECT 1"); }
    catch (error) { dbError = String(error); }
    const warnings: string[] = [];
    const enabled = config.hook_history_enabled;
    if (enabled && !installed.installed) warnings.push("Codex hooks are not installed through codex-control-plane-mcp-hooks.");
    if (dbError) warnings.push("MCP state DB is not writable from this process.");
    return {
      enabled, status: !enabled ? "disabled" : installed.installed && !dbError ? "ok" : "warning",
      installed: !!installed.installed, events: installed.events || {}, hooksJson: installed.hooksJson ?? null,
      configPath: installed.configPath ?? null,
      configExists: !!(installed.configExists || (installed.configPath && existsSync(installed.configPath))),
      stateDb: config.state_db_path, stateDbExists: existsSync(config.state_db_path), dbWritable: !dbError,
      dbError, ...counts, source: "mcp_state_db+codex_hooks_json", warnings,
    };
  }

  async codex_preflight_project_run(args: Payload): Promise<Payload> {
    const { config, catalog } = this.ctx;
    const requestedProjectId = optional_string(args.project_id);
    let projectId = requestedProjectId;
    let cwd = optional_string(args.cwd);
    if (config.bound_projects !== null) {
      const project = catalog.require_bound_project(args.project_id, args.cwd);
      projectId = project.project_id;
      cwd = project.path;
    } else if (projectId) {
      const project = catalog.get_project(projectId);
      if (!project && !cwd) throw project_not_found(projectId);
      if (project) {
        projectId = project.project_id;
        cwd ||= project.path;
      }
    }
    cwd ||= config.projects_root;
    projectId ||= project_id_for_path(cwd);
    this.check_allowed_root(cwd);
    const timeout_seconds = bounded_int(args.timeout_seconds ?? 30, 1, 300);
    const sandbox = config.inherit_permissions ? null
      : optional_string(args.sandbox) || sandbox_value_from_policy(config.default_sandbox_policy);
    const approvalPolicy = config.inherit_permissions ? null
      : optional_string(args.approval_policy) || config.default_approval_policy;
    const model = optional_string(args.model) || config.default_model;
    const checks: Payload[] = [];
    function add(name: string, status: string, message: string, details: Payload = {}) {
      checks.push({ name, status, message, details: redact_payload(details) });
    }
    const exists = existsSync(cwd);
    add("cwd_exists", exists ? "ok" : "error", exists ? "Project cwd exists." : "Project cwd does not exist.", { cwd });
    add("allowed_root", "ok", "Project cwd is inside CODEX_ALLOWED_ROOTS.", { cwd });
    const home = existsSync(config.codex_home);
    add("codex_home", home ? "ok" : "warning", home ? "Configured CODEX_HOME exists." : "Configured CODEX_HOME does not exist yet.",
      { codexHome: config.codex_home });
    const binary = existsSync(config.codex_binary_path);
    add("codex_binary", binary ? "ok" : "error", binary ? "Codex binary exists." : "Codex binary was not found.",
      { codexBinaryPath: config.codex_binary_path });
    const authFile = existsSync(join(config.codex_home, "auth.json"));
    add("auth_file", authFile ? "ok" : "warning", authFile ? "Codex auth.json is present." : "Codex auth.json was not found.");
    const hookStatus = this.hook_history_snapshot();
    add("hooks", hookStatus.installed && hookStatus.dbWritable ? "ok" : "warning",
      hookStatus.installed ? "Codex MCP hooks are installed." : "Codex MCP hooks are not installed.", { hookStatus });

    const capabilities = await this.codex_get_runtime_capabilities({
      refresh: !!args.refresh, cwd, timeout_seconds: Math.min(timeout_seconds, 10),
      include_models: true, include_hooks: true, include_skills: false, include_account: true,
    });
    const runtime = capabilities.runtimeCapabilities || {};
    const account = isObject(runtime.accountStatus) ? runtime.accountStatus : {};
    if (account.authenticated) {
      add("account", "ok", "Codex account is authenticated.", { accountStatus: account });
    } else if (["client", "observe"].includes(config.execution_mode) && authFile) {
      const passive = ["passive", "not_collected", "unknown", "stale", "cached", "ok"].includes(runtime.status);
      add("account", "skipped", passive
        ? "Codex account inventory is worker-managed; auth.json is present, so authentication is unknown from this client process."
        : "Codex account inventory is worker-managed; auth.json is present, so this client does not block on stale account state.",
      { accountStatus: {
        authenticated: null, status: passive ? "unknown_worker_managed" : "skipped_worker_managed",
        skippedReason: passive ? "worker_managed_passive_inventory" : "worker_managed_account_inventory",
      } });
    } else {
      add("account", "error", "Codex account is not authenticated.", { accountStatus: account });
    }

    let probeOperation = null;
    if (args.live_probe) {
      probeOperation = this.ctx.operations.codex_submit_task({
        operation_type: "start_chat", project_id: projectId, cwd,
        message: "MCP PREFLIGHT / DO NOT MODIFY FILES\nConfirm briefly that this Codex turn can read the current workspace. Do not modify files.",
        title: "MCP preflight probe", model, sandbox, approval_policy: approvalPolicy,
        client_request_id: "preflight:" + path_key(cwd) + ":" + Math.floor(Date.now() / 1000),
        timeout_seconds, first_message_max_chars: 2000,
      });
      add("live_probe", probeOperation.ok ? "ok" : "error",
        probeOperation.ok ? "Live probe operation was submitted." : "Live probe operation failed to submit.",
        { operationId: probeOperation.operationId ?? null, error: probeOperation.error ?? null });
    } else add("live_probe", "skipped", "live_probe=false; no Codex turn was started.");

    const status = checks.some(item => item.status === "error") ? "error"
      : checks.some(item => item.status === "warning") ? "warning" : "ok";
    return this.ctx.attach_agent_guidance({
      ok: status !== "error", status, cwd, projectId, requestedProjectId,
      workflowKind: optional_string(args.workflow_kind) || "plan", model, sandbox, approvalPolicy, checks,
      runtimeCapabilities: runtime_health_subset(capabilities, { cache_age_seconds: capabilities.cacheState?.ageSeconds ?? null }),
      probeOperation, nextRecommendedAction: status === "ok" ? "start_workflow" : "inspect_diagnostics",
      recommendedPollAfterSeconds: 0, pollRecommended: false,
    }, { surface: "preflight_project_run" });
  }
}
