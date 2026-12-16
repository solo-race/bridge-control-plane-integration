import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { planeBinary } from "../src/cli/plane-path.ts";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.ts";
import { resolveRunnerStartup } from "../src/runner/runner-config.ts";

const executablePath = planeBinary("codex-control-plane-mcp", {});
const runtime = fileURLToPath(new URL("../../control-plane/tests/fixtures/local_runtime.py", import.meta.url));
const home = await realpath(await mkdtemp(join(tmpdir(), "codex-contract-")));
const configPath = join(home, "bridge.json");
const repos = ["approved", "exposed-only"].map(repo_id => ({
  repo_id, display_name: repo_id, root: join(home, repo_id), allow_non_git: true, writes: { enabled: true }
}));

try {
  // No inherited registry, credentials, logging paths or live runtime. With no
  // worker, client-mode submissions can only enter this temporary queue.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CODEX_") || key.startsWith("PI_")) delete process.env[key];
  }
  Object.assign(process.env, {
    HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"),
    CODEX_MCP_STATE_DB: join(home, "state.sqlite3"),
    CODEX_CONTROL_PLANE_MCP_LOG: join(home, "server.log"),
    CODEX_WORKSPACE_BRIDGE_CONFIG: configPath,
    // Even a broader standalone allowlist must not expand Bridge's runner grant.
    CODEX_ALLOWED_ROOTS: home,
    CODEX_BINARY_PATH: runtime, CODEX_MCP_PI_BINARY: runtime
  });
  await mkdir(process.env.CODEX_HOME);
  // Passive preflight only checks for this file's existence.
  await writeFile(join(process.env.CODEX_HOME, "auth.json"), "{}");
  for (const repo of repos) await mkdir(repo.root);
  await writeFile(configPath, JSON.stringify({
    repos,
    delegation_runner: {
      enabled: true, repos: ["approved"], control_plane: { executable: executablePath }
    }
  }));

  const startup = await resolveRunnerStartup({ configPath });
  assert.equal(startup.enabled, true);
  assert.deepEqual(startup.settings.repoIds, ["approved"]);
  assert.deepEqual(startup.registry.list().map(repo => repo.repo_id), ["approved", "exposed-only"]);
  for (const [runner, label] of [["codex_app_server", "codex"], ["pi_rpc", "pi"]]) {
    const runId = `2026-12-16T120000Z-contract-${label}`;
    for (const { repo_id: repoId, root } of startup.registry.list()) {
      const adapter = new CodexControlPlaneAdapter({ executablePath, runner, repository: { repoId, root } });
      try {
        await adapter.connect();
        if (repoId === "exposed-only") {
          // A Bridge write grant alone never grants remote execution.
          await assert.rejects(adapter.preflight(), rejectedByPolicy);
          await assert.rejects(adapter.submit(runId), rejectedByPolicy);
          if (runner === "pi_rpc") {
            await assert.rejects(adapter.submit(runId, { piProjectId: "approved" }), rejectedByPolicy);
          }
          continue;
        }
        const health = await adapter.health();
        const preflight = await adapter.preflight();
        assert.equal(preflight.ok, true);
        assert.equal(preflight.projectId, repoId);
        const operation = await adapter.submit(runId);
        assert.equal(operation.status, "queued");
        assert.equal(operation.projectId, repoId);
        if (runner === "pi_rpc") {
          // Pi receives cwd only: the server must attest the exact approved root.
          assert.equal(operation.acceptedCwdSha256, createHash("sha256").update(root).digest("hex"));
        }
        await adapter.close();
        await adapter.connect();
        const status = await adapter.getStatus(operation.operationId);
        assert.equal(status.status, "queued");
        assert.equal(status.clientRequestId, operation.clientRequestId);
        assert.equal((await adapter.submit(runId)).operationId, operation.operationId);
        process.stdout.write(`Verified MCP contract ${health.contractVersion}, ${health.serverName} ${health.serverVersion}: ${runner} preflight and durable submission.\n`);
      } finally {
        await adapter.close();
      }
    }
  }
} finally {
  await rm(home, { recursive: true, force: true });
}

function rejectedByPolicy(error) {
  return ["CODEX_PROJECT_NOT_FOUND", "INVALID_ARGUMENT"].includes(error.diagnostics?.upstream_code);
}
