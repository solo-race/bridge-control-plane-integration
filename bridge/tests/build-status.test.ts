import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { planeStatus, repoBuildStatus } from "../src/runner/build-status.js";
import { ControlPlaneClient } from "../src/runner/control-plane-client.js";
import { buildReport, BuildReportSchema } from "../src/runtime/build.js";
import { RootRegistry } from "../src/services/root-registry.js";

const build = { version: "1.0.0", release: "1.0.0", sha: "a".repeat(40), dirty: false, built_at: "2026-01-01T00:00:00Z" };

afterEach(() => {
  vi.restoreAllMocks();
});

test("identity ignores property order; build time distinguishes artifacts, not revisions", () => {
  const later = { ...build, built_at: "2026-01-02T00:00:00Z" };
  const reversed = Object.fromEntries(Object.entries(build).reverse()) as typeof build;
  const status = buildReport(build, [later], { installed: build, live: [reversed, build] });
  expect(status.worker).toMatchObject({ state: "current", running: [build] });
  // Source tests have no installed Bridge metadata, so mixed cannot be ruled out.
  expect(status.mixed).toBeNull();
  expect(buildReport(build, [build], { installed: later, live: [build] }).worker.state).toBe("restart_required");
  expect(buildReport(build, [build], { installed: later, live: [build, later] }).mixed).toBe(true);
  expect(buildReport(build, [{ ...later, dirty: true }]).mixed).toBe(true);
});

test("worker reports accept legacy pages without hiding malformed or incomplete results", async () => {
  const home = await mkdtemp(join(tmpdir(), "build-status-"));
  try {
    const config = join(home, "config.json");
    const root = join(home, "repo");
    await mkdir(root);
    await writeFile(config, JSON.stringify({
      repos: [{ repo_id: "test", mode: "ship", root }],
      delegation_runner: { enabled: true, repos: ["test"], control_plane: { executable: process.execPath } }
    }));
    const registry = await RootRegistry.fromFile(config);
    vi.spyOn(ControlPlaneClient.prototype, "connect").mockResolvedValue();
    const call = vi.spyOn(ControlPlaneClient.prototype, "call");
    const worker = async () => BuildReportSchema.parse(await repoBuildStatus(registry, "test")).worker;
    const current = { role: "worker", configFingerprint: "ours", effectiveStatus: "running", build };
    const serverBuild = { ...build, built_at: "2026-02-01T00:00:00Z" };
    const legacy = { serverBuild, configFingerprint: "ours", workers: [
      current, { ...current, configFingerprint: "other", build: serverBuild },
      { ...current, effectiveStatus: "stale", build: serverBuild }, { ...current, role: "observe", build: serverBuild }
    ] };
    call.mockResolvedValueOnce(legacy)
      .mockResolvedValueOnce({ ...legacy, liveWorkerBuilds: [serverBuild] })
      .mockResolvedValueOnce({ ...legacy, workers: Array(100).fill(current) })
      .mockResolvedValueOnce({ ...legacy, liveWorkerBuilds: "invalid" })
      .mockResolvedValueOnce({ serverBuild, workers: [] });
    expect(await worker()).toEqual({ state: "restart_required", running: [build], installed: serverBuild });
    expect(await worker()).toEqual({ state: "current", running: [serverBuild], installed: serverBuild });
    expect(await worker()).toMatchObject({ state: "unknown", running: [build], error: "WORKER_PAGE_LIMIT" });
    for (let i = 0; i < 2; i++) {
      expect(await worker()).toMatchObject({ state: "unknown", error: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID" });
    }
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("health reports DNS, transport and timeout errors as schema-valid status, but propagates programming errors", async () => {
  const config = join(import.meta.dirname, "../config.example.toml");
  const fetch = vi.spyOn(globalThis, "fetch");
  const status = async () => BuildReportSchema.parse(await planeStatus(config, {}));
  for (const code of ["ENOTFOUND", "ENETUNREACH", "UND_ERR_CONNECT_TIMEOUT"]) {
    fetch.mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error(), { code }) }));
    expect((await status()).bridge).toMatchObject({ state: "unknown", error: code });
  }
  const timeout = AbortSignal.abort(new DOMException("timeout", "TimeoutError"));
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(timeout);
  fetch.mockRejectedValueOnce(timeout.reason);
  expect((await status()).bridge.error).toBe("HEALTH_TIMEOUT");
  fetch.mockRejectedValueOnce(new TypeError("unexpected"));
  await expect(status()).rejects.toThrow("unexpected");
});

test("health uses the service address and distinguishes unavailable, mismatched and malformed responses", async () => {
  const config = join(import.meta.dirname, "../config.example.toml");
  const env = { GPT_REPO_HOST: "192.0.2.1", GPT_REPO_ALLOW_EXTERNAL_BIND: "true", PORT: "9123" };
  const fetch = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ name: "gpt-repo-mcp", config_match: true, build }))
    .mockResolvedValueOnce(Response.json({ name: "gpt-repo-mcp", config_match: false, build }))
    .mockResolvedValueOnce(new Response("invalid"))
    .mockRejectedValueOnce(new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNREFUSED" }) }));
  expect((await planeStatus(config, env)).bridge.running).toEqual([build]);
  expect(fetch.mock.calls[0][0]).toBe("http://192.0.2.1:9123/health");
  expect((await planeStatus(config, env)).bridge).toMatchObject({ error: "CONFIG_MISMATCH" });
  expect((await planeStatus(config, { GPT_REPO_HOST: "[::1]" })).bridge).toMatchObject({ error: "INVALID_HEALTH_JSON" });
  expect(fetch.mock.calls[2][0]).toBe("http://[::1]:8787/health");
  expect((await planeStatus(config, {})).bridge).toMatchObject({ error: "ECONNREFUSED" });
  await expect(planeStatus(config + ".absent", env)).rejects.toMatchObject({ code: "ENOENT" });
});
