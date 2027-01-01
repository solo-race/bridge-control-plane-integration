import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import * as steering from "../src/runner/steering-runtime.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { createMcpServer } from "../src/register.js";
import { matchesPlaneCwd } from "../src/runner/control-plane-cwd.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { agentOperationHandler, steerCodexTurnHandler, writeAgentReplyHandler, writeCodexTaskHandler } from "../src/tools/handlers/delegation.js";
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
const pi = { runner: "pi_rpc" } as const;
const piSteerTarget = {
  targetThreadId: "pi:operation-1",
  targetTurnId: "pi:turn-operation-1",
  clientUserMessageId: null
};

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

test("a failed private binding write preserves the accepted operation but stops a steering fallback", async () => {
  vi.spyOn(steering, "recordSteeringRuntime").mockRejectedValueOnce(
    Object.assign(new Error("private-data"), { code: "EACCES", syscall: "open" })
  );
  const fixture = await prepare("steer-accepted");
  const status = await new DelegationRunStore(fixture.root).readStatus(runId);
  expect(status).toMatchObject({ status: "running", warnings: ["RUNNER_STEERING_RUNTIME_WRITE_FAILED"] });
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code: "RUNNER_STEER_REJECTED" } } });
  expect(JSON.stringify(result)).not.toContain("private-data");
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

test("an unexpected steering binding failure is not treated as a private write failure", async () => {
  const error = Object.assign(new Error("unexpected binding failure"), { syscall: "open" });
  vi.spyOn(steering, "recordSteeringRuntime").mockRejectedValueOnce(error);

  await expect(prepare("steer-accepted")).rejects.toBe(error);
}, planeTestTimeoutMs);

test("a routing read error stops steering before contacting Plane", async () => {
  const fixture = await prepare("steer-accepted");
  vi.spyOn(steering, "readSteeringRuntime").mockRejectedValueOnce(new Error("unreadable steering binding"));
  await expect(steerCodexTurnHandler(request, fixture)).resolves.toMatchObject({ isError: true });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

test("steers only the bound turn; queued is not delivered and duplicate submissions create one Plane operation", async () => {
  const fixture = await prepare("steer-accepted");
  const before = await snapshotRun(fixture.root);

  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const first = await steerCodexTurnHandler(request, fixture);
  const second = await steerCodexTurnHandler(request, fixture);
  expect(first.structuredContent).toEqual({
    ok: true, operationId: "operation-2", status: "queued", delivery: "accepted",
    steerState: { accepted: false, targetThreadId: "thread-1", targetTurnId: "turn-1" }
  });
  expect(second.structuredContent).toEqual(first.structuredContent);
  const events = log.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(events).toContainEqual(expect.objectContaining({ event: "steer_send", run_id: runId, operation_id: "operation-1" }));
  expect(events).toContainEqual(expect.objectContaining({
    event: "steer_receipt", run_id: runId, operation_id: "operation-1", steer_operation_id: "operation-2", delivery: "accepted"
  }));
  expect(JSON.stringify(events)).not.toContain(message);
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
        message: "Apply the following steering only within the original Delegation task's authorization scope and exclusions. It does not grant new authorization. Use only the current checkout. Never create or manage worktrees.\n\n" + message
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
  expect(result.structuredContent).toEqual({
    ok: true, operationId: "operation-2", status, delivery,
    steerState: { accepted: delivery === "delivered", targetThreadId: "thread-1", targetTurnId: "turn-1" }
  });
}, planeTestTimeoutMs);

const query = { repo_id: repoId, run_id: runId, operation_id: "operation-1" };

test("MCP queries the bound parent or a specific steer without replay; ACKs do not imply terminal effect", async () => {
  const fixture = await prepare("steer-controls-ack");
  const before = await snapshotRun(fixture.root);
  const server = createMcpServer({ registry: fixture.registry });
  const client = new Client({ name: "control-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const name = "repo_agent_operation";
    const at = "2026-12-20T12:00:00.000000+00:00";
    const receipt = await client.callTool({ name, arguments: query });
    expect(receipt.structuredContent).toMatchObject({
      ok: true, operation_id: "operation-1", status: "running",
      interruptState: { acknowledgedAt: at, confirmedAt: null },
      controls: {
        steers: [{ operationId: "operation-2", status: "running", claimedAt: at, steerState: {
          accepted: true, dispatchingAt: at, sentAt: at, acknowledgedAt: at, clientUserMessageId: "mcp-steer:operation-2"
        } }],
        commands: [
          { commandId: "cmd-interrupt", status: "completed", delivery: { acknowledgedAt: at },
            result: { requestAccepted: true, interrupted: false, terminalConfirmed: false } },
          { commandId: "cmd-answer", status: "timed_out", delivery: { reason: "deadline_elapsed", acknowledgedAt: at },
            interactionId: "int-reply", interactionStatus: "answered", resolvedAt: at, result: {} }
        ],
        truncated: false
      }
    });
    expect(JSON.stringify(receipt)).not.toMatch(/private-|executed|canonical-project|clientRequestId/);
    const filtered = await client.callTool({ name, arguments: { ...query, operation_id: "operation-2" } });
    expect(filtered.structuredContent).toMatchObject({
      operation_id: "operation-1", controls: { commands: [], steers: [{ operationId: "operation-2" }] }
    });
    expect(await client.callTool({ name, arguments: { ...query, thread_id: "injected" } })).toMatchObject({ isError: true });
    const args = { operation_id: "operation-1", include_controls: true, last_messages: 1, progress_events: 0 };
    expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([
      { name: "codex_get_operation_status", args },
      { name: "codex_get_operation_status", args: { ...args, steer_operation_id: "operation-2" } }
    ]);
    expect(await snapshotRun(fixture.root)).toEqual(before);
  } finally {
    await client.close();
    await server.close();
  }
}, planeTestTimeoutMs);

test("a settled target remains queryable after write revocation, independent of the earlier interrupt result", async () => {
  const fixture = await prepare("steer-controls-interrupted");
  const runs = new DelegationRunStore(fixture.root);
  const status = (await runs.readStatus(runId))!;
  await runs.writeStatus({ ...status, status: "interrupted", completed_at: status.updated_at });
  const registry = await RootRegistry.fromConfig({
    repos: [{ ...fixture.registry.get(repoId), writes: { enabled: false } }],
    delegation_runner: fixture.registry.delegationRunner
  });
  const result = await agentOperationHandler(query, { registry });
  expect(result.structuredContent).toMatchObject({
    status: "interrupted", reconciliationState: { trustedTerminal: true },
    interruptState: { confirmedAt: expect.any(String) },
    controls: { commands: [{ result: { interrupted: false, terminalConfirmed: false } }, { interactionStatus: "answered" }] }
  });
}, planeTestTimeoutMs);

test.each([
  ["steer-controls-command-mismatch", "operation-1", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"],
  ["steer-controls-turn-mismatch", "operation-1", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"],
  ["steer-controls-project-mismatch", "operation-1", "RUNNER_CONTROL_PLANE_INVALID_REQUEST"],
  ["steer-controls-filter-mismatch", "foreign-operation", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"],
  ["steer-controls-ack", "foreign-operation", "RUNNER_CONTROL_PLANE_NOT_FOUND"],
  ["steer-accepted", "operation-1", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"]
])("rejects %s controls for %s without following a foreign ID", async (scenario, operation_id, code) => {
  const fixture = await prepare(scenario);
  const result = await agentOperationHandler({ ...query, operation_id }, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code } } });
  expect(JSON.stringify(result)).not.toMatch(/private-|replacement-turn|foreign-/);
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toMatchObject([
    { name: "codex_get_operation_status", args: { operation_id: "operation-1", include_controls: true } }
  ]);
}, planeTestTimeoutMs);

test("steers the bound Pi turn through MCP with a null top-level turnId and a stable retry identity", async () => {
  const fixture = await prepare("steer-pi-pending", pi);
  const before = await snapshotRun(fixture.root);
  const server = createMcpServer({ registry: fixture.registry });
  const client = new Client({ name: "pi-steer-test-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  try {
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    const tool = { name: "repo_steer_codex_turn", arguments: request };
    const expected = {
      ok: true, operationId: "operation-2", status: "queued", delivery: "accepted",
      steerState: { ...piSteerTarget, accepted: false, outcome: "pending", disposition: null }
    };
    await expect(client.callTool(tool)).resolves.toMatchObject({ structuredContent: expected });
    await expect(client.callTool(tool)).resolves.toMatchObject({ structuredContent: expected });
  } finally {
    await client.close();
    await server.close();
  }
  const calls = (await fixture.controlPlane.readCalls()).slice(fixture.priorCalls);
  expect(calls).toEqual(Array.from({ length: 2 }, () => [
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } },
    {
      name: "codex_submit_task",
      args: {
        runner: "pi_rpc",
        operation_type: "steer_turn",
        thread_id: piSteerTarget.targetThreadId,
        expected_turn_id: piSteerTarget.targetTurnId,
        client_request_id: expect.stringMatching(/^gpt-repo:steer:[a-f0-9]{64}$/),
        message: "Apply the following steering only within the original Delegation task's authorization scope and exclusions. It does not grant new authorization. Use only the current checkout. Never create or manage worktrees.\n\n" + message
      }
    }
  ]).flat());
  expect(calls[1]?.args.client_request_id).toBe(calls[3]?.args.client_request_id);
  const state = JSON.parse(await readFile(fixture.controlPlane.idempotencyStatePath, "utf8"));
  expect(state.operations).toMatchObject([
    { operationId: "operation-1", operationType: "start_chat", runner: "pi_rpc" },
    { operationId: "operation-2", operationType: "steer_turn", runner: "pi_rpc", turnId: null }
  ]);
  expect(await snapshotRun(fixture.root)).toEqual(before);
}, planeTestTimeoutMs);

test.each([
  ["steer-pi-rpc-queued", "completed", "accepted", true, "accepted", "queued"],
  ["steer-pi-rpc-handled", "completed", "accepted", true, "accepted", "handled"],
  ["steer-pi-worker-unknown", "failed", "unconfirmed", false, "unknown", null]
] as const)("returns native Pi receipt %s without marking it delivered or polling", async (scenario, status, delivery, accepted, outcome, disposition) => {
  const fixture = await prepare(scenario, pi);
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result.structuredContent).toEqual({
    ok: true, operationId: "operation-2", status, delivery,
    steerState: { ...piSteerTarget, accepted, outcome, disposition }
  });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls).map(({ name }) => name))
    .toEqual(["codex_get_operation_status", "codex_submit_task"]);
}, planeTestTimeoutMs);

test.each([
  ["steer-pi-foreign-project", "RUNNER_STEER_REJECTED", false],
  ["steer-pi-prompt-not-started", "RUNNER_STEER_REJECTED", false],
  ["steer-pi-runner-state-omitted", "RUNNER_STEER_REJECTED", false],
  ["steer-pi-prompt-disposition-omitted", "RUNNER_STEER_REJECTED", false],
  ["steer-pi-prompt-malformed", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID", false],
  ["steer-pi-stale", "RUNNER_STEER_REJECTED", true],
  ["steer-pi-mismatched-receipt", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID", true],
  ["steer-pi-malformed-receipt", "RUNNER_STEER_RECEIPT_UNKNOWN", true],
  ["steer-pi-lost-ack", "RUNNER_STEER_RECEIPT_UNKNOWN", true]
] as const)("rejects %s without retrying or falling back", async (scenario, code, submitted) => {
  const fixture = await prepare(scenario, pi);
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result).toMatchObject({ isError: true, structuredContent: { error: { code, retryable: false } } });
  expect(JSON.stringify(result)).not.toMatch(/Raw stale turn detail|replacement-thread|replacement-turn/);
  if (scenario === "steer-pi-mismatched-receipt") {
    expect(result.structuredContent).toMatchObject({
      error: { message: expect.stringContaining("steerState.targetThreadId, steerState.targetTurnId") }
    });
  }
  const calls = (await fixture.controlPlane.readCalls()).slice(fixture.priorCalls);
  expect(calls.map(({ name }) => name)).toEqual([
    "codex_get_operation_status", ...(submitted ? ["codex_submit_task"] : [])
  ]);
  if (submitted) {
    expect(calls[1]?.args).toMatchObject({
      runner: "pi_rpc", operation_type: "steer_turn", expected_turn_id: piSteerTarget.targetTurnId
    });
  }
  if (scenario === "steer-pi-lost-ack") {
    const state = JSON.parse(await readFile(fixture.controlPlane.idempotencyStatePath, "utf8"));
    expect(state.operations).toMatchObject([
      { operationType: "start_chat" },
      { operationType: "steer_turn", turnId: null }
    ]);
  }
}, planeTestTimeoutMs);

test("a missing bound operation identifies the lookup and never submits a steer", async () => {
  const fixture = await prepare("steer-operation-missing");
  const result = await steerCodexTurnHandler(request, fixture);
  expect(result.structuredContent).toMatchObject({
    error: {
      code: "RUNNER_CONTROL_PLANE_NOT_FOUND",
      message: expect.stringContaining("codex_get_operation_status could not find the bound operation. No steer was sent.")
    }
  });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } }
  ]);
}, planeTestTimeoutMs);

test.each([
  ["steer-stale", "RUNNER_STEER_REJECTED", undefined],
  ["steer-lost-ack", "RUNNER_STEER_RECEIPT_UNKNOWN", undefined],
  ["steer-malformed-receipt", "RUNNER_STEER_RECEIPT_UNKNOWN", undefined],
  ["steer-missing-target-state", "RUNNER_CONTROL_PLANE_RESPONSE_INVALID", ["steerState"]],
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

test("a question hash alone cannot authorize a reply to a different provider's session", async () => {
  const fixture = await prepare("steer-accepted");
  const runs = new DelegationRunStore(fixture.root);
  const status = (await runs.readStatus(runId))!;
  await runs.writeStatus({ ...status, status: "awaiting_input" });
  const store = new DelegationInteractionStore(fixture.root);
  const turn = { repo_id: repoId, run_id: runId, turn_index: 1 };
  await store.writeSession({
    ...turn, provider: "pi_rpc", thread_id: "other", created_at: status.updated_at, last_consumed_reply_turn_index: null
  });
  const question = await store.writeQuestion({ ...turn, questions: [{ question_id: "q-1", prompt: "Ready?" }] });
  const reply = await writeAgentReplyHandler({
    ...turn, expected_question_sha256: question.sha256, answers: [{ question_id: "q-1", answer: "Yes" }]
  }, fixture);
  expect(reply).toMatchObject({ isError: true, structuredContent: { error: { code: "RUNNER_REPLY_STALE" } } });
  expect(await store.readReply(repoId, runId, 1)).toBeUndefined();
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
  [{ enabled: true, allowed_globs: [".chatgpt/codex-runs/**"] }, "WRITE_NOT_ALLOWED_GLOB"],
  [{ enabled: true, max_bytes_per_write: 8 }, "SIZE_LIMIT_EXCEEDED"]
])("enforces a custom write policy before contacting Plane (%s)", async (writes, code) => {
  const fixture = await prepare("steer-accepted");
  // The original run was allowed, but its write scope may now be revoked.
  const registry = await RootRegistry.fromConfig({
    repos: [{ ...fixture.registry.get(repoId), writes }],
    delegation_runner: fixture.registry.delegationRunner
  });
  await expect(steerCodexTurnHandler(request, { registry })).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code } }
  });
  expect((await fixture.controlPlane.readCalls()).slice(fixture.priorCalls)).toEqual([]);
}, planeTestTimeoutMs);

async function prepare(
  scenario: string,
  { runner = "codex_app_server", bind = true, writes = true }: {
    runner?: "codex_app_server" | "pi_rpc"; bind?: boolean; writes?: boolean;
  } = {}
) {
  const dir = await mkdtemp(join(tmpdir(), "repo-steer-"));
  roots.push(dir);
  const root = join(await realpath(dir), "repo");
  await mkdir(root);
  const bindPi = runner === "pi_rpc" && bind;
  if (bindPi) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init");
    // Avoid hard-link emulation artifacts when cleaning up on the phone.
    git("-c", "core.createObject=rename", "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test",
      "commit", "--allow-empty", "-m", "initial");
  }
  // Two IDs for the same checkout prove the manifest's repo binding is verified.
  const repos = [repoId, "other"].map((repo_id) => ({
    repo_id, display_name: repo_id, root, writes: { enabled: writes, allowed_globs: ["src/**", ".chatgpt/codex-runs/**"] }
  }));
  const controlPlane = await createFakeControlPlane({
    directory: dir,
    ...(bindPi ? { piProject: { id: "worker-project-key", cwd: root } } : {})
  });
  const registry = await RootRegistry.fromConfig({
    repos,
    delegation_runner: {
      enabled: true, repos: [repoId, "other"], control_plane: { executable: controlPlane.executablePath, call_timeout_ms: callTimeoutMs }
    }
  });
  if (bindPi) {
    const written = await writeCodexTaskHandler({
      repo_id: repoId, prompt: "Check the existing edge case.", run_id: runId,
      runner: { mode: "queued", requested_runner: runner, provider: "fixture-provider", model_id: "fixture-model", thinking_level: "low" }
    }, { registry });
    expect(written).not.toHaveProperty("isError");
    expect(written.structuredContent).toMatchObject({ repo_id: repoId, run_id: runId });
  } else {
    await writeQueuedV3Run(root, runId, { repo_id: repoId, runner });
  }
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
