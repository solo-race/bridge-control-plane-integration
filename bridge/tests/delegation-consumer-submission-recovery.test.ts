import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerAttempt,
  type AgentRunnerControlPlaneState,
  type AgentRunnerEvent,
  type AgentRunnerLock,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { DelegationAttemptStore, attemptPath } from "../src/delegation/attempt-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.js";
import type { DelegationSubmissionResult, SubmittedDelegationRun } from "../src/runner/delegation-consumer-types.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer submission recovery", () => {
  test("does not turn a pending run into a second claim path", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140000Z-recover-pending";
    await writeAppServerRun(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: { reason: "recovery_requires_claim" }
    });
    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
    expect(await readCalls(fixture.callLogPath)).toEqual([]);
  });

  test("rejects a settled start attempt without a durable operation binding", async () => {
    for (const variant of ["claimed", "running"] as const) {
      const fixture = await createFixture();
      const runId = variant === "claimed"
        ? "2026-08-28T140024Z-settled-no-binding-claimed"
        : "2026-08-28T140025Z-settled-no-binding-running";
      await claimRun(fixture, runId);
      const runStore = new DelegationRunStore(fixture.root);
      let status = await readStatus(fixture.root, runId);
      if (variant === "running") {
        status = await runStore.writeStatus({
          ...status,
          status: "running",
          revision: status.revision + 1
        });
        await runStore.appendEvent({ repo_id: "fixture", run_id: runId, event_type: "started" });
      }
      await new ControlPlaneStateStore(fixture.root).create({ provider: "codex_app_server", repo_id: "fixture", run_id: runId });
      const attempt = await new DelegationAttemptStore(fixture.root).write({
        repo_id: "fixture",
        run_id: runId,
        provider: "codex_app_server",
        operation: "start",
        turn_index: 0,
        state: "settled",
        started_at: "2026-08-28T14:00:24.000Z"
      });
      const beforeStatus = await readStatus(fixture.root, runId);
      const beforeEvents = await readEvents(fixture.root, runId);
      const beforeState = await readState(fixture.root, runId);
      await makeStaleLock(fixture.root, runId);

      await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
        code: "RUNNER_INTERACTION_INVALID"
      });
      expect(await readCalls(fixture.callLogPath)).toEqual([]);
      expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
      expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
      expect(await readState(fixture.root, runId)).toEqual(beforeState);
      expect(await readAttempt(fixture.root, runId)).toEqual(attempt);
    }
  });

  test("recovers a claimed run after a crash immediately before submit", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140001Z-recover-before-submit";
    const owner = await claimRun(fixture, runId);

    const stateStore = new ControlPlaneStateStore(fixture.root);
    await stateStore.create({ provider: "codex_app_server", repo_id: "fixture", run_id: runId });
    // "Immediately before submit" means an attempt that started moments ago and
    // still has its budget: the start timestamp must survive the retry.
    const crashedAt = new Date(Date.now() - 60_000).toISOString();
    await new DelegationAttemptStore(fixture.root).beginStart("fixture", runId, crashedAt, "codex_app_server");
    const stale = await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );

    expect(recovered.operation.clientRequestId).toBe(`gpt-repo:fixture:${runId}`);
    expect(recovered.operation.operationId).toBe("operation-1");
    expect(await readAttempt(fixture.root, runId)).toMatchObject({ state: "settled", started_at: crashedAt });
    expect((await readLock(fixture.root, runId))?.lease_token).not.toBe(stale.lease_token);
    await expectOneLogicalOperation(fixture, runId);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
    expect(owner).toBeDefined();
  });

  test("recovers legacy provisional project identity without a second claim or started event", async () => {
    const fixture = await createFixture();
    const runId = "2026-09-19T140030Z-legacy-project-drift";
    await prepareLegacyInFlightRun(fixture, runId);
    await seedLegacySubmission(fixture, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );

    expect(recovered.status.status).toBe("running");
    expect(recovered.operation).toMatchObject({
      operationId: "operation-1",
      clientRequestId: `gpt-repo:fixture:${runId}`,
      projectId: "canonical-project"
    });
    expect(await readState(fixture.root, runId)).toMatchObject({
      operation_id: "operation-1",
      project_id: "canonical-project",
      last_external_status: "queued"
    });
    expect(await readAttempt(fixture.root, runId)).toMatchObject({ state: "settled" });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.at(-1)).toMatchObject({ name: "codex_preflight_project_run", args: { cwd: fixture.root } });
    const submissions = calls.filter(({ name }) => name === "codex_submit_task");
    expect(submissions.map(({ args }) => args.worker_admission)).toEqual([undefined, "existing_only"]);
    await expectOneLogicalOperation(fixture, runId);
  });

  test("keeps legacy provisional project evidence when submit fails", async () => {
    const fixture = await createFixture("submit-failure");
    const runId = "2026-09-19T140031Z-legacy-project-submit-failure";
    await prepareLegacyInFlightRun(fixture, runId);
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: true
    });

    expect(await readState(fixture.root, runId)).toMatchObject({
      operation_id: null,
      project_id: "legacy-project",
      last_external_status: null
    });
    expect(await readAttempt(fixture.root, runId)).toMatchObject({ state: "in_flight" });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("fails closed when lost-ACK recovery returns an operation from another project", async () => {
    const fixture = await createFixture("submit-lost-ack-project-mismatch");
    const runId = "2026-09-19T140032Z-legacy-project-lost-ack-conflict";
    await prepareLegacyInFlightRun(fixture, runId);
    await expect(seedLegacySubmission(fixture, runId)).rejects.toMatchObject({ code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED" });
    const beforeRetryState = await readState(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "project_identity" }
    });

    expect(await readState(fixture.root, runId)).toEqual(beforeRetryState);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
    const durable = JSON.parse(await readFile(fixture.idempotencyStatePath, "utf8")) as DurableIdempotencyState;
    expect(durable.operations).toHaveLength(1);
    expect(durable.operations[0]).toMatchObject({
      clientRequestId: `gpt-repo:fixture:${runId}`,
      projectId: "foreign-project"
    });
  });

  test("keeps a bound project's identity immutable during recovery", async () => {
    const fixture = await createFixture("status-project-mismatch");
    const runId = "2026-09-19T140033Z-bound-project-mismatch";
    await submitOnce(fixture, runId);
    const beforeState = await readState(fixture.root, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "operation_identity" }
    });

    expect(await readState(fixture.root, runId)).toEqual(beforeState);
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
  });

  test("retries a lost submit acknowledgement with the identical request id and one upstream operation", async () => {
    const fixture = await createFixture("submit-lost-ack");
    const runId = "2026-08-28T140002Z-recover-lost-ack";
    const owner = await claimRun(fixture, runId);

    await expect(owner.reconcileSubmission({ repoId: "fixture", runId })).rejects.toBeDefined();
    const crashedAttempt = await readAttempt(fixture.root, runId);
    expect(crashedAttempt).toMatchObject({ state: "in_flight" });
    const stale = await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );
    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");

    expect(submitCalls).toHaveLength(2);
    expect(submitCalls.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:fixture:${runId}`,
      `gpt-repo:fixture:${runId}`
    ]);
    expect(recovered.operation).toMatchObject({
      operationId: "operation-1",
      clientRequestId: `gpt-repo:fixture:${runId}`
    });
    expect((await readLock(fixture.root, runId))?.lease_token).not.toBe(stale.lease_token);
    await expectOneLogicalOperation(fixture, runId);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
  });

  test("reconciles the acknowledgement-to-binding crash window without a duplicate operation", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140003Z-recover-binding-write";
    await submitOnce(fixture, runId);

    const state = await readState(fixture.root, runId);
    const attempt = await readAttempt(fixture.root, runId);
    if (state === undefined || attempt === undefined) throw new Error("Expected durable submission artifacts.");
    await writeFile(
      join(fixture.root, runPaths(runId).control_plane_path),
      `${JSON.stringify({ ...state, operation_id: null, last_external_status: null })}\n`,
      "utf8"
    );
    await new DelegationAttemptStore(fixture.root).write({ ...attempt, state: "in_flight" });
    await resetToClaimed(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );

    expect(recovered.status.status).toBe("running");
    expect(recovered.operation).toMatchObject({
      operationId: "operation-1",
      clientRequestId: `gpt-repo:fixture:${runId}`
    });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(2);
    await expectOneLogicalOperation(fixture, runId);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
  });

  test("reconciles a bound operation when the running status write was interrupted", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140004Z-recover-running-status";
    await submitOnce(fixture, runId);

    await resetToClaimed(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const recovered = await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId });

    expect(recovered.status).toMatchObject({ status: "running", revision: 2 });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect((await readCalls(fixture.callLogPath)).length).toBeGreaterThan(beforeCalls.length);
    await expectOneLogicalOperation(fixture, runId);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
  });

  test("repairs a missing started event after running status was persisted", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140005Z-recover-started-event";
    await submitOnce(fixture, runId);
    const statusBefore = await readStatus(fixture.root, runId);
    await removeStartedEvent(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );

    expect(recovered.status).toEqual(statusBefore);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
    expect(recovered.operation.operationId).toBe("operation-1");
    await expectOneLogicalOperation(fixture, runId);
  });

  test("recovers a legacy running status with no Stage 4 binding", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140006Z-recover-legacy-running";
    await claimRun(fixture, runId);
    const claimed = await readStatus(fixture.root, runId);
    const store = new DelegationRunStore(fixture.root);
    await store.writeStatus({ ...claimed, status: "running", revision: 2 });
    await store.appendEvent({ repo_id: "fixture", run_id: runId, event_type: "started" });
    await makeStaleLock(fixture.root, runId);

    const recovered = requireBoundSubmission(
      await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })
    );

    expect(recovered.status).toMatchObject({ status: "running", revision: 2 });
    expect(recovered.operation.clientRequestId).toBe(`gpt-repo:fixture:${runId}`);
    expect(await readState(fixture.root, runId)).toMatchObject({ operation_id: "operation-1" });
    expect(await readAttempt(fixture.root, runId)).toMatchObject({ state: "settled" });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    await expectOneLogicalOperation(fixture, runId);
  });

  test("preserves awaiting_input during lease handoff and does not resubmit", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-28T140007Z-recover-awaiting-input";
    const owner = await submitOnce(fixture, runId);
    const waiting = await owner.observeAndMapSubmitted({ repoId: "fixture", runId });
    expect(waiting.status.status).toBe("awaiting_input");
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId });

    expect(recovered.status).toEqual(beforeStatus);
    expect((await readEvents(fixture.root, runId))).toEqual(beforeEvents);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    await expectOneLogicalOperation(fixture, runId);
  });

  test("records trusted completion once during restart reconciliation", async () => {
    const fixture = await createFixture("operation-status-completed");
    const runId = "2026-08-28T140026Z-completed-observation";
    await submitOnce(fixture, runId);
    await makeStaleLock(fixture.root, runId);
    const recovered = createConsumer(fixture);

    await recovered.reconcileSubmission({ repoId: "fixture", runId });
    const state = await readState(fixture.root, runId);
    expect(state).toMatchObject({
      operation_id: "operation-1",
      project_id: "canonical-project",
      last_external_status: "completed"
    });
    expect((await readEvents(fixture.root, runId)).some(({ event_type }) => event_type === "adapter_event")).toBe(false);

    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "completed", execution: { outcome: "completed", trusted_terminal: true }
    });
    await expect(recovered.observeAndMapSubmitted({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { reason: "terminal_status" }
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "completed")).toHaveLength(1);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
  });

  test("does not duplicate input_requested events during repeated projection", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-28T140027Z-input-events";
    const owner = await submitOnce(fixture, runId);

    const first = await owner.observeAndMapSubmitted({ repoId: "fixture", runId });
    const second = await owner.observeAndMapSubmitted({ repoId: "fixture", runId });

    expect(first.status.status).toBe("awaiting_input");
    expect(second.status.status).toBe("awaiting_input");
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_requested")).toHaveLength(1);
    expect((await readStatus(fixture.root, runId)).revision).toBe(first.status.revision);
  });

  test("rejects duplicate matching input events before mutating projection artifacts", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-28T140028Z-input-duplicate";
    const owner = await submitOnce(fixture, runId);
    const store = new DelegationRunStore(fixture.root);
    const requested = { repo_id: "fixture", run_id: runId, event_type: "input_requested", summary: "awaiting_input turn 1" } as const;
    await store.appendEvent(requested);
    await store.appendEvent(requested);
    const before = await readStatus(fixture.root, runId);
    await expect(owner.observeAndMapSubmitted({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID",
      diagnostics: { category: "lifecycle_evidence" }
    });
    expect(await readStatus(fixture.root, runId)).toEqual(before);
    expect((await new ControlPlaneStateStore(fixture.root).read("fixture", runId))?.projection).toBeUndefined();
  });

  test.each([false, true])("fails closed for awaiting_input with no durable operation binding (checkpoint: %s)", async (checkpoint) => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140008Z-recover-awaiting-input-missing";
    await claimRun(fixture, runId);
    const initialState = checkpoint ? await new ControlPlaneStateStore(fixture.root).create({
      provider: "codex_app_server", repo_id: "fixture", run_id: runId
    }) : undefined;
    const claimed = await readStatus(fixture.root, runId);
    await new DelegationRunStore(fixture.root).writeStatus({
      ...claimed,
      status: "awaiting_input",
      revision: claimed.revision + 1
    });
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_NOT_FOUND",
      diagnostics: { category: "operation_binding" }
    });
    expect((await readCalls(fixture.callLogPath))).toEqual([]);
    expect(await readState(fixture.root, runId)).toEqual(initialState);
  });

  test("recovers a legacy claimed run with no Stage 4 artifacts", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140009Z-recover-legacy-claimed";
    await claimRun(fixture, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId });

    expect(recovered.status).toMatchObject({ status: "running", revision: 2 });
    expect(await readState(fixture.root, runId)).toMatchObject({
      operation_id: "operation-1",
      project_id: "canonical-project"
    });
    expect(await readAttempt(fixture.root, runId)).toMatchObject({ state: "settled", operation: "start", turn_index: 0 });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    await expectOneLogicalOperation(fixture, runId);
  });

  test("rejects terminal states before opening the control plane", async () => {
    for (const terminalStatus of ["completed", "blocked_verification"] as const) {
      const fixture = await createFixture();
      const runId = `2026-08-28T14000${8 + (terminalStatus === "blocked_verification" ? 1 : 0)}Z-recover-terminal`;
      await claimRun(fixture, runId);
      const current = await readStatus(fixture.root, runId);
      await new DelegationRunStore(fixture.root).writeStatus({
        ...current,
        status: terminalStatus,
        completed_at: terminalStatus === "completed" ? "2026-08-28T14:00:08.000Z" : null
      });

      await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
        code: "RUNNER_POLICY_BLOCKED",
        diagnostics: { reason: "terminal_status" }
      });
      expect(await readCalls(fixture.callLogPath)).toEqual([]);
    }
  });

  test.each([
    { provider: "pi_rpc" },
    { operation: "resume" },
    { turn_index: 1 }
  ] as const)("rejects a valid but unbound start checkpoint %o before connecting", async (patch) => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140026Z-wrong-start";
    await claimRun(fixture, runId);
    const attempts = new DelegationAttemptStore(fixture.root);
    const attempt = await attempts.write({
      repo_id: "fixture", run_id: runId, provider: "codex_app_server",
      operation: "start", turn_index: 0, state: "in_flight",
      started_at: new Date().toISOString(), ...patch
    });
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_INTERACTION_INVALID"
    });
    expect(await readCalls(fixture.callLogPath)).toEqual([]);
    expect(await readAttempt(fixture.root, runId)).toEqual(attempt);
  });

  test("rejects malformed durable binding or attempt state without submitting", async () => {
    for (const malformed of ["binding", "attempt"] as const) {
      const fixture = await createFixture();
      const runId = `2026-08-28T14001${malformed === "binding" ? "0" : "1"}Z-recover-malformed-${malformed}`;
      await claimRun(fixture, runId);
      const malformedPath = malformed === "binding"
        ? runPaths(runId).control_plane_path
        : attemptPath(runId);
      await writeFile(join(fixture.root, malformedPath), "{}\n", "utf8");
      await makeStaleLock(fixture.root, runId);

      await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toBeDefined();
      expect(await readCalls(fixture.callLogPath)).toEqual([]);
    }
  });

  test("rejects exact operation identity mismatches without changing local convergence state", async () => {
    for (const scenario of [
      "status-client-request-mismatch",
      "status-project-mismatch",
      "status-operation-type-mismatch"
    ]) {
      const fixture = await createFixture(scenario);
      const runId = `2026-08-28T14002${scenario.endsWith("type-mismatch") ? "2" : scenario.endsWith("project-mismatch") ? "1" : "0"}Z-recover-identity`;
      await submitOnce(fixture, runId);
      const statusBefore = await readStatus(fixture.root, runId);
      const eventsBefore = await readEvents(fixture.root, runId);
      const stateBefore = await readState(fixture.root, runId);
      await makeStaleLock(fixture.root, runId);

      await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
        diagnostics: { category: "operation_identity" }
      });
      expect(await readStatus(fixture.root, runId)).toEqual(statusBefore);
      expect(await readEvents(fixture.root, runId)).toEqual(eventsBefore);
      expect(await readState(fixture.root, runId)).toEqual(stateBefore);
      expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    }
  });

  test("validates a partial operation binding before persisting its project identity", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140028Z-partial-binding";
    await submitOnce(fixture, runId);
    const state = await readState(fixture.root, runId);
    if (state === undefined || state.operation_id === null) throw new Error("Expected an operation binding.");
    await writeFile(
      join(fixture.root, runPaths(runId).control_plane_path),
      `${JSON.stringify({ ...state, project_id: null })}\n`,
      "utf8"
    );
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = await createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId });
    expect(recovered.status).toEqual(beforeStatus);
    expect(await readState(fixture.root, runId)).toMatchObject({
      operation_id: "operation-1",
      project_id: "canonical-project"
    });
    expect((await readEvents(fixture.root, runId))).toEqual(beforeEvents);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
  });

  test("leaves a partial binding unchanged when the exact operation project mismatches", async () => {
    const fixture = await createFixture("status-project-mismatch");
    const runId = "2026-08-28T140029Z-partial-binding-mismatch";
    await submitOnce(fixture, runId);
    const state = await readState(fixture.root, runId);
    if (state === undefined || state.operation_id === null) throw new Error("Expected an operation binding.");
    const partial = { ...state, project_id: null };
    await writeFile(
      join(fixture.root, runPaths(runId).control_plane_path),
      `${JSON.stringify(partial)}\n`,
      "utf8"
    );
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    await expect(createConsumer(fixture).reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "operation_identity" }
    });
    expect(await readState(fixture.root, runId)).toEqual(partial);
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
  });

  test("repeated reconciliation preserves one started event and lifecycle revision", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140023Z-recover-repeat";
    await submitOnce(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    await makeStaleLock(fixture.root, runId);

    const recovered = createConsumer(fixture);
    await recovered.reconcileSubmission({ repoId: "fixture", runId });
    const afterFirstStatus = await readStatus(fixture.root, runId);
    const afterFirstEvents = await readEvents(fixture.root, runId);
    await recovered.reconcileSubmission({ repoId: "fixture", runId });
    const afterSecondStatus = await readStatus(fixture.root, runId);
    const afterSecondEvents = await readEvents(fixture.root, runId);

    expect(afterFirstStatus).toEqual(beforeStatus);
    expect(afterSecondStatus).toEqual(beforeStatus);
    expect(afterFirstEvents).toEqual(beforeEvents);
    expect(afterSecondEvents).toEqual(beforeEvents);
    expect(afterSecondEvents.filter(({ event_type }) => event_type === "started")).toHaveLength(1);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    await expectOneLogicalOperation(fixture, runId);
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
  idempotencyStatePath: string;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

type DurableIdempotencyState = {
  schema_version: 1;
  operation_sequence: number;
  lost_ack_emitted: boolean;
  operations: Array<{
    operationId: string;
    clientRequestId: string;
    operationType: string;
    projectId: string | null;
  }>;
};

async function createFixture(scenario = "valid"): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-recovery-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Recovery fixture", root, writes: runnerWrites }]
  });
  const executable = await createFakeExecutable(tempRoot, scenario);
  return { root, registry, ...executable };
}

function createConsumer(fixture: Fixture): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.executablePath,
      callTimeoutMs: 5_000
    }
  });
  consumers.push(consumer);
  return consumer;
}

async function writeAppServerRun(root: string, runId: string) {
  return writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
}

async function claimRun(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  await writeAppServerRun(fixture.root, runId);
  const consumer = createConsumer(fixture);
  await consumer.claim({ repoId: "fixture", runId });
  return consumer;
}

async function prepareLegacyInFlightRun(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  const owner = await claimRun(fixture, runId);
  await new ControlPlaneStateStore(fixture.root).create({
    provider: "codex_app_server",
    repo_id: "fixture",
    run_id: runId,
    project_id: "legacy-project"
  });
  await new DelegationAttemptStore(fixture.root).beginStart(
    "fixture",
    runId,
    "2026-09-19T14:00:00.000Z",
    "codex_app_server"
  );
  return owner;
}

// A legacy target checkpoint alone is not proof that an operation exists.
// Persist the old client's submit, without binding it in the Runner.
async function seedLegacySubmission(fixture: Fixture, runId: string) {
  const adapter = new CodexControlPlaneAdapter({
    executablePath: fixture.executablePath, runner: "codex_app_server", repository: { repoId: "fixture", root: fixture.root }
  });
  try {
    await adapter.connect();
    await adapter.submit(runId);
  } finally {
    await adapter.close();
  }
}

async function submitOnce(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  const consumer = await claimRun(fixture, runId);
  await consumer.submitClaimed({ repoId: "fixture", runId });
  return consumer;
}

async function createFakeExecutable(
  directory: string,
  scenario: string
): Promise<{
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
  idempotencyStatePath: string;
}> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  const idempotencyStatePath = join(directory, `fake-control-plane-${scenario}.idempotency.json`);
  if (process.platform === "win32") {
    const executablePath = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      `set "FAKE_CONTROL_PLANE_SCENARIO=${scenario}"`,
      `set "FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}"`,
      `set "FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}"`,
      `set "FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${idempotencyStatePath}"`,
      `set "CODEX_MCP_EXECUTION_MODE=client"`,
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, launchLogPath, callLogPath, idempotencyStatePath };
  }

  const executablePath = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `FAKE_CONTROL_PLANE_SCENARIO=${shellQuote(scenario)} FAKE_CONTROL_PLANE_LAUNCH_LOG=${shellQuote(launchLogPath)} FAKE_CONTROL_PLANE_CALL_LOG=${shellQuote(callLogPath)} FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${shellQuote(idempotencyStatePath)} CODEX_MCP_EXECUTION_MODE=client exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, launchLogPath, callLogPath, idempotencyStatePath };
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
}

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return AgentRunnerStatusSchema.parse(status);
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function readState(root: string, runId: string): Promise<AgentRunnerControlPlaneState | undefined> {
  return new ControlPlaneStateStore(root).read("fixture", runId);
}

async function readAttempt(root: string, runId: string): Promise<AgentRunnerAttempt | undefined> {
  return new DelegationAttemptStore(root).read("fixture", runId);
}

/**
 * Recovery scenarios in this file all reconcile an already bound submission.
 * The pre-submit stop - a recorded intent closing a run that provably never
 * reached upstream - is a different outcome and must fail loudly here.
 */
function requireBoundSubmission(result: DelegationSubmissionResult): SubmittedDelegationRun {
  if ("submissionStopReason" in result) {
    throw new Error(
      `Expected a bound submission result, but the run was closed pre-submit (${result.submissionStopReason}).`
    );
  }
  return result;
}

async function readLock(root: string, runId: string): Promise<AgentRunnerLock | undefined> {
  const raw = await readOptional(join(root, runPaths(runId).lock_path));
  return raw === undefined ? undefined : AgentRunnerLockSchema.parse(JSON.parse(raw));
}

async function makeStaleLock(root: string, runId: string): Promise<AgentRunnerLock> {
  const existing = await readLock(root, runId);
  if (existing === undefined) throw new Error(`Missing lock for ${runId}.`);
  const stale = AgentRunnerLockSchema.parse({
    ...existing,
    owner_id: "crashed-recovery-owner",
    lease_token: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
    acquired_at: "2020-01-01T00:00:00.000Z",
    updated_at: "2020-01-01T00:00:00.000Z"
  });
  await writeFile(join(root, runPaths(runId).lock_path), `${JSON.stringify(stale)}\n`, "utf8");
  return stale;
}

async function resetToClaimed(root: string, runId: string): Promise<void> {
  const status = await readStatus(root, runId);
  await new DelegationRunStore(root).writeStatus({
    ...status,
    status: "claimed",
    revision: 1,
    completed_at: null
  });
  const events = await readEvents(root, runId);
  await writeEvents(root, runId, events.filter(({ event_type }) => event_type === "claimed"));
}

async function removeStartedEvent(root: string, runId: string): Promise<void> {
  const events = await readEvents(root, runId);
  await writeEvents(root, runId, events.filter(({ event_type }) => event_type !== "started"));
}

async function writeEvents(root: string, runId: string, events: AgentRunnerEvent[]): Promise<void> {
  await writeFile(
    join(root, runPaths(runId).events_path),
    events.length === 0 ? "" : `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8"
  );
}

async function expectOneLogicalOperation(fixture: Fixture, runId: string): Promise<void> {
  const durable = JSON.parse(await readFile(fixture.idempotencyStatePath, "utf8")) as DurableIdempotencyState;
  expect(durable.schema_version).toBe(1);
  expect(durable.operation_sequence).toBe(1);
  expect(durable.operations).toHaveLength(1);
  expect(durable.operations[0]).toMatchObject({
    operationId: "operation-1",
    clientRequestId: `gpt-repo:fixture:${runId}`,
    operationType: "start_chat",
    projectId: "canonical-project"
  });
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
  // eslint-disable-next-line no-useless-escape
  return `'${value.replaceAll("'", `\'"'\'`)}'`;
}
