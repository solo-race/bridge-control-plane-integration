import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { future_iso, now_iso, type Payload } from "../src/common.js";
import { timeout } from "../src/errors.js";
import { service_fixture } from "./service_fixture.js";

it("compacts nine independent inventory reads, strips account identity and caches by flags and cwd", async () => {
  const { service, project } = service_fixture();
  const app = await service.app();
  const inventory = vi.spyOn(app, "request").mockImplementation(async method => {
    switch (method) {
      case "model/list": return { data: [{ id: "test", isDefault: true }] };
      case "account/read": return { account: { type: "chatgpt", email: "somebody@example.org", planType: "free" } };
      case "account/usage/read": return { dailyUsageBuckets: [{ tokens: 1234567 }] };
      case "windowsSandbox/readiness": return { status: "ready" };
      default: return {};
    }
  });
  const first = await service.runtime.codex_get_runtime_capabilities({});
  expect(first).toMatchObject({
    ok: true, cacheState: { hit: false }, warnings: [],
    runtimeCapabilities: {
      status: "ok", accountStatus: { authenticated: true, emailPresent: true, identityRedacted: true },
      models: { count: 1, defaultModel: "test" }, sandboxReadiness: { status: "ready" },
    },
  });
  expect(JSON.stringify(first)).not.toMatch(/somebody|1234567|dailyUsageBuckets/);
  first.runtimeCapabilities.status = "mutated";
  const second = await service.runtime.codex_get_runtime_capabilities({});
  expect(second).toMatchObject({ cacheState: { hit: true }, runtimeCapabilities: { status: "ok" } });
  expect(inventory).toHaveBeenCalledTimes(9);
  expect((await service.runtime.codex_get_runtime_capabilities({ refresh: true })).cacheState.hit).toBe(false);
  expect(inventory).toHaveBeenCalledTimes(18);
  const changed = await service.runtime.codex_get_runtime_capabilities({
    include_hooks: false, include_skills: false, include_models: false, include_account: false, cwd: project,
  });
  expect(inventory).toHaveBeenCalledTimes(21);
  expect(changed.cacheState.cacheKey).not.toBe(first.cacheState.cacheKey);
  for (const method of ["model/list", "hooks/list", "skills/list", "account/read", "account/usage/read", "account/rateLimits/read"]) {
    expect(changed.methodResults[method].status).toBe("skipped");
  }
});

it("keeps partial inventory and skips usage on auth timeout or unauthenticated accounts", async () => {
  const { service } = service_fixture();
  const app = await service.app();
  vi.spyOn(app, "model_list").mockRejectedValueOnce(timeout("test timed out"));
  const unavailable = vi.spyOn(app, "account_read").mockRejectedValueOnce(timeout("secret=unsafe"));
  const usage = vi.spyOn(app, "account_usage_read");
  const first = await service.runtime.codex_get_runtime_capabilities({});
  expect(first).toMatchObject({
    ok: true, runtimeCapabilities: { status: "partial", models: null, accountStatus: null },
    methodResults: {
      "model/list": { status: "timeout", errorCode: "CODEX_TIMEOUT", retryable: true },
      "permissionProfile/list": { status: "ok" }, "account/rateLimits/read": { reason: "account_status_unavailable" },
    },
  });
  expect(JSON.stringify(first)).not.toContain("unsafe");
  unavailable.mockResolvedValueOnce({ requiresOpenaiAuth: true, account: null });
  const second = await service.runtime.codex_get_runtime_capabilities({ refresh: true });
  expect(second.runtimeCapabilities.accountStatus.authenticated).toBe(false);
  expect(second.methodResults["account/usage/read"]).toMatchObject({ status: "skipped", reason: "unauthenticated" });
  expect(usage).not.toHaveBeenCalled();
});

it("reports startup errors as unavailable without permanently caching them", async () => {
  const { service, config, root } = service_fixture();
  const realBinary = config.codex_binary_path;
  config.codex_binary_path = join(root, "unavailable");
  const result = await service.runtime.codex_get_runtime_capabilities({});
  expect(result.runtimeCapabilities).toMatchObject({ status: "unavailable", models: null });
  expect(result.warnings[0]).toMatchObject({ method: "app-server/start", code: "CODEX_APP_SERVER_UNAVAILABLE" });
  config.codex_binary_path = realBinary;
  expect((await service.runtime.codex_get_runtime_capabilities({})).runtimeCapabilities.status).toBe("ok");
});

it.each(["observe", "client"])("reads live and stale worker status passively in %s mode", async execution_mode => {
  const { service, storage } = service_fixture({ execution_mode });
  expect(service.runtime.codex_get_app_server_status({}).appServerLiveState).toBe("unknown_no_worker");
  const worker = {
    worker_id: "some-worker", role: "worker", status: "running", pid: 11, hostname: "host",
    config_fingerprint: service.config_fingerprint, started_at: now_iso(), last_heartbeat_at: future_iso(-25),
    runners: { codex_app_server: true, pi_rpc: null },
    app_server_generation: 5, last_error: null,
  };
  storage.upsert_worker(worker);
  expect(service.runtime.codex_get_app_server_status({})).toMatchObject({
    running: false, workerHeartbeatStale: true, appServerLiveState: "unknown_stale_worker",
  });
  storage.upsert_worker({ ...worker, worker_id: "other", last_heartbeat_at: now_iso(), config_fingerprint: "foreign" });
  expect(service.runtime.codex_get_app_server_status({}).running).toBe(false);
  storage.upsert_worker({ ...worker, last_heartbeat_at: now_iso() });
  expect(service.runtime.codex_get_app_server_status({})).toMatchObject({
    running: true, pid: 11, processGeneration: 5, workerHeartbeatStale: false, appServerLiveState: "worker_live",
  });
  const result = await service.runtime.codex_get_runtime_capabilities({});
  expect(result.runtimeCapabilities).toMatchObject({
    status: "passive", cacheSource: "worker_registry", workerRuntimeSnapshot: { workerId: "some-worker" },
  });
  expect(result.methodResults["model/list"].status).toBe("skipped");
  expect(service.app_server).toBeNull();
});

it("ignores expired worker inventory but reuses a new snapshot in client mode", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const snapshot = {
    snapshot_key: "runtime_capabilities:latest", snapshot_type: "runtime_capabilities",
    payload: { ok: true, runtimeCapabilities: { status: "ok", models: { count: 1 } } }, created_at: now_iso(),
  };
  storage.upsert_status_snapshot({ ...snapshot, expires_at: future_iso(-1) });
  expect(service.runtime.latest_runtime_capabilities_snapshot()).toBeNull();
  storage.upsert_status_snapshot({ ...snapshot, expires_at: future_iso(900) });
  expect(await service.call("codex_get_runtime_capabilities", {})).toMatchObject({
    ok: true, runtimeCapabilities: { status: "ok", models: { count: 1 }, cacheSource: "worker_status_snapshot" },
    cacheState: { hit: true, source: "worker_status_snapshot" },
  });
  const refresh = await service.call("codex_get_runtime_capabilities", { refresh: true });
  expect(refresh.runtimeCapabilities.status).toBe("refresh_queued");
  expect(storage.get_worker_command(refresh.refreshCommandId)?.status).toBe("queued");
  expect(service.app_server).toBeNull();
});

it("checks exact Bridge grants and never submits a probe by default", async () => {
  const { service, storage, config, project, root } = service_fixture({ execution_mode: "client" });
  mkdirSync(config.codex_home, { recursive: true });
  writeFileSync(join(config.codex_home, "auth.json"), "{}");
  const child = join(project, "child");
  mkdirSync(child);
  config.bind_projects({ first: project });
  for (const args of [{ project_id: "first" }, { cwd: project }, { project_id: project, cwd: project }]) {
    const result = await service.runtime.codex_preflight_project_run(args);
    expect(result).toMatchObject({
      ok: true, projectId: "first", cwd: project, runtimeCapabilities: { status: "passive" }, probeOperation: null,
    });
    expect(result.checks.find((x: Payload) => x.name === "account").status).toBe("skipped");
  }
  for (const args of [{}, { cwd: child }, { cwd: root }, { project_id: "unknown", cwd: project }]) {
    await expect(service.runtime.codex_preflight_project_run(args)).rejects.toMatchObject({ code: expect.any(String) });
  }
  expect(storage.list_operations()).toHaveLength(0);
  expect(service.app_server).toBeNull();
});

it("validates live probes, refuses ungranted cwd and preserves inherited permissions", async () => {
  const { service, config, root, project } = service_fixture({ execution_mode: "client", inherit_permissions: true });
  const submitted = vi.spyOn(service.operations, "codex_submit_task").mockReturnValue({ ok: true, operationId: "probe" });
  await expect(service.runtime.codex_preflight_project_run({ cwd: root, live_probe: true }))
    .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
  expect(submitted).not.toHaveBeenCalled();
  const result = await service.runtime.codex_preflight_project_run({ cwd: project, live_probe: true, sandbox: "danger-full-access" });
  expect(result).toMatchObject({
    sandbox: "danger-full-access", approvalPolicy: null, probeOperation: { operationId: "probe" },
    runtimePolicy: { requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access", appliedSandbox: null },
  });
  expect(submitted).toHaveBeenCalledWith(expect.objectContaining({
    cwd: project, operation_type: "start_chat", sandbox: "danger-full-access", approval_policy: null,
    message: expect.stringContaining("DO NOT MODIFY FILES"),
  }));
  config.allowed_sandboxes = ["read-only"];
  await expect(service.runtime.codex_preflight_project_run({ cwd: project, live_probe: true, sandbox: "danger-full-access" }))
    .rejects.toMatchObject({ code: "CODEX_PERMISSION_DENIED" });
  expect(submitted).toHaveBeenCalledOnce();
});

it("restarts only when requested and persists repair feedback", async () => {
  const { service } = service_fixture();
  expect(service.runtime.codex_get_app_server_status({})).toMatchObject({ running: false, scope: "local_process" });
  expect(await service.runtime.codex_restart_app_server({ start_after_restart: false })).toMatchObject({ started: false });
  expect(service.app_server).toBeNull();
  const started = await service.runtime.codex_restart_app_server({});
  expect(started).toMatchObject({
    restarted: false, started: true, loopGuard: { attemptCount: 1 }, postRepairGuidance: { problemState: "wait" },
  });
  expect(service.runtime.codex_get_app_server_status({}).running).toBe(true);
  const stopped = await service.runtime.codex_restart_app_server({ start_after_restart: false, _from_repair: true });
  expect(stopped).toMatchObject({ restarted: true, started: false });
  expect(stopped.loopGuard).toBeUndefined();
});
