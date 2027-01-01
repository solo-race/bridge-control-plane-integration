import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer polling", () => {
  test("settles a bound permission refusal without claiming a turn started or leaking RPC text", async () => {
    const fixture = await createFixture("observation-setup-denied");
    const runId = "2026-12-20T120000Z-setup-denied";
    const input = { repoId: "fixture", runId };
    await writeQueuedV3Run(fixture.root, runId, { sandbox: "danger-full-access" });
    const consumer = createConsumer(fixture);
    await consumer.claim(input);
    await consumer.submitClaimed(input);
    const before = await readCalls(fixture.callLogPath);
    const observed = await pollSubmitted(consumer, runId);
    expect(observed).toMatchObject({
      stopReason: "failed", observations: 1, operation: { turnId: null },
      status: { status: "failed", execution: { trusted_terminal: true, outcome: "failed", report: null } }
    });
    expectPollCalls(await readCalls(fixture.callLogPath), before.length, 1);
    const service = new AgentRunsService(fixture.root, new PathSandbox(fixture.root));
    const { run } = await service.read({ repo_id: "fixture", run_id: runId });
    expect(run?.events.at(-1)?.summary).toBe("control_plane_status=failed: CODEX_PERMISSION_DENIED sandbox");
    expect(run?.control_plane).toMatchObject({
      activity: "settled", timing: { turnStartedAt: null, turnCompletedAt: null },
      reconciliationState: { trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection",
        preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox" } },
      runtimePolicy: {
        requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access",
        appliedSandbox: "read-only", appliedSource: "thread/start"
      }
    });
    expect(JSON.stringify(run)).not.toContain("private");
  });

  test.each([
    ["observation-late-trusted", "pollSubmitted", 2],
    ["observation-late-trusted", "observeAndMapSubmitted", 2],
    ["observation-late-untrusted", "pollSubmitted", 3]
  ] as const)("charges a late %s report via %s through the last authoritative endpoint", async (scenario, method, hours) => {
    const fixture = await createFixture(scenario);
    const runId = "2026-12-20T100000Z-late-poll";
    const hour = 3_600_000;
    const now = () => new Date("2026-12-20T13:00:00Z");
    const { consumer } = await prepareSubmitted(fixture, runId, 4 * hour, now);
    const store = new DelegationAttemptStore(fixture.root);
    await store.write({
      ...(await store.read("fixture", runId))!, started_at: "2026-12-20T10:00:00.000Z",
      runtime_active_ms: hour, runtime_active_at: "2026-12-20T11:00:00.000Z"
    });
    await consumer[method]({ repoId: "fixture", runId });
    const service = new AgentRunsService(fixture.root, new PathSandbox(fixture.root), { now });
    const detail = await service.read({ repo_id: "fixture", run_id: runId });
    expect(detail.run?.runtime).toMatchObject({ active_runtime_ms: hours * hour, remaining_runtime_ms: (4 - hours) * hour });
    const expected = {
      createdAt: "2026-12-20T10:00:01Z", dispatchedAt: "2026-12-20T10:06:00Z", completedAt: "2026-12-20T12:01:00Z",
      turnStartedAt: "2026-12-20T10:07:00Z",
      turnCompletedAt: scenario === "observation-late-trusted" ? "2026-12-20T12:00:00.000000+00:00" : null
    };
    expect(detail.run?.control_plane?.timing).toEqual(expected);
    expect((await service.read({ repo_id: "fixture" })).runs?.[0]?.control_plane?.timing).toEqual(expected);
    expect(JSON.stringify(detail)).not.toContain("private upstream detail");
  }, 30_000);

  test("retains 11h48m accrued before a terminal poll in both public projections", async () => {
    const fixture = await createFixture("operation-status-failed");
    const runId = "2026-12-20T120000Z-long-run";
    const duration = (11 * 60 + 48) * 60_000;
    let clock = Date.parse("2026-12-20T12:00:00Z");
    const { consumer } = await prepareSubmitted(fixture, runId, undefined, () => new Date(clock));
    const attempts = new DelegationAttemptStore(fixture.root);
    const submitted = (await attempts.read("fixture", runId))!;
    const start = Date.parse(submitted.started_at);
    expect(start).toBe(clock);
    expect((await readEvents(fixture.root, runId)).map((event) => Date.parse(event.timestamp))).toEqual([clock, clock]);
    await attempts.write({ ...submitted, updated_at: new Date(start + 516).toISOString() });
    clock = start + duration;
    expect((await pollSubmitted(consumer, runId)).stopReason).toBe("failed");
    expect(await attempts.read("fixture", runId)).toMatchObject({ runtime_active_ms: duration });
    const service = new AgentRunsService(fixture.root, new PathSandbox(fixture.root), {
      now: () => new Date(clock + 86_400_000)
    });
    const detail = await service.read({ repo_id: "fixture", run_id: runId });
    const list = await service.read({ repo_id: "fixture" });
    expect(detail.run?.completed_at).toBe(new Date(clock).toISOString());
    expect(detail.run?.events.at(-1)?.timestamp).toBe(detail.run?.completed_at);
    expect(detail.run?.runtime).toMatchObject({ active_runtime_ms: duration, remaining_runtime_ms: null });
    expect(list.runs?.[0]?.runtime).toEqual(detail.run?.runtime);
  });

  test("persists changing observations even when the external status stays running", async () => {
    const fixture = await createFixture("observation-progress");
    const runId = "2026-12-20T120000Z-observation";
    const input = { repoId: "fixture", runId };
    const { consumer } = await prepareSubmitted(fixture, runId);
    const store = new ControlPlaneStateStore(fixture.root);
    const read = () => store.read(input.repoId, runId);
    expect(await read()).toMatchObject({
      observation_revision: 1,
      observation: { executionObservation: { stage: "waiting_for_model" } }
    });
    await consumer.pollSubmitted(input);
    const snapshot = await read();
    expect(snapshot).toMatchObject({
      last_external_status: "running", observation_revision: 2,
      observation: { executionObservation: { stage: "executing_tool" }, reconciliationState: { trustedTerminal: false } }
    });
    expect(snapshot?.observation?.executionObservation).not.toHaveProperty("rawCommand");
    await consumer.pollSubmitted(input);
    expect(await read()).toEqual(snapshot);
    await expect(consumer.pollSubmitted(input)).rejects.toMatchObject({ retryable: true });
    expect(await read()).toMatchObject({
      observation_revision: 3,
      observation: { ...snapshot?.observation, communicationFailureAt: expect.any(String) }
    });
    await consumer.close();
    await createConsumer(fixture).reconcileSubmission(input);
    const recovered = await read();
    expect(recovered).toMatchObject({
      last_external_status: "running", observation_revision: 4,
      observation: { ...snapshot?.observation, interruptState: { acknowledgedAt: expect.any(String) } }
    });
    expect(recovered?.observation).not.toHaveProperty("communicationFailureAt");
  }, 30_000);

  test("polls queued -> running -> completed with one adapter launch and three observations", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160000Z-poll-completed";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);
    const beforeLaunches = await readLaunches(fixture.launchLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    expect(polled.operation).toMatchObject({
      operationId: "operation-1",
      clientRequestId: `gpt-repo:fixture:${runId}`,
      status: "completed",
      operationType: "start_chat",
      projectId: "canonical-project"
    });
    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.observations).toBe(3);
    expect(polled.status.status).toBe("completed");
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "completed",
      revision: JSON.parse(beforeLifecycle.status!).revision + 1,
      completed_at: expect.any(String)
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "completed"
    ]);
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "completed"))
      .toHaveLength(1);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toMatchObject({
      events: expect.not.stringMatching(/operation-|gpt-repo:fixture:|canonical-project|thread-|turn-|workflow-/)
    });
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 3);
    expect((await readLaunches(fixture.launchLogPath)).slice(beforeLaunches.length)).toHaveLength(1);
  });

  test("continues polling when control-plane health is degraded", async () => {
    const fixture = await createFixture("degraded-health", {
      statusSequence: ["running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160010Z-poll-degraded-health";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.observations).toBe(2);
    expect(polled.status.status).toBe("completed");
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
  });

  test("rejects broken health before observing a submitted operation", async () => {
    const fixture = await createFixture("broken-health-after-submit", {
      statusSequence: ["running"]
    });
    const runId = "2026-08-28T160011Z-poll-broken-health";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    await expect(pollSubmitted(prepared.consumer, runId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      diagnostics: { category: "health" }
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.slice(beforeCalls.length).map(({ name }) => name)).toEqual(["codex_health_summary"]);
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
  });

  test("maps queued -> waiting_for_user_input to awaiting_input without interactions", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "waiting_for_user_input"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160001Z-poll-input";
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    const after = await readStatus(fixture.root, runId);
    expect(polled.operation.status).toBe("waiting_for_user_input");
    expect(polled.stopReason).toBe("awaiting_input");
    expect(polled.observations).toBe(2);
    expect(after).toMatchObject({
      status: "awaiting_input",
      revision: before.revision + 1,
      completed_at: null
    });
    expectPreservedStatusFields(after, before);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "input_requested"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2, 1);
  });

  test("maps starting_thread -> failed with a terminal timestamp", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["starting_thread", "failed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160002Z-poll-failed";
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    const after = await readStatus(fixture.root, runId);
    expect(polled.operation.status).toBe("failed");
    expect(polled.stopReason).toBe("failed");
    expect(polled.observations).toBe(2);
    expect(after.status).toBe("failed");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.completed_at).not.toBeNull();
    expectPreservedStatusFields(after, before);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "failed"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test("maps running -> canceled without result verification", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running", "canceled"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160003Z-poll-canceled";
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    const after = await readStatus(fixture.root, runId);
    expect(polled.operation.status).toBe("canceled");
    expect(polled.stopReason).toBe("interrupted");
    expect(polled.observations).toBe(2);
    expect(after.status).toBe("interrupted");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.completed_at).not.toBeNull();
    expectPreservedStatusFields(after, before);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "interrupted"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test("stops after one status when pollRecommended is false", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "completed"],
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160004Z-poll-stop";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    expect(polled.operation.status).toBe("queued");
    expect(polled.stopReason).toBe("poll_not_recommended");
    expect(polled.observations).toBe(1);
    expect(polled.status.status).toBe("running");
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 1);
  });

  test("checks for fresh terminal evidence at the budget instead of cancelling before a delayed poll", async () => {
    const maxRuntimeMs = 10_000;
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "completed"],
      recommendedPollAfterSeconds: 60
    });
    const runId = "2026-08-28T160005Z-poll-budget";
    let clock: number | undefined;
    const prepared = await prepareSubmitted(fixture, runId, maxRuntimeMs, () => new Date(clock ?? Date.now()));
    const attempt = await new DelegationAttemptStore(fixture.root).read("fixture", runId);
    if (attempt === undefined) throw new Error("Expected an active attempt.");
    const deadlineMs = Date.parse(attempt.started_at) + maxRuntimeMs;
    clock = deadlineMs - 50;
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await prepared.consumer.pollSubmitted({ repoId: "fixture", runId }, {
      onIdle: async () => { clock = deadlineMs; }
    });

    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.observations).toBe(2);
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "completed", revision: JSON.parse(beforeLifecycle.status!).revision + 1,
      execution: { outcome: "completed" }
    });
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
    expect((await readCalls(fixture.callLogPath)).some(({ name }) => name === "codex_interrupt_turn")).toBe(false);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
    expect((await readEvents(fixture.root, runId)).some(({ event_type }) => event_type === "timed_out")).toBe(false);
  });

  test("honors a positive recommended delay before the next status", async () => {
    const maxRuntimeMs = 10_000;
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "completed"],
      recommendedPollAfterSeconds: 1
    });
    const runId = "2026-08-28T160006Z-poll-delay";
    const prepared = await prepareSubmitted(fixture, runId, maxRuntimeMs);
    await resetStartedAt(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const pollStartedAt = Date.now();
    const polled = await pollSubmitted(prepared.consumer, runId);
    const elapsedMs = Date.now() - pollStartedAt;

    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.observations).toBe(2);
    expect(elapsedMs).toBeGreaterThanOrEqual(700);
    expect(elapsedMs).toBeLessThan(maxRuntimeMs);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "completed"
    ]);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
  });

  test("rejects a later operation identity mismatch without lifecycle mutation", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running", "completed"],
      statusResponseSequence: ["valid", "client_request_mismatch"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160007Z-poll-identity";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    await expect(pollSubmitted(prepared.consumer, runId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "operation_identity" }
    });

    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toMatchObject({
      last_external_status: "running"
    });
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
  });

  test("rejects a later schema-invalid status without mapping or a third poll", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running", "completed"],
      statusResponseSequence: ["valid", "missing_operation_id"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160008Z-poll-schema";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    await expect(pollSubmitted(prepared.consumer, runId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "schema" }
    });

    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toMatchObject({
      last_external_status: "running"
    });
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2);
  });

  test("stops at waiting_for_user_input before observing a later completion", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "waiting_for_user_input", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-28T160009Z-poll-stop-after-input";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const polled = await pollSubmitted(prepared.consumer, runId);

    expect(polled.operation.status).toBe("waiting_for_user_input");
    expect(polled.stopReason).toBe("awaiting_input");
    expect(polled.observations).toBe(2);
    const afterStatus = await readStatus(fixture.root, runId);
    expect(afterStatus).toMatchObject({
      status: "awaiting_input",
      revision: beforeStatus.revision + 1,
      completed_at: null
    });
    expectPreservedStatusFields(afterStatus, beforeStatus);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "input_requested"
    ]);
    expect((await readEvents(fixture.root, runId)).some(({ event_type }) => event_type === "completed")).toBe(false);
    const afterLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    expect(JSON.parse(afterLifecycle.lock!).lease_token).toBe(JSON.parse(beforeLifecycle.lock!).lease_token);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 2, 1);
  });

  test("preserves artifact authority for completed and failed observations", async () => {
    const terminalCases = [
      { suffix: "completed", status: "completed" as const },
      { suffix: "failed", status: "failed" as const }
    ];

    for (const [index, terminalCase] of terminalCases.entries()) {
      const fixture = await createFixture("valid", {
        statusSequence: [terminalCase.status],
        recommendedPollAfterSeconds: 0
      });
      const runId = `2026-08-28T16001${index}Z-poll-authority-${terminalCase.suffix}`;
      const prepared = await prepareSubmitted(fixture, runId);
      const beforeStatus = await readStatus(fixture.root, runId);
      const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
      const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
      const beforeCalls = await readCalls(fixture.callLogPath);

      const polled = await pollSubmitted(prepared.consumer, runId);

      const afterStatus = await readStatus(fixture.root, runId);
      const afterLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
      expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
      expect(JSON.parse(afterLifecycle.lock!).lease_token).toBe(JSON.parse(beforeLifecycle.lock!).lease_token);
      expect(JSON.stringify(afterLifecycle)).not.toMatch(/operation-|gpt-repo:fixture:|canonical-project|thread-|turn-|workflow-/);
      expectPollCalls(await readCalls(fixture.callLogPath), beforeCalls.length, 1);

      if (terminalCase.status === "completed") {
        expect(polled.stopReason).toBe("completed_observed");
        expect(afterStatus).toMatchObject({ status: "completed", revision: beforeStatus.revision + 1, execution: { outcome: "completed" } });
        expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
          "claimed",
          "started",
          "completed"
        ]);
      } else {
        expect(polled.stopReason).toBe("failed");
        expect(afterStatus).toMatchObject({
          status: "failed",
          revision: beforeStatus.revision + 1
        });
        expect(afterStatus.completed_at).not.toBeNull();
        expectPreservedStatusFields(afterStatus, beforeStatus);
        expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
          "claimed",
          "started",
          "failed"
        ]);
      }
    }
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
};

type PreparedRun = {
  fixture: Fixture;
  consumer: DelegationConsumer;
};

type FakeExecutableOptions = {
  statusSequence?: string[];
  statusResponseSequence?: string[];
  pollRecommended?: boolean;
  recommendedPollAfterSeconds?: number;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

type PollingResult = {
  operation: {
    operationId: string;
    clientRequestId: string;
    status: string;
    operationType: string;
    projectId: string | null;
  };
  status: AgentRunnerStatus;
  stopReason: string;
  observations: number;
};

async function createFixture(scenario = "valid", options: FakeExecutableOptions = {}): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-poll-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Polling fixture", root, writes: runnerWrites }]
  });
  const executable = await createFakeExecutable(tempRoot, scenario, options);
  return { root, registry, ...executable };
}

function createConsumer(fixture: Fixture, now?: () => Date): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.executablePath,
      callTimeoutMs: 5_000
    },
    now
  });
  consumers.push(consumer);
  return consumer;
}

async function prepareSubmitted(
  fixture: Fixture,
  runId: string,
  maxRuntimeMs?: number,
  now?: () => Date
): Promise<PreparedRun> {
  const manifest = await writeQueuedV3Run(fixture.root, runId, {
    runner: "codex_app_server",
    ...(maxRuntimeMs === undefined ? {} : { max_runtime_ms: maxRuntimeMs })
  });
  await writeFile(join(fixture.root, manifest.result_json_path), "RESULT fixture bytes, intentionally not parsed\n", "utf8");
  const consumer = createConsumer(fixture, now);
  await consumer.claim({ repoId: "fixture", runId });
  await consumer.submitClaimed({ repoId: "fixture", runId });
  return { fixture, consumer };
}

async function pollSubmitted(consumer: DelegationConsumer, runId: string): Promise<PollingResult> {
  const polling = consumer as DelegationConsumer & {
    pollSubmitted(input: { repoId: string; runId: string }): Promise<PollingResult>;
  };
  return polling.pollSubmitted({ repoId: "fixture", runId });
}

async function createFakeExecutable(
  directory: string,
  scenario: string,
  options: FakeExecutableOptions
): Promise<{ executablePath: string; launchLogPath: string; callLogPath: string }> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  const env = [
    `FAKE_CONTROL_PLANE_SCENARIO=${scenario}`,
    `FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}`,
    `FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}`,
    ...(options.statusSequence === undefined ? [] : [
      `FAKE_CONTROL_PLANE_STATUS_SEQUENCE=${options.statusSequence.join(",")}`
    ]),
    ...(options.statusResponseSequence === undefined ? [] : [
      `FAKE_CONTROL_PLANE_STATUS_RESPONSE_SEQUENCE=${options.statusResponseSequence.join(",")}`
    ]),
    ...(options.pollRecommended === undefined ? [] : [
      `FAKE_CONTROL_PLANE_POLL_RECOMMENDED=${String(options.pollRecommended)}`
    ]),
    ...(options.recommendedPollAfterSeconds === undefined ? [] : [
      `FAKE_CONTROL_PLANE_RECOMMENDED_POLL_AFTER_SECONDS=${String(options.recommendedPollAfterSeconds)}`
    ])
  ];
  if (process.platform === "win32") {
    const executablePath = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      ...env.map((entry) => {
        const separator = entry.indexOf("=");
        return `set "${entry.slice(0, separator)}=${entry.slice(separator + 1)}"`;
      }),
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, launchLogPath, callLogPath };
  }

  const executablePath = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `${env.map((entry) => {
      const separator = entry.indexOf("=");
      return `${entry.slice(0, separator)}=${shellQuote(entry.slice(separator + 1))}`;
    }).join(" ")} exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, launchLogPath, callLogPath };
}

function expectPollCalls(calls: CallLogEntry[], beforeCount: number, statusCount: number, pendingCount = 0): void {
  const observed = calls.slice(beforeCount);
  expect(observed.map(({ name }) => name)).toEqual([
    "codex_health_summary",
    ...Array.from({ length: statusCount }, () => "codex_get_operation_status"),
    ...Array.from({ length: pendingCount }, () => "codex_list_pending_interactions")
  ]);
  expect(observed.some(({ name }) => name === "codex_preflight_project_run")).toBe(false);
  expect(observed.some(({ name }) => name === "codex_submit_task")).toBe(false);
  if (pendingCount === 0) expectNoInteractionCalls(observed);
}

function expectNoInteractionCalls(calls: CallLogEntry[]): void {
  expect(calls.some(({ name }) => name === "codex_list_pending_interactions")).toBe(false);
  expect(calls.some(({ name }) => name === "codex_answer_pending_interaction")).toBe(false);
  expect(calls.some(({ name }) => name === "codex_interrupt_turn")).toBe(false);
}

function expectPreservedStatusFields(after: AgentRunnerStatus, before: AgentRunnerStatus): void {
  expect(after).toMatchObject({
    schema_version: before.schema_version,
    manifest_version: before.manifest_version,
    repo_id: before.repo_id,
    run_id: before.run_id,
    runner: before.runner,
    started_at: before.started_at,
    prompt_path: before.prompt_path,
    result_json_path: before.result_json_path,
    result_found: before.result_found,
    head_before: after.execution ? expect.any(String) : before.head_before,
    head_after: after.execution ? after.head_before : before.head_after,
    worktree_fingerprint_before: after.execution ? expect.any(String) : before.worktree_fingerprint_before,
    worktree_fingerprint_after: after.execution ? after.worktree_fingerprint_before : before.worktree_fingerprint_after,
    changed_paths: before.changed_paths,
    warnings: before.warnings
  });
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
}

async function readLaunches(path: string): Promise<string[]> {
  const raw = await readOptional(path);
  return raw === undefined ? [] : raw.split(/\r?\n/).filter(Boolean);
}

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return AgentRunnerStatusSchema.parse(status);
}

async function resetStartedAt(root: string, runId: string): Promise<void> {
  const store = new DelegationRunStore(root);
  const status = await readStatus(root, runId);
  await store.writeStatus({ ...status, started_at: new Date().toISOString() });
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function snapshotLifecycleArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = runPaths(runId);
  const lock = await readOptional(join(root, paths.lock_path));
  return {
    // Persisting upstream observations may refresh the lease, but must not replace ownership.
    lock: lock === undefined ? undefined
      : JSON.stringify({ ...AgentRunnerLockSchema.parse(JSON.parse(lock)), updated_at: undefined }),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path))
  };
}

async function snapshotTaskArtifacts(root: string, runId: string): Promise<{
  prompt: Buffer;
  manifest: Buffer;
  resultJson: Buffer;
}> {
  const paths = codexRunPaths(runId);
  return {
    prompt: await readFile(join(root, paths.promptPath)),
    manifest: await readFile(join(root, paths.manifestPath)),
    resultJson: await readFile(join(root, paths.resultJsonPath))
  };
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "ENOENT";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `"'"'`)}'`;
}
