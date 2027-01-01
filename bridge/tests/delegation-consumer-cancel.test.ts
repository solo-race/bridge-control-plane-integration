import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { AnswerDeliveryStore } from "../src/delegation/answer-delivery-store.js";
import { DelegationAttemptStore, attemptPath } from "../src/delegation/attempt-store.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import {
  CANCEL_UNRESOLVED_WARNING,
  CancelIntentStore,
  MAX_INTERRUPT_ATTEMPTS,
  cancelIntentPath,
  type CancelIntentReason
} from "../src/delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationFailureStore } from "../src/delegation/failure-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.js";
import { progressAdmittedRun } from "../src/runner/runner-progress.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  createFakeControlPlane,
  type FakeControlPlane,
  type FakeControlPlaneCall,
  type FakeControlPlaneOptions
} from "./fixtures/fake-control-plane-executable.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const REPO_ID = "fixture";
/** The clock every recorded stop intent in this file is written with. */
const INTENT_CLOCK = "2026-09-16T10:00:00.000Z";
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map(async (consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer stop delivery", () => {
  test("does not turn failure to persist an interrupt acknowledgement into a remote rejection", async () => {
    const fixture = await createFixture({ statusSequence: ["running"], pollRecommended: false });
    const runId = runIdFor("bound", "ack-write");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");
    const failure = Object.assign(new Error("Cannot persist acknowledgement"), { code: "ENOSPC" });
    const write = vi.spyOn(CancelIntentStore.prototype, "markAcknowledged").mockRejectedValueOnce(failure);
    try {
      await expect(consumer.reconcileSubmission({ repoId: REPO_ID, runId })).rejects.toBe(failure);
      expect(await interruptCalls(fixture)).toHaveLength(1);
      expect(await readIntent(fixture.root, runId)).toMatchObject({ state: "requested", interrupt_attempts: 1 });
    } finally {
      write.mockRestore();
    }
  });

  test("does not move a bound cancellation onto a different operation", async () => {
    const fixture = await createFixture({ statusSequence: ["running"], pollRecommended: false });
    const runId = runIdFor("bound", "wrong-operation");
    const consumer = await prepareBoundRun(fixture, runId);
    await new CancelIntentStore(fixture.root).requestCancel({
      repoId: REPO_ID, runId, operationId: "another-operation", reason: "cancel_requested"
    });
    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });
    expect(polled.warnings).toContain(CANCEL_UNRESOLVED_WARNING);
    expect(polled.status.status).toBe("running");
    expect(await interruptCalls(fixture)).toEqual([]);
    expect(await readIntent(fixture.root, runId)).toMatchObject({ state: "unresolved", interrupt_attempts: 0 });
  });

  test.each(["waiting_for_approval", "waiting_for_user_input", "running"])(
    "delivers a cancellation before a %s no-poll boundary, without answering", async (status) => {
      const fixture = await createFixture({ statusSequence: [status], pollRecommended: false });
      const runId = runIdFor("bound", status);
      const consumer = await prepareBoundRun(fixture, runId);
      await recordStopIntent(fixture, runId, "cancel_requested");
      const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });
      expect(polled.stopReason).toBe("poll_not_recommended");
      expect(polled.status.status).toBe("running");
      expect((await fixture.controlPlane.readCalls()).map(({ name }) => name).slice(-2))
        .toEqual(["codex_get_operation_status", "codex_interrupt_turn"]);
      expect(await readIntent(fixture.root, runId)).toMatchObject({ state: "acked", interrupt_attempts: 1 });
      expect(await new DelegationInteractionStore(fixture.root).readQuestion(REPO_ID, runId, 1)).toBeUndefined();
    }
  );

  test("a new stop during a long poll wakes the owner to recheck identity and interrupt", async () => {
    const fixture = await createFixture({
      statusSequence: ["running", "waiting_for_approval", "interrupted"], recommendedPollAfterSeconds: 60
    });
    const runId = runIdFor("bound", "while-idle");
    const consumer = await prepareBoundRun(fixture, runId);
    let requested = false;
    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId }, {
      onIdle: async () => {
        if (!requested) await recordStopIntent(fixture, runId, "cancel_requested");
        requested = true;
      }
    });
    expect(polled.status.status).toBe("interrupted");
    expect((await fixture.controlPlane.readCalls()).map(({ name }) => name).slice(-4)).toEqual([
      "codex_get_operation_status", "codex_get_operation_status", "codex_interrupt_turn", "codex_get_operation_status"
    ]);
  }, 15_000);

  test.each([
    ["cancel_requested", "interrupted"],
    ["runtime_budget_exhausted", "timed_out"]
  ] as const)(
    "delivers one interrupt for a %s intent and records %s from upstream evidence",
    async (reason, expectedStatus) => {
      const fixture = await createFixture({
        statusSequence: ["running", "interrupted"],
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("bound", reason);
      const consumer = await prepareBoundRun(fixture, runId);
      await recordStopIntent(fixture, runId, reason);
      const before = await readStatus(fixture.root, runId);

      const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

      expect(polled.stopReason).toBe(expectedStatus);
      expect(polled.status.status).toBe(expectedStatus);
      const after = await readStatus(fixture.root, runId);
      expect(after.status).toBe(expectedStatus);
      expect(after.revision).toBe(before.revision + 1);
      expect(after.completed_at).not.toBeNull();
      expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
        "claimed",
        "started",
        expectedStatus
      ]);
      // One interrupt, targeted at the run's bound operation and nothing else,
      // and the delivered stop is acknowledged with its command identity.
      const interrupts = await interruptCalls(fixture);
      expect(interrupts).toHaveLength(1);
      expect(interrupts[0]?.args).toEqual({ operation_id: "operation-1" });
      const intent = await readIntent(fixture.root, runId);
      expect(intent).toMatchObject({
        schema_version: 1,
        state: "acked",
        reason,
        requested_at: INTENT_CLOCK,
        operation_id: "operation-1",
        command_id: "cmd-codex_interrupt_turn",
        interrupt_attempts: 1
      });
      expect(intent?.acknowledged_at).toEqual(expect.any(String));
      expect(Date.parse(intent!.updated_at)).toBeGreaterThanOrEqual(Date.parse(INTENT_CLOCK));
      expect(await fixture.controlPlane.readLaunches()).toHaveLength(2);
    }
  );

  test("keeps a run observed after a completed acknowledgement", async () => {
    const fixture = await createFixture({
      interruptAckStatus: "completed",
      statusSequence: ["running"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "ack-completed");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");
    const controller = new AbortController();
    let idleCalls = 0;

    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId }, {
      signal: controller.signal,
      onIdle: async () => {
        idleCalls += 1;
        // The upstream turn is still running: stop the bounded poll itself so
        // the assertion is about the acknowledgement, not about the wait.
        if (idleCalls >= 2) controller.abort();
      }
    });

    expect(polled.stopReason).toBe("stop_requested");
    expect(polled.status.status).toBe("running");
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "running",
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
    expect(await interruptCalls(fixture)).toHaveLength(1);
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "acked",
      command_id: "cmd-codex_interrupt_turn",
      interrupt_attempts: 1
    });
  });

  // Every failed-delivery shape spends the same bounded budget: no result at
  // all (`no-ack`), an upstream rejection (`unsupported`), or a timeout.
  test.each(["no-ack", "unsupported", "timeout"] as const)(
    "bounds a %s interrupt without claiming a terminal",
    async (interruptMode) => {
      const fixture = await createFixture({
        interruptMode,
        statusSequence: ["running", "running", "running", "running", "completed"],
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("bound", interruptMode);
      const consumer = await prepareBoundRun(fixture, runId);
      await recordStopIntent(fixture, runId, "cancel_requested");

      const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

      // The upstream turn completed on its own, so the existing completion path
      // owns this outcome; the failed stop never wrote a terminal.
      expect(polled.stopReason).toBe("completed_observed");
      expect(polled.status.status).toBe("completed");
      expect(polled.warnings).toEqual([CANCEL_UNRESOLVED_WARNING]);
      expect(await readStatus(fixture.root, runId)).toMatchObject({
        status: "completed",
        completed_at: expect.any(String)
      });
      expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
        "claimed",
        "started",
        "completed"
      ]);
      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
      expect((await new DelegationFailureStore(fixture.root).read(REPO_ID, runId))?.last_failure)
        .toMatchObject({ tool: "codex_interrupt_turn", retry_count: MAX_INTERRUPT_ATTEMPTS - 1 });
      expect(await readIntent(fixture.root, runId)).toMatchObject({
        state: "unresolved",
        interrupt_attempts: MAX_INTERRUPT_ATTEMPTS,
        command_id: null,
        acknowledged_at: null
      });
    }
  );

  test("keeps polling an unsupported interrupt until upstream reports the end", async () => {
    const fixture = await createFixture({
      interruptMode: "unsupported",
      statusSequence: ["running", "running", "running", "running", "interrupted"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "unsupported-terminal");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "runtime_budget_exhausted");

    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

    expect(polled.stopReason).toBe("timed_out");
    expect(polled.status.status).toBe("timed_out");
    expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "unresolved",
      interrupt_attempts: MAX_INTERRUPT_ATTEMPTS
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "timed_out"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "timed_out",
      completed_at: expect.any(String)
    });
  });

  test("retries a failed acknowledgement inside the durable attempt budget", async () => {
    const fixture = await createFixture({
      interruptAckStatusOnce: "failed",
      statusSequence: ["running", "running", "interrupted"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "failed-ack");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");

    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

    expect(polled.stopReason).toBe("interrupted");
    expect(polled.status.status).toBe("interrupted");
    expect(await interruptCalls(fixture)).toHaveLength(2);
    expect((await new DelegationFailureStore(fixture.root).read(REPO_ID, runId))?.last_failure)
      .toMatchObject({ tool: "codex_interrupt_turn", category: "interrupt_failed", retry_count: 0 });
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "acked",
      interrupt_attempts: 2,
      command_id: "cmd-codex_interrupt_turn"
    });
  });

  test("resumes the durable attempt budget across a restart", async () => {
    const fixture = await createFixture({
      interruptMode: "no-ack",
      statusSequence: ["running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "restart");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");
    // A process that died after two attempted interrupts leaves exactly this
    // durable state behind: a requested intent with two spent attempts.
    const store = new CancelIntentStore(fixture.root, () => new Date(INTENT_CLOCK));
    await store.recordInterruptAttempt(REPO_ID, runId);
    await store.recordInterruptAttempt(REPO_ID, runId);

    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.warnings).toEqual([CANCEL_UNRESOLVED_WARNING]);
    expect(await interruptCalls(fixture)).toHaveLength(1);
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "unresolved",
      interrupt_attempts: MAX_INTERRUPT_ATTEMPTS
    });
  });

  test("surfaces an unresolved stop as a bounded warning on the progression outcome", async () => {
    const fixture = await createFixture({
      interruptMode: "unsupported",
      statusSequence: ["running", "running", "running", "running", "interrupted"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "unresolved-warning");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");

    const outcome = await progressAdmittedRun(
      consumer,
      { repoId: REPO_ID, runId },
      { signal: new AbortController().signal, onIdle: async () => undefined }
    );

    expect(outcome).toEqual({
      kind: "terminal",
      status: "interrupted",
      warnings: [CANCEL_UNRESOLVED_WARNING]
    });
    expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "interrupted",
      completed_at: expect.any(String)
    });
  });

  test("does not interrupt an operation without a recorded stop intent", async () => {
    const fixture = await createFixture({
      statusSequence: ["running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "no-intent");
    const consumer = await prepareBoundRun(fixture, runId);

    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

    expect(polled.stopReason).toBe("completed_observed");
    expect(polled.warnings).toBeUndefined();
    expect(await readIntent(fixture.root, runId)).toBeUndefined();
    expect(await interruptCalls(fixture)).toHaveLength(0);
  });

  test("lets an observed completion outrank a recorded stop", async () => {
    const fixture = await createFixture({ scenario: "operation-status-completed" });
    const runId = runIdFor("bound", "completion-race");
    const consumer = await prepareBoundRun(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");

    const recovered = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });
    if ("submissionStopReason" in recovered) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${recovered.submissionStopReason}).`);
    }
    expect(recovered.status.status).toBe("completed");
    expect(recovered.recoveryStopReason).toBe("completed_observed");
    expect(recovered.warnings).toBeUndefined();
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "completed"
    ]);
    expect(await interruptCalls(fixture)).toHaveLength(0);
    // The intent and the binding both stay: nothing is deleted for a stop that
    // arrived after the turn was already over.
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "requested",
      interrupt_attempts: 0
    });
    expect((await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId))?.operation_id).toBe("operation-1");
  });
});

describe("DelegationConsumer stop interlock", () => {
  test.each([
    [undefined, "failed"],
    ["cancel_requested", "interrupted"],
    ["runtime_budget_exhausted", "timed_out"]
  ] as const)("closes a first rejection with %s intent as %s", async (reason, expectedStatus) => {
    const fixture = await createFixture({ scenario: "submit-project-not-found" });
    const runId = runIdFor("unbound", `project-not-found-${expectedStatus}`);
    await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
    const consumer = createConsumer(fixture);
    const input = { repoId: REPO_ID, runId };
    await consumer.claim(input);
    const submit = CodexControlPlaneAdapter.prototype.submit;
    const spy = vi.spyOn(CodexControlPlaneAdapter.prototype, "submit")
      .mockImplementationOnce(async function (this: CodexControlPlaneAdapter, ...args) {
        // The stop arrives inside the first submit, which conclusively rejects it.
        if (reason !== undefined) await recordStopIntent(fixture, runId, reason);
        return submit.apply(this, args);
      });
    try {
      await expect(progressAdmittedRun(consumer, input, {
        signal: new AbortController().signal, onIdle: async () => undefined
      })).resolves.toMatchObject({ kind: "terminal", status: expectedStatus });
    } finally {
      spy.mockRestore();
    }
    const events = await readEvents(fixture.root, runId);
    expect(events.map(event => event.event_type)).toEqual(["claimed", expectedStatus]);
    if (expectedStatus === "failed") expect(events.at(-1)?.summary).toBe("CODEX_PROJECT_NOT_FOUND");
    expect((await new DelegationFailureStore(fixture.root).read(REPO_ID, runId))?.last_failure).toEqual({
      tool: "codex_submit_task", category: "not_found", upstream_code: "CODEX_PROJECT_NOT_FOUND",
      occurred_at: expect.any(String), retry_count: 0
    });
    expect((await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId))?.operation_id).toBeNull();
    expect((await readCalls(fixture.controlPlane.callLogPath)).filter(call => call.name === "codex_submit_task")).toHaveLength(1);
    expect(await interruptCalls(fixture)).toHaveLength(0);
  });

  test.each(["cancel_requested", "runtime_budget_exhausted"] as const)(
    "keeps %s pending when the original submission cannot be confirmed in this DB", async (reason) => {
      const fixture = await createFixture({ scenario: "worker-deny-no_live_worker" });
      const runId = runIdFor("unbound", "lost-" + reason.replaceAll("_", "-"));
      await writeQueuedV3Run(fixture.root, runId);
      const consumer = createConsumer(fixture);
      const input = { repoId: REPO_ID, runId };
      const claimed = await consumer.claim(input);
      await new ControlPlaneStateStore(fixture.root).create({
        repo_id: REPO_ID, run_id: runId, provider: "codex_app_server", project_id: "canonical-project"
      });
      await new DelegationAttemptStore(fixture.root).beginStart(REPO_ID, runId, claimed.status.started_at ?? undefined, "codex_app_server");
      await recordStopIntent(fixture, runId, reason);
      await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({
        retryable: true, diagnostics: { category: "submission_unconfirmed", upstream_code: "CODEX_SUBMISSION_UNCONFIRMED" }
      });
      expect(await readStatus(fixture.root, runId)).toEqual(claimed.status);
      expect((await readEvents(fixture.root, runId)).map(event => event.event_type)).toEqual(["claimed"]);
      expect(await readIntent(fixture.root, runId)).toMatchObject({ reason, state: "requested", interrupt_attempts: 0 });
      const calls = await readCalls(fixture.controlPlane.callLogPath);
      expect(calls.filter(call => call.name === "codex_get_worker_status")).toHaveLength(1);
      expect(calls.filter(call => call.name === "codex_submit_task").map(call => call.args.worker_admission)).toEqual(["existing_only"]);
      expect(await interruptCalls(fixture)).toHaveLength(0);
      await expect(readFile(fixture.controlPlane.idempotencyStatePath)).rejects.toMatchObject({ code: "ENOENT" });
    }
  );

  test("cancellation while waiting for a worker wins over startup failure", async () => {
    const fixture = await createFixture({ scenario: "worker-deny-no_live_worker" });
    const runId = runIdFor("unbound", "stop-admission");
    await writeQueuedV3Run(fixture.root, runId);
    const consumer = createConsumer(fixture);
    const input = { repoId: REPO_ID, runId };
    await consumer.claim(input);
    const probe = CodexControlPlaneAdapter.prototype.workerAdmission;
    const spy = vi.spyOn(CodexControlPlaneAdapter.prototype, "workerAdmission")
      .mockImplementationOnce(async function (this: CodexControlPlaneAdapter, timeoutMs) {
        const response = await probe.call(this, timeoutMs);
        await recordStopIntent(fixture, runId, "cancel_requested");
        return response;
      });
    try {
      await expect(consumer.submitClaimed(input)).resolves.toMatchObject({ status: { status: "interrupted" } });
    } finally {
      spy.mockRestore();
    }
    expect((await readCalls(fixture.controlPlane.callLogPath)).map(call => call.name))
      .toEqual(["codex_health_summary", "codex_preflight_project_run", "codex_get_worker_status"]);
    expect(await new DelegationAttemptStore(fixture.root).read(REPO_ID, runId)).toBeUndefined();
  });

  test("closes a first preflight rejection without submitting", async () => {
    const fixture = await createFixture({ scenario: "preflight-disallowed-root" });
    const runId = runIdFor("unbound", "preflight-root");
    await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
    const consumer = createConsumer(fixture);
    const input = { repoId: REPO_ID, runId };
    const result = await progressAdmittedRun(consumer, input, {
      signal: new AbortController().signal, onIdle: async () => undefined
    });

    expect(result).toMatchObject({ kind: "terminal", status: "failed" });
    expect((await readEvents(fixture.root, runId)).at(-1)).toMatchObject({
      event_type: "failed", summary: "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
    });
    expect((await new DelegationFailureStore(fixture.root).read(REPO_ID, runId))?.last_failure).toMatchObject({
      tool: "codex_preflight_project_run", category: "invalid_request", upstream_code: "INVALID_ARGUMENT", retry_count: 0
    });
    expect(await new DelegationAttemptStore(fixture.root).read(REPO_ID, runId)).toBeUndefined();
    expect((await readCalls(fixture.controlPlane.callLogPath)).some(call => call.name === "codex_submit_task")).toBe(false);
  });

  test.each([
    ["cancel_requested", "interrupted"],
    ["runtime_budget_exhausted", "timed_out"]
  ] as const)(
    "closes an unbound claimed run with a %s intent as %s without an upstream call",
    async (reason, expectedStatus) => {
      const fixture = await createFixture();
      const runId = runIdFor("unbound", reason);
      await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
      const consumer = createConsumer(fixture);
      await consumer.claim({ repoId: REPO_ID, runId });
      await recordStopIntent(fixture, runId, reason);
      const before = await readStatus(fixture.root, runId);
      const intentPath = join(fixture.root, cancelIntentPath(runId));
      const intentBytes = await readFile(intentPath, "utf8");

      const stopped = await consumer.submitClaimed({ repoId: REPO_ID, runId });

      if (!("submissionStopReason" in stopped)) throw new Error("Expected a pre-submit stop result.");
      expect(stopped.submissionStopReason).toBe("stopped");
      expect(stopped.status.status).toBe(expectedStatus);
      const after = await readStatus(fixture.root, runId);
      expect(after.status).toBe(expectedStatus);
      expect(after.revision).toBe(before.revision + 1);
      expect(after.completed_at).not.toBeNull();
      expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
        "claimed",
        expectedStatus
      ]);
      // No operation was bound, so no adapter was ever launched for this run,
      // and no submission checkpoint exists: the run provably never reached
      // upstream, which is exactly why the intent may close it locally.
      expect(await readCalls(fixture.controlPlane.callLogPath)).toEqual([]);
      expect(await fixture.controlPlane.readLaunches()).toEqual([]);
      await expect(readFile(join(fixture.root, attemptPath(runId)), "utf8")).rejects.toMatchObject({ code: "ENOENT" });
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);
    }
  );

  test("does not close a stop-requested run whose submission may have reached upstream", async () => {
    const fixture = await createFixture({
      statusSequence: ["running", "interrupted"],
      recommendedPollAfterSeconds: 0
    });
    const runId = runIdFor("bound", "stop-recovery");
    const consumer = await prepareBoundRun(fixture, runId);
    await rewindToAckToBindingWindow(fixture, runId);
    await recordStopIntent(fixture, runId, "cancel_requested");
    const claimed = await readStatus(fixture.root, runId);
    expect(claimed.status).toBe("claimed");

    const reconciled = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });
    if ("submissionStopReason" in reconciled) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${reconciled.submissionStopReason}).`);
    }

    // The submission checkpoint proves an upstream operation may exist, so the
    // stop never claims a terminal locally: the binding converges back onto
    // that operation and the run keeps running.
    expect(reconciled.status.status).toBe("running");
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "running",
      revision: claimed.revision + 1,
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
    // One logical operation: the second submit carries the same client request
    // id, and upstream answers with the operation it already created.
    const submits = (await readCalls(fixture.controlPlane.callLogPath))
      .filter(({ name }) => name === "codex_submit_task");
    expect(submits.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:${REPO_ID}:${runId}`,
      `gpt-repo:${REPO_ID}:${runId}`
    ]);
    expect((await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId))?.operation_id).toBe("operation-1");
    const durable = JSON.parse(await readFile(fixture.controlPlane.idempotencyStatePath, "utf8")) as {
      operation_sequence: number;
      operations: Array<{ operationId: string }>;
    };
    expect(durable.operation_sequence).toBe(1);
    expect(durable.operations.map(({ operationId }) => operationId)).toEqual(["operation-1"]);

    // Only upstream evidence claims the recorded reason's terminal: the bound
    // stop is delivered, and the interrupted turn maps to `interrupted`.
    const polled = await consumer.pollSubmitted({ repoId: REPO_ID, runId });

    expect(polled.stopReason).toBe("interrupted");
    expect(polled.status.status).toBe("interrupted");
    expect(await interruptCalls(fixture)).toHaveLength(1);
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "interrupted",
      completed_at: expect.any(String)
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "interrupted"
    ]);
  });

  test("never reports a stop as confirmed termination while a submission checkpoint is settled", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running" });
    const runId = runIdFor("bound", "settled-stop");
    const consumer = await prepareBoundRun(fixture, runId);
    await rewindToAckToBindingWindow(fixture, runId, "settled");
    await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
    const before = await readStatus(fixture.root, runId);
    expect(before.status).toBe("claimed");
    const callsBefore = await readCalls(fixture.controlPlane.callLogPath);
    const launchesBefore = await fixture.controlPlane.readLaunches();

    // A settled checkpoint with no binding is the inconsistent state the
    // reconciliation already refuses. It is never turned into a local
    // terminal either: the run keeps its claimed state, no upstream call is
    // made, and the operation that may exist upstream is not reported as
    // terminated on the strength of a stop intent alone.
    await expect(consumer.reconcileSubmission({ repoId: REPO_ID, runId }))
      .rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });

    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "claimed",
      revision: before.revision,
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
    expect(await readCalls(fixture.controlPlane.callLogPath)).toEqual(callsBefore);
    expect(await fixture.controlPlane.readLaunches()).toEqual(launchesBefore);
  });

  test("does not answer a late reply once a stop is recorded", async () => {
    const fixture = await createFixture({ scenario: "operation-status-waiting_for_user_input" });
    const runId = runIdFor("parked", "late-reply");
    const consumer = await prepareParkedRun(fixture, runId);
    const interactionStore = new DelegationInteractionStore(fixture.root);
    const question = await interactionStore.readQuestion(REPO_ID, runId, 1);
    if (question === undefined) throw new Error("Expected a projected question.");
    await interactionStore.writeReply({
      repo_id: REPO_ID,
      run_id: runId,
      turn_index: 1,
      question_sha256: question.sha256,
      answers: [{ question_id: "q-1", answer: "yes" }]
    });
    await recordStopIntent(fixture, runId, "cancel_requested");

    const recovered = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });

    if ("submissionStopReason" in recovered) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${recovered.submissionStopReason}).`);
    }
    expect(recovered.status.status).toBe("awaiting_input");
    expect(recovered.recoveryStopReason).toBe("awaiting_input");
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "awaiting_input",
      completed_at: null
    });
    // The reply stays on disk untouched, but the stop still reaches the turn
    // that is waiting: the run falls through to polling instead of answering.
    expect(await interactionStore.readReply(REPO_ID, runId, 1)).toBeDefined();
    expect(await new AnswerDeliveryStore(fixture.root).read(REPO_ID, runId)).toBeUndefined();
    const calls = await readCalls(fixture.controlPlane.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(calls.filter(({ name }) => name === "codex_interrupt_turn")).toHaveLength(1);
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "acked",
      command_id: "cmd-codex_interrupt_turn"
    });
  });

  test("completes a parked run once the upstream turn reports the interruption", async () => {
    const fixture = await createFixture({ scenario: "operation-status-waiting_for_user_input" });
    const runId = runIdFor("parked", "completion");
    const consumer = await prepareParkedRun(fixture, runId);
    await recordStopIntent(fixture, runId, "runtime_budget_exhausted");

    // The first reconciliation delivers the stop to the turn that is waiting.
    const waiting = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });
    if ("submissionStopReason" in waiting) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${waiting.submissionStopReason}).`);
    }
    expect(waiting.status.status).toBe("awaiting_input");
    expect(await interruptCalls(fixture)).toHaveLength(1);

    // Upstream then reports the end of the turn, which is the evidence the stop
    // was waiting for: the recorded reason claims the terminal.
    await fixture.controlPlane.setScenario("operation-status-interrupted");
    const stopped = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });

    if ("submissionStopReason" in stopped) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${stopped.submissionStopReason}).`);
    }
    expect(stopped.recoveryStopReason).toBe("timed_out");
    expect(stopped.status.status).toBe("timed_out");
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "timed_out",
      completed_at: expect.any(String)
    });
    const events = (await readEvents(fixture.root, runId)).map(({ event_type }) => event_type);
    expect(events.filter((event) => event === "timed_out")).toHaveLength(1);
    expect(events).toEqual(["claimed", "started", "input_requested", "timed_out"]);
    // An acknowledged stop is never sent twice, and the terminal came from the
    // observed upstream status rather than from a second interrupt.
    expect(await interruptCalls(fixture)).toHaveLength(1);
    expect(await readIntent(fixture.root, runId)).toMatchObject({
      state: "acked",
      interrupt_attempts: 1
    });
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  controlPlane: FakeControlPlane;
};

async function createFixture(options: Omit<FakeControlPlaneOptions, "directory"> = {}): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-cancel-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: REPO_ID, display_name: "Cancel fixture", root, writes: runnerWrites }]
  });
  const controlPlane = await createFakeControlPlane({
    scenario: "valid",
    ...options,
    directory: tempRoot
  });
  return { root, registry, controlPlane };
}

function createConsumer(fixture: Fixture): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.controlPlane.executablePath,
      callTimeoutMs: 5_000
    }
  });
  consumers.push(consumer);
  return consumer;
}

/** Claim and submit one run so it is bound to a running upstream operation. */
async function prepareBoundRun(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  const manifest = await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
  await writeFile(join(fixture.root, manifest.result_json_path), "RESULT fixture bytes, intentionally not parsed\n", "utf8");
  const consumer = createConsumer(fixture);
  await consumer.claim({ repoId: REPO_ID, runId });
  const submitted = await consumer.submitClaimed({ repoId: REPO_ID, runId });
  if ("submissionStopReason" in submitted) {
    throw new Error(`Expected a bound submission, but the run was closed pre-submit (${submitted.submissionStopReason}).`);
  }
  expect(submitted.status.status).toBe("running");
  return consumer;
}

/** Claim, submit, and project one run into the interaction-waiting state. */
async function prepareParkedRun(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  const consumer = await prepareBoundRun(fixture, runId);
  const waiting = await consumer.observeAndMapSubmitted({ repoId: REPO_ID, runId });
  expect(waiting.status.status).toBe("awaiting_input");
  return consumer;
}

/**
 * Roll one submitted run's local artifacts back to the acknowledgement-to-binding
 * crash window: the upstream operation exists, but no local artifact binds the
 * run to it any more and the run is claimed again with only its claim event.
 * The attempt checkpoint is reset to in-flight exactly like the crash left it,
 * and the upstream operation and its idempotency sidecar are untouched.
 */
async function rewindToAckToBindingWindow(
  fixture: Fixture,
  runId: string,
  attemptState: "in_flight" | "settled" = "in_flight"
): Promise<void> {
  const stateStore = new ControlPlaneStateStore(fixture.root);
  const state = await stateStore.read(REPO_ID, runId);
  if (state === undefined) throw new Error(`Missing control-plane state for ${runId}.`);
  await writeFile(
    join(fixture.root, runPaths(runId).control_plane_path),
    `${JSON.stringify({ ...state, operation_id: null, last_external_status: null })}\n`,
    "utf8"
  );
  const attempts = new DelegationAttemptStore(fixture.root);
  const attempt = await attempts.read(REPO_ID, runId);
  if (attempt === undefined) throw new Error(`Missing attempt checkpoint for ${runId}.`);
  if (attempt.state !== attemptState) await attempts.write({ ...attempt, state: attemptState });

  const status = await readStatus(fixture.root, runId);
  await new DelegationRunStore(fixture.root).writeStatus({
    ...status,
    status: "claimed",
    revision: 1,
    completed_at: null
  });
  const claimedEvents = (await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "claimed");
  await writeFile(
    join(fixture.root, runPaths(runId).events_path),
    `${claimedEvents.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8"
  );
}

/** Record the stop intent exactly like the cancel entrypoint does. */
async function recordStopIntent(
  fixture: Fixture,
  runId: string,
  reason: CancelIntentReason
): Promise<void> {
  const binding = await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId);
  await new CancelIntentStore(fixture.root, () => new Date(INTENT_CLOCK)).requestCancel({
    repoId: REPO_ID,
    runId,
    reason,
    operationId: binding?.operation_id ?? null
  });
}

async function readIntent(root: string, runId: string) {
  return await new CancelIntentStore(root).read(REPO_ID, runId);
}

async function readCalls(path: string): Promise<FakeControlPlaneCall[]> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as FakeControlPlaneCall);
}

async function interruptCalls(fixture: Fixture): Promise<FakeControlPlaneCall[]> {
  return (await readCalls(fixture.controlPlane.callLogPath)).filter(({ name }) => name === "codex_interrupt_turn");
}

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return AgentRunnerStatusSchema.parse(status);
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  let raw: string;
  try {
    raw = await readFile(join(root, runPaths(runId).events_path), "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

function runIdFor(group: string, name: string): string {
  return `2026-09-16T100000Z-cancel-${group}-${name.replaceAll("_", "-")}`;
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}
