import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { checkMigrationRouting, readSteeringRuntime, recordSteeringRuntime } from "../src/runner/steering-runtime.js";
import { RootRegistry } from "../src/services/root-registry.js";

test("only the matching operation can reuse the runner's private Plane selectors", async ({ onTestFinished }) => {
  const home = await mkdtemp(join(tmpdir(), "steering-home-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(home, { recursive: true, force: true });
  });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const config = join(home, "bridge.json");
  const root = join(home, "repo");
  await mkdir(root);
  const delegation_runner = { enabled: true, repos: ["repo"] };
  await writeFile(config, JSON.stringify({ repos: [{ repo_id: "repo", display_name: "Repo", root }], delegation_runner }));
  const registry = await RootRegistry.fromFile(config);
  const directory = join(home, ".local", "state", "codex-workspace", "steering");
  const db = join(home, "runner.sqlite");
  vi.stubEnv("CODEX_MCP_STATE_DB", db);
  vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", config);
  vi.stubEnv("CODEX_MCP_DEFAULT_MODEL", "not-a-routing-key");
  vi.stubEnv("CODEX_MCP_ALLOWED_SANDBOXES", "workspace-write,read-only");
  vi.stubEnv("CODEX_MCP_ALLOWED_APPROVAL_POLICIES", "on-request");
  expect(await readSteeringRuntime(registry, "repo", "op-1")).toBeUndefined();
  await recordSteeringRuntime(registry, "repo", "op-1");
  await expect(checkMigrationRouting(registry, {})).rejects.toThrow("Runner's state environment: CODEX_MCP_STATE_DB");
  await checkMigrationRouting(registry, { CODEX_MCP_STATE_DB: db });
  vi.stubEnv("CODEX_MCP_STATE_DB", undefined);
  vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
  expect(await readSteeringRuntime(registry, "repo", "op-1")).toMatchObject({
    CODEX_MCP_ALLOWED_SANDBOXES: "workspace-write,read-only", CODEX_MCP_ALLOWED_APPROVAL_POLICIES: "on-request",
    CODEX_MCP_STATE_DB: db, CODEX_WORKSPACE_BRIDGE_CONFIG: config
  });
  await recordSteeringRuntime(registry, "repo", "op-2");
  expect(await readSteeringRuntime(registry, "repo", "op-1")).toBeUndefined();
  const entries = await readdir(directory);
  expect(entries).toHaveLength(1);
  const file = join(directory, entries[0]!);
  expect(await readFile(file, "utf8")).not.toContain("not-a-routing-key");
  if (process.platform !== "win32") expect((await stat(file)).mode & 0o777).toBe(0o600);

  const exposed = await RootRegistry.fromConfig({
    repos: [{ repo_id: "repo", display_name: "Repo", root: directory }], delegation_runner
  }, config);
  await recordSteeringRuntime(exposed, "repo", "op-3");
  expect(await readSteeringRuntime(exposed, "repo", "op-2")).toBeUndefined();
  expect(await readSteeringRuntime(registry, "repo", "op-2")).toBeDefined();

  vi.stubEnv("CODEX_MCP_STATE_DB", db);
  for (const routing of [{}, { CODEX_WORKSPACE_BRIDGE_CONFIG: join(home, "other.json") }]) {
    await writeFile(file, JSON.stringify({ operationId: "op-2", routing }));
    expect(await readSteeringRuntime(registry, "repo", "op-2")).toEqual({ CODEX_WORKSPACE_BRIDGE_CONFIG: config });
  }

  for (const content of [
    "{private-data", "{}", '{"operationId":"op-2","routing":[]}',
    '{"operationId":"op-2","routing":{"CODEX_MCP_STATE_DB":42}}'
  ]) {
    await writeFile(file, content);
    await expect(readSteeringRuntime(registry, "repo", "op-2")).rejects.toMatchObject({ code: "RUNNER_CONFIG_INVALID" });
  }
  await rm(file);
  await mkdir(file);
  await expect(readSteeringRuntime(registry, "repo", "op-2")).rejects.toMatchObject({ code: "RUNNER_CONFIG_INVALID" });
});
