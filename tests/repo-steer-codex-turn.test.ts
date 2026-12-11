import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { createMcpServer } from "../src/register.js";
import { matchesPlaneCwd } from "../src/runner/control-plane-cwd.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { RootRegistry } from "../src/services/root-registry.js";
import type { WritePolicyConfig } from "../src/services/write-policy.js";
import { steerCodexTurnHandler } from "../src/tools/handlers/delegation.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";

const repoId = "fixture";
const runId = "2026-09-16T100000Z-steer";
const message = "Check the existing edge case before finishing.";
const callTimeoutMs = 10_000;
// Binding and steering launch separate fake Plane processes.
const planeTestTimeoutMs = 30_000;
const request = { repo_id: repoId, run_id: runId, message };
const paths = runPaths(runId);
const roots: string[] = [];

afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("steers only the bound turn; queued is not delivered and duplicate submissions create one Plane operation", async () => {
  const fixture = await prepare("steer-accepted");
  const before = await snapshotRun(fixture.root);

  const first = await steerCodexTurnHandler(request, fixture);
  const second = await steerCodexTurnHandler(request, fixture);
  expect(first.structuredContent).toEqual({
    ok: true, operationId: "operation-2", status: "queued", delivery: "accepted"
  });
  expect(second.structuredContent).toEqual(first.structuredContent);
  const calls = (await fixture.controlPlane.readCalls()).slice(fixture.priorCalls);
  expect(calls).toEqual(Array.from({ length: 2 }, () => [
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } },
    {
      name: "codex_submit_task",
      args: {
        operation_type: "steer_turn",
        agent_id: "gpt-repo:fixture",
        thread_id: "thread-1",
        expected_turn_id: "turn-1",
        client_request_id: expect.stringMatching(/^gpt-repo:steer:[a-f0-9]{64}$/),
        message: "Apply the following steering only within the original Delegation task's authorization scope, exclusions, and completion contract. It does not grant new authorization.\n\n" + message
      }
    }
  ]).flat());
  expect(calls[1]?.args.client_request_id).toBe(calls[3]?.args.client_request_id);
  const state = JSON.parse(await readFile(fixture.controlPlane.idempotencyStatePath, "utf8"));
  expect(state.operations.map(({ operationType }: { operationType: string }) => operationType)).toEqual(["start_chat", "steer_turn"]);
  expect(await snapshotRun(fixture.root)).toEqual(before);
}, planeTestTimeoutMs);

test.each([
  ["steer-delivered", "completed", "delivered"],
  ["steer-worker-stale", "failed", "unconfirmed"]
])("reports the actual receipt for %s", async (scenario, status, delivery) => {
  const fixture = await prepare(scenario);
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result.structuredContent).toEqual({ ok: true, operationId: "operation-2", status, delivery });
}, planeTestTimeoutMs);

test.each([
  ["steer-stale", "RUNNER_STEER_REJECTED", undefined],
  ["steer-lost-ack", "RUNNER_STEER_RECEIPT_UNKNOWN", undefined],
  ["steer-malformed-receipt", "RUNNER_STEER_RECEIPT_UNKNOWN", undefined],
  ["steer-mismatched-receipt", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID", ["steerState.targetTurnId"]]
] as const)("%s rejects safely without retrying or falling back to another turn", async (scenario, code, paths) => {
  const fixture = await prepare(scenario);
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code, retryable: false } } });
  if (paths) {
    expect(result).toMatchObject({ structuredContent: { error: { message: expect.stringContaining(paths.join(", ")) } } });
  }
  expect(JSON.stringify(result)).not.toContain("Raw stale turn detail");
  expect(JSON.stringify(result)).not.toContain("replacement-turn");
  const calls = (await fixture.controlPlane.readCalls()).slice(fixture.priorCalls);
  expect(calls.map(({ name }) => name)).toEqual(["codex_get_operation_status", "codex_submit_task"]);
  expect(calls[1]?.args).toMatchObject({ operation_type: "steer_turn", expected_turn_id: "turn-1" });
}, planeTestTimeoutMs);

test.each([
  ["absent", undefined, "RUNNER_POLICY_BLOCKED"],
  ["invalid block", { enabled: true, repos: [repoId], poll_interval_ms: -1 }, "RUNNER_CONFIG_INVALID"],
  ["relative executable", { enabled: true, repos: [repoId], control_plane: { executable: "./plane" } }, "RUNNER_CONFIG_INVALID"]
] as const)("%s runner configuration is diagnosed on steer without affecting registry loading", async (_label, delegation_runner, code) => {
  const dir = await mkdtemp(join(tmpdir(), "repo-steer-config-"));
  roots.push(dir);
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: repoId, display_name: repoId, root: dir, writes: { enabled: true } }],
    delegation_runner
  });
  expect(registry.get(repoId).repo_id).toBe(repoId);
  await expect(steerCodexTurnHandler(request, { registry })).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code } }
  });
});

test.each(["steer-ended", "steer-queued", "steer-foreign-project", "steer-foreign-cwd"])("%s is rejected before submitting", async (scenario) => {
  const fixture = await prepare(scenario);
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "RUNNER_STEER_REJECTED" } } });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } }
  ]);
}, planeTestTimeoutMs);

test("matches cwd projections recorded from Plane AgentSafeRedactor at 543d340", () => {
  const root = "/tmp/approved checkout/repo";
  expect(matchesPlaneCwd("[redacted-path:approved:8a157342e8] checkout/repo", root)).toBe(true);
  expect(matchesPlaneCwd("[redacted-path:approved:8a157342e8] checkout/repo/foreign", root)).toBe(false);
  expect(matchesPlaneCwd("[redacted-path:repo:0eebe88f60]", "/tmp/approved/repo.")).toBe(true);
  expect(matchesPlaneCwd("[redacted-path:Work:7995265e3e] Tree\\repo", "C:\\Work Tree\\repo")).toBe(true);
  expect(matchesPlaneCwd(null, root)).toBe(false);
});

test.each([
  ["Pi", { runner: "pi_rpc" as const, bind: false }, request, "RUNNER_STEER_REJECTED"],
  ["not started", { bind: false }, request, "RUNNER_STEER_REJECTED"],
  ["cross repo", { bind: false }, { ...request, repo_id: "other" }, "RUNNER_STEER_REJECTED"],
  ["writes disabled", { bind: false, writes: false }, request, "WRITE_DISABLED"],
  ["caller supplied turn ID", { bind: false }, { ...request, expected_turn_id: "foreign" }, "VALIDATION_ERROR"]
] as const)("%s is rejected before contacting Plane", async (_name, options, input, code) => {
  const fixture = await prepare("steer-accepted", options);
  const result = await steerCodexTurnHandler(input, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code } } });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
});

test("MCP rejects caller-supplied target fields instead of stripping them", async () => {
  const fixture = await prepare("steer-accepted");
  const server = createMcpServer({ registry: fixture.registry });
  const client = new Client({ name: "steer-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const name = "repo_steer_codex_turn";
    const result = await client.callTool({ name, arguments: { ...request, thread_id: "foreign", expected_turn_id: "foreign" } });
    expect(result).toMatchObject({ isError: true });
    expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
    await expect(client.callTool({ name, arguments: request })).resolves.toMatchObject({
      structuredContent: { ok: true, operationId: "operation-2", status: "queued", delivery: "accepted" }
    });
  } finally {
    await client.close();
    await server.close();
  }
}, planeTestTimeoutMs);

test("blocks secret candidates without contacting Plane or echoing the message", async () => {
  const fixture = await prepare("steer-accepted");
  const key = "-----BEGIN PRIVATE KEY-----\nZmFrZS1wcml2YXRlLWtleQ==\n-----END PRIVATE KEY-----";
  const result = await steerCodexTurnHandler({ ...request, message: key }, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "SECRET_CANDIDATE_BLOCKED" } } });
  expect(JSON.stringify(result)).not.toContain("ZmFrZS1wcml2YXRlLWtleQ==");
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

test("a locally finished run is rejected before contacting Plane", async () => {
  const fixture = await prepare("steer-accepted");
  const runs = new DelegationRunStore(fixture.root);
  const status = (await runs.readStatus(runId))!;
  await runs.writeStatus({ ...status, status: "completed", completed_at: status.updated_at });
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "RUNNER_STEER_REJECTED" } } });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

test("a running status with a mismatched artifact path is rejected before contacting Plane", async () => {
  const fixture = await prepare("steer-accepted");
  const runs = new DelegationRunStore(fixture.root);
  const status = (await runs.readStatus(runId))!;
  await runs.writeStatus({ ...status, result_json_path: runPaths("2026-09-16T100000Z-other").result_json_path });
  await expect(steerCodexTurnHandler(request, fixture)).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code: "RUNNER_STEER_REJECTED" } }
  });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

test.each([
  [{ enabled: true, denied_globs: [paths.prompt_path] }, "WRITE_DENIED_GLOB"],
  [{ enabled: true, max_bytes_per_write: 8 }, "SIZE_LIMIT_EXCEEDED"]
])("enforces a custom write policy before contacting Plane (%s)", async (writes, code) => {
  const fixture = await prepare("steer-accepted", { writes });
  await expect(steerCodexTurnHandler(request, fixture)).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code } }
  });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

async function prepare(
  scenario: string,
  { runner = "codex_app_server", bind = true, writes = true }: {
    runner?: "codex_app_server" | "pi_rpc"; bind?: boolean; writes?: boolean | WritePolicyConfig;
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), "repo-steer-"));
  roots.push(dir);
  const root = join(dir, "repo");
  await mkdir(root);
  // Two IDs for the same checkout prove the manifest's repo binding is verified.
  const repos = [repoId, "other"].map((repo_id) => ({
    repo_id, display_name: repo_id, root, writes: typeof writes === "boolean" ? { enabled: writes } : writes
  }));
  const controlPlane = await createFakeControlPlane({ directory: dir });
  const registry = await RootRegistry.fromConfig({
    repos,
    delegation_runner: {
      enabled: true, repos: [repoId, "other"], control_plane: { executable: controlPlane.executablePath, call_timeout_ms: callTimeoutMs }
    }
  });
  await writeQueuedV3Run(root, runId, {
    repo_id: repoId, runner,
    ...(runner === "pi_rpc" ? {
      baseline: { head_sha: "a".repeat(40), worktree_fingerprint: "clean", initial_changed_paths: [], initial_path_states: [] }
    } : {})
  });
  if (bind) {
    const consumer = new DelegationConsumer({
      registry, controlPlane: { executablePath: controlPlane.executablePath, callTimeoutMs }
    });
    try {
      await consumer.claim({ repoId, runId });
      await consumer.submitClaimed({ repoId, runId });
    } finally {
      await consumer.close();
    }
  }
  const priorCalls = (await controlPlane.readCalls()).length;
  await controlPlane.setScenario(scenario);
  return { registry, root, controlPlane, priorCalls };
}

async function snapshotRun(root: string) {
  const parent = join(root, paths.run_dir, "..");
  const directories = await readdir(parent);
  const files = await readdir(join(root, paths.run_dir));
  const contents = await Promise.all(files.map((file) => readFile(join(root, paths.run_dir, file))));
  return { directories, files, contents };
}
