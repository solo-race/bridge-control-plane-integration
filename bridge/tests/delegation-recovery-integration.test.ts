import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import { runCodexCancelCli } from "../src/cli/run-codex-cancel.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  AgentRunnerSupervisorStateSchema,
  type AgentRunnerAttempt,
  type AgentRunnerEvent,
  type AgentRunnerStatus,
  type AgentRunnerSupervisorState
} from "../src/delegation/artifact-contracts.js";
import { AnswerDeliveryStore } from "../src/delegation/answer-delivery-store.js";
import { DelegationAttemptStore, attemptPath } from "../src/delegation/attempt-store.js";
import {
  CANCEL_UNRESOLVED_WARNING,
  CancelIntentStore,
  MAX_INTERRUPT_ATTEMPTS,
  cancelIntentPath,
  type CancelIntentReason,
  type CancelIntentRecord
} from "../src/delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationInteractionStore, interactionPaths } from "../src/delegation/interaction-store.js";
import { RUNNER_RECOVERY_EXHAUSTED } from "../src/delegation/recovery-policy.js";
import type { DelegationRuntimeBudget } from "../src/delegation/runtime-budget.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { AGENT_RUNNER_SUPERVISOR_STATE_PATH } from "../src/delegation/supervisor-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { DelegationRunnerDaemon, type RunnerDaemonResult } from "../src/runner/runner-daemon.js";
import type { DelegationRunnerSettings, RunnerStartupEnabled } from "../src/runner/runner-config.js";
import { progressAdmittedRun } from "../src/runner/runner-progress.js";
import { AgentRunRuntimeReader } from "../src/services/agent-run-runtime-reader.js";
import { GitService } from "../src/services/git-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  createFakeControlPlane,
  type FakeControlPlane,
  type FakeControlPlaneCall,
  type FakeControlPlaneOptions
} from "./fixtures/fake-control-plane-executable.js";
import {
  writeQueuedV3Run,
  writeV3Result,
  type QueuedV3RunOptions
} from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const REPO_ID = "fixture";
const TEST_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_MS = 30_000;
const POLL_INTERVAL_MS = 100;
/** The runtime budget every budget case runs against. */
const BUDGET_MS = 10_000;
/** An offset no wall-clock window in these tests can reach on its own. */
const OFFSET_MS = 60 * 60_000;
const tempRoots: string[] = [];
const consumers: DelegationConsumer[] = [];
const startedDaemons: Array<{ daemon: DelegationRunnerDaemon; result: Promise<RunnerDaemonResult> }> = [];

afterEach(async () => {
  for (const { daemon, result } of startedDaemons.splice(0)) {
    daemon.requestStop("requested");
    await result.catch(() => undefined);
  }
  await Promise.all(consumers.splice(0).map(async (consumer) => consumer.close().catch(() => undefined)));
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

/**
 * Stage 7E closure: runtime accounting, cancellation, and degraded recovery
 * proven as one lifecycle. Every upstream in this file is a real per-call child
 * process behind the same fake control plane the accepted suites use, and every
 * restart is the process-equivalent idiom those suites established: a fresh
 * consumer (or a fresh daemon) over the durable artifacts a stopped process
 * leaves behind.
 */
describe("delegation recovery integration", () => {
  describe("stop intent across a process restart", () => {
    test("resumes an intent recorded before any interrupt and converges on upstream evidence", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("restart", "before-interrupt");
      const first = createConsumer(fixture);
      await prepareRun(fixture, runId);
      await prepareBoundRun(runId, first);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);

      // The intent write is the whole local effect: no runner has seen it yet.
      const requested = await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      expect(await readIntent(fixture, runId)).toEqual(requested);
      expect(requested).toMatchObject({
        state: "requested",
        reason: "runtime_budget_exhausted",
        operation_id: "operation-1",
        interrupt_attempts: 0
      });
      expect(await interruptCalls(fixture)).toEqual([]);

      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture);
      const resumed = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in resumed) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${resumed.submissionStopReason}).`);
      }

      // The restarted process delivered the recorded stop exactly once and took
      // the request forward instead of replacing it.
      expect(resumed.status.status).toBe("running");
      expect(await interruptCalls(fixture)).toHaveLength(1);
      const delivered = await readIntent(fixture, runId);
      expect(delivered).toMatchObject({
        state: "acked",
        reason: "runtime_budget_exhausted",
        command_id: "cmd-codex_interrupt_turn",
        interrupt_attempts: 1
      });
      expect(delivered?.requested_at).toBe(requested.requested_at);

      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const stopped = await restarted.pollSubmitted({ repoId: REPO_ID, runId }, { signal: idleSignal(), onIdle: idle });

      expect(stopped.stopReason).toBe("canceled");
      expect(await readStatus(fixture, runId)).toMatchObject({
        status: "timed_out",
        completed_at: expect.any(String)
      });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "started", "timed_out"]);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await interruptCalls(fixture)).toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    test("resumes an acknowledged stop without a second interrupt", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("restart", "acknowledged");
      const first = createConsumer(fixture);
      await prepareRun(fixture, runId);
      await prepareBoundRun(runId, first);
      await recordStopIntent(fixture, runId, "cancel_requested");
      const delivered = await first.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in delivered) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${delivered.submissionStopReason}).`);
      }
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "acked", interrupt_attempts: 1 });
      expect(await interruptCalls(fixture)).toHaveLength(1);

      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture);
      const resumed = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in resumed) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${resumed.submissionStopReason}).`);
      }

      // An acknowledged intent is terminal for transport: the restart observed
      // the run, never the interrupt.
      expect(resumed.status.status).toBe("running");
      expect(await interruptCalls(fixture)).toHaveLength(1);
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "acked", interrupt_attempts: 1 });

      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const stopped = await restarted.pollSubmitted({ repoId: REPO_ID, runId }, { signal: idleSignal(), onIdle: idle });

      expect(stopped.stopReason).toBe("canceled");
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "canceled", completed_at: expect.any(String) });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "started", "canceled"]);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await interruptCalls(fixture)).toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    test("resumes an unresolved stop and never spends a fourth attempt", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0,
        interruptMode: "unsupported"
      });
      const runId = runIdFor("restart", "unresolved");
      const first = createConsumer(fixture);
      await prepareRun(fixture, runId);
      await prepareBoundRun(runId, first);
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");

      for (let attempt = 1; attempt <= MAX_INTERRUPT_ATTEMPTS; attempt += 1) {
        const reconciled = await first.reconcileSubmission({ repoId: REPO_ID, runId });
        if ("submissionStopReason" in reconciled) {
          throw new Error(`Expected a bound submission, but the run was closed pre-submit (${reconciled.submissionStopReason}).`);
        }
        expect(reconciled.status.status).toBe("running");
        expect(await interruptCalls(fixture)).toHaveLength(attempt);
      }
      const unresolved = await readIntent(fixture, runId);
      expect(unresolved).toMatchObject({
        state: "unresolved",
        interrupt_attempts: MAX_INTERRUPT_ATTEMPTS,
        command_id: null,
        acknowledged_at: null
      });

      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture);
      const resumed = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in resumed) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${resumed.submissionStopReason}).`);
      }

      // The spent budget is durable: the restart reports the bounded diagnostic
      // and sends nothing.
      expect(resumed.warnings).toEqual([CANCEL_UNRESOLVED_WARNING]);
      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
      expect(await readIntent(fixture, runId)).toEqual(unresolved);

      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const stopped = await restarted.pollSubmitted({ repoId: REPO_ID, runId }, { signal: idleSignal(), onIdle: idle });

      // The unresolved stop still owns the reason: the run ends as timed_out with
      // the bounded diagnostic, never as a claim of confirmed termination.
      expect(stopped.stopReason).toBe("canceled");
      expect(stopped.warnings).toEqual([CANCEL_UNRESOLVED_WARNING]);
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "timed_out", completed_at: expect.any(String) });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "started", "timed_out"]);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
    }, TEST_TIMEOUT_MS);
  });

  describe("runtime budget and stop evidence", () => {
    test("observes a still-running task without a budget after more than 15 minutes", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("budget", "unlimited");
      await prepareRun(fixture, runId);
      const first = createConsumer(fixture);
      await prepareBoundRun(runId, first);
      await crashRunner(fixture, runId);
      const laterClock = clockAheadBy(OFFSET_MS);
      const restarted = createConsumer(fixture, laterClock);
      const controller = new AbortController();
      let idleCount = 0;

      await expect(progressAdmittedRun(restarted, { repoId: REPO_ID, runId }, {
        signal: controller.signal,
        onIdle: async () => {
          if (++idleCount === 2) controller.abort();
        }
      })).resolves.toEqual({ kind: "stopped" });

      expect(await readBudget(fixture, runId, laterClock)).toMatchObject({
        active_runtime_ms: expect.any(Number),
        effective_max_runtime_ms: null,
        remaining_runtime_ms: null
      });
      expect((await readAttempt(fixture, runId))?.runtime_active_ms).toBeGreaterThan(900_000);
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "running", completed_at: null });
      expect(await readIntent(fixture, runId)).toBeUndefined();
      expect(await interruptCalls(fixture)).toHaveLength(0);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
    }, TEST_TIMEOUT_MS);

    test("spends its budget, honors a budget stop, and reaches timed_out", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-starting_turn",
        recommendedPollAfterSeconds: 0,
        pollRecommended: false
      });
      const runId = runIdFor("budget", "spent");
      await prepareRun(fixture, runId, { maxRuntimeMs: BUDGET_MS });
      const first = createConsumer(fixture);
      await prepareBoundRun(runId, first);

      // The elapsed time is injected: hours pass between the two process
      // instances without anything waiting.
      const laterClock = clockAheadBy(OFFSET_MS);
      expect(await readIntent(fixture, runId)).toBeUndefined();
      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture, laterClock);

      const delivered = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in delivered) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${delivered.submissionStopReason}).`);
      }
      expect(delivered.status.status).toBe("running");
      expect(await interruptCalls(fixture)).toHaveLength(0);
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "requested", interrupt_attempts: 0 });

      // The same instance then polls past the whole budget: the charge is capped
      // at the effective budget. Now the operation names its own turn, so the
      // one interrupt is safe to send, but is not evidence of termination.
      await fixture.controlPlane.setScenario("operation-status-running-bound-turn");
      const spent = await restarted.pollSubmitted({ repoId: REPO_ID, runId }, { signal: idleSignal(), onIdle: idle });
      expect(spent.stopReason).toBe("runtime_budget_exhausted");
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "running", completed_at: null });
      // The durable checkpoint is capped at the effective budget and the run
      // has no runtime left at the injected clock.
      const checkpoint = await readAttempt(fixture, runId);
      expect(checkpoint!.runtime_active_ms).toBeGreaterThan(0);
      expect(checkpoint!.runtime_active_ms).toBeLessThanOrEqual(BUDGET_MS);
      const spentBudget = await readBudget(fixture, runId, laterClock);
      expect(spentBudget.active_runtime_ms).toBeGreaterThanOrEqual(BUDGET_MS);
      expect(spentBudget).toMatchObject({
        effective_max_runtime_ms: BUDGET_MS,
        remaining_runtime_ms: 0
      });
      // The exhausted budget never sent a second interrupt: the stop was already
      // delivered, and only upstream evidence ends the run.
      expect(await interruptCalls(fixture)).toEqual([{
        name: "codex_interrupt_turn",
        args: { operation_id: "operation-1", thread_id: "thread-1", turn_id: "turn-1" }
      }]);

      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const outcome = await progressAdmittedRun(
        restarted,
        { repoId: REPO_ID, runId },
        { signal: idleSignal(), onIdle: idle }
      );

      expect(outcome).toEqual({ kind: "terminal", status: "timed_out" });
      const terminal = await readStatus(fixture, runId);
      expect(terminal).toMatchObject({ status: "timed_out", completed_at: expect.any(String) });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "started", "timed_out"]);
      expect(await readIntent(fixture, runId)).toMatchObject({
        state: "acked",
        reason: "runtime_budget_exhausted",
        single_attempt: true,
        interrupt_attempts: 1
      });
      const settled = await readAttempt(fixture, runId);
      // The terminal observation may charge the last milliseconds of the
      // injected budget, but the charge never resets below the prior checkpoint
      // and never exceeds the effective maximum.
      expect(settled!.runtime_active_ms).toBeGreaterThanOrEqual(checkpoint!.runtime_active_ms);
      expect(settled!.runtime_active_ms).toBeLessThanOrEqual(BUDGET_MS);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await interruptCalls(fixture)).toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    test("does not resend an unacknowledged automatic budget interrupt after restart", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running-bound-turn",
        pollRecommended: false,
        interruptAckStatus: "failed"
      });
      const runId = runIdFor("budget", "no-stop-retry");
      await prepareRun(fixture, runId, { maxRuntimeMs: BUDGET_MS });
      let offsetMs = 0;
      const now = () => new Date(Date.now() + offsetMs);
      const first = createConsumer(fixture, now);
      await prepareBoundRun(runId, first);
      offsetMs = OFFSET_MS;
      await expect(first.pollSubmitted({ repoId: REPO_ID, runId })).resolves.toMatchObject({
        stopReason: "runtime_budget_exhausted",
        status: { status: "running", completed_at: null },
        warnings: [CANCEL_UNRESOLVED_WARNING]
      });
      expect(await readIntent(fixture, runId)).toMatchObject({
        state: "unresolved",
        reason: "runtime_budget_exhausted",
        interrupt_attempts: 1
      });
      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture, now);
      await expect(restarted.reconcileSubmission({ repoId: REPO_ID, runId })).resolves.toMatchObject({
        warnings: [CANCEL_UNRESOLVED_WARNING]
      });
      expect(await interruptCalls(fixture)).toHaveLength(1);

      const args = ["--config", fixture.configPath, "--repo", REPO_ID, "--run", runId];
      const stdout = vi.fn<(line: string) => void>();
      const stderr = vi.fn<(line: string) => void>();
      await expect(runCodexCancelCli(args, { stdout, stderr })).resolves.toBe(0);
      const output = JSON.parse(stdout.mock.calls[0]![0]);
      expect(output).toMatchObject({ cancel_state: "requested", reason: "cancel_requested" });

      await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      expect(await interruptCalls(fixture)).toHaveLength(2);
      expect(await readIntent(fixture, runId)).toMatchObject({ reason: "cancel_requested", interrupt_attempts: 1 });
      await expect(runCodexCancelCli(args, { stdout, stderr })).resolves.toBe(0);
      expect(JSON.parse(stdout.mock.calls[1]![0])).toEqual(output);
      expect(stderr).not.toHaveBeenCalled();
      expect(await readIntent(fixture, runId)).toMatchObject({ interrupt_attempts: 1 });
      expect(JSON.parse(await readFile(join(fixture.root, cancelIntentPath(runId)), "utf8"))).toMatchObject({
        reason: "runtime_budget_exhausted",
        state: "unresolved",
        interrupt_attempts: 1
      });
    }, TEST_TIMEOUT_MS);

    test("does not charge a parked interval and reaches its terminal from upstream evidence", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("parked", "terminal");
      const first = createConsumer(fixture);
      await prepareRun(fixture, runId, { maxRuntimeMs: 20 * 60_000 });
      await prepareBoundRun(runId, first);

      // One bounded observation charges the running interval, then the run parks.
      const charged = await first.pollSubmitted({ repoId: REPO_ID, runId }, { signal: idleSignal(), onIdle: idle });
      expect(charged.stopReason).toBe("poll_not_recommended");
      await fixture.controlPlane.setScenario("operation-status-waiting_for_user_input");
      const parked = await first.observeAndMapSubmitted({ repoId: REPO_ID, runId });
      expect(parked.status.status).toBe("awaiting_input");

      const parkedAt = clockAheadBy(OFFSET_MS);
      const attemptPathForRun = join(fixture.root, attemptPath(runId));
      const attemptBytes = await readFile(attemptPathForRun, "utf8");
      const budgetWhileParked = await readBudget(fixture, runId, parkedAt);
      expect(budgetWhileParked.remaining_runtime_ms).toBeGreaterThan(0);
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted", parkedAt);
      await crashRunner(fixture, runId);

      // The restart happens an injected hour later: the parked interval is not
      // charged, and the stop reaches the turn that is waiting.
      const restarted = createConsumer(fixture, parkedAt);
      const resumed = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in resumed) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${resumed.submissionStopReason}).`);
      }
      expect(resumed.status.status).toBe("awaiting_input");
      expect(resumed.recoveryStopReason).toBe("awaiting_input");
      expect(await interruptCalls(fixture)).toHaveLength(1);
      // The turn that is waiting is never answered: the stop outranks the
      // answer round trip even though the question is still answerable.
      expect(await callsNamed(fixture, "codex_answer_pending_interaction")).toEqual([]);
      expect(await new AnswerDeliveryStore(fixture.root).read(REPO_ID, runId)).toBeUndefined();
      expect(await readFile(attemptPathForRun, "utf8")).toBe(attemptBytes);
      expect(await readBudget(fixture, runId, parkedAt)).toEqual(budgetWhileParked);

      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const stopped = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in stopped) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${stopped.submissionStopReason}).`);
      }

      expect(stopped.recoveryStopReason).toBe("canceled");
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "timed_out", completed_at: expect.any(String) });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "started", "input_requested", "timed_out"]);
      expect(await readFile(attemptPathForRun, "utf8")).toBe(attemptBytes);
      expect(await readBudget(fixture, runId, parkedAt)).toEqual(budgetWhileParked);
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "acked", interrupt_attempts: 1 });
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await interruptCalls(fixture)).toHaveLength(1);
    }, TEST_TIMEOUT_MS);

    test("retains a late reply and does not answer it once a stop is recorded", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-waiting_for_user_input",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("parked", "late-reply");
      const first = createConsumer(fixture);
      await prepareRun(fixture, runId);
      await prepareBoundRun(runId, first);
      const parked = await first.observeAndMapSubmitted({ repoId: REPO_ID, runId });
      expect(parked.status.status).toBe("awaiting_input");

      const interactionStore = new DelegationInteractionStore(fixture.root);
      const question = await interactionStore.readQuestion(REPO_ID, runId, 1);
      if (question === undefined) throw new Error("Expected a projected question artifact.");
      await interactionStore.writeReply({
        repo_id: REPO_ID,
        run_id: runId,
        turn_index: 1,
        question_sha256: question.sha256,
        answers: [{ question_id: "q-1", answer: "yes" }]
      });
      const replyPath = join(fixture.root, interactionPaths(runId, 1).reply_path);
      const replyBytes = await readFile(replyPath, "utf8");
      const statusBefore = await readStatus(fixture, runId);
      const eventsBefore = await readEvents(fixture, runId);
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      await crashRunner(fixture, runId);

      const restarted = createConsumer(fixture);
      const resumed = await restarted.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in resumed) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${resumed.submissionStopReason}).`);
      }

      // The stop outranks the answer round trip: the reply stays exactly where
      // the operator wrote it, no delivery intent is created, and the run has
      // not moved anywhere except along the stop path.
      expect(resumed.status.status).toBe("awaiting_input");
      expect(resumed.recoveryStopReason).toBe("awaiting_input");
      expect(await interactionStore.readReply(REPO_ID, runId, 1)).toBeDefined();
      expect(await readFile(replyPath, "utf8")).toBe(replyBytes);
      expect(await callsNamed(fixture, "codex_answer_pending_interaction")).toEqual([]);
      expect(await new AnswerDeliveryStore(fixture.root).read(REPO_ID, runId)).toBeUndefined();
      expect(await readStatus(fixture, runId)).toEqual(statusBefore);
      expect(await readEvents(fixture, runId)).toEqual(eventsBefore);
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "acked", interrupt_attempts: 1 });
      expect(await interruptCalls(fixture)).toHaveLength(1);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
    }, TEST_TIMEOUT_MS);

    test("surfaces a status write failure through its caller instead of an unhandled rejection", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("submit", "write-failure");
      await prepareRun(fixture, runId);
      const consumer = createConsumer(fixture);
      await consumer.claim({ repoId: REPO_ID, runId });

      // A transient artifact write failure - a Windows EPERM on the atomic
      // replace, or any other bounded filesystem failure - must reach the caller
      // that awaits the submission. A submission promise returned without
      // `await` from inside the adapter's `finally` window would instead be
      // reported as an unhandled rejection, which ends a runner process under
      // Node's default rejection policy.
      const failing = vi
        .spyOn(DelegationRunStore.prototype, "writeStatus")
        .mockRejectedValueOnce(new Error("EPERM fixture"));
      await expect(consumer.submitClaimed({ repoId: REPO_ID, runId })).rejects.toThrow("EPERM fixture");
      expect(failing).toHaveBeenCalledTimes(1);

      // The failure is bounded: the upstream operation the failed pass created
      // stays bound, so the next pass reconciles it instead of submitting again.
      expect((await readBinding(fixture, runId))?.operation_id).toBe("operation-1");
      const recovered = await consumer.reconcileSubmission({ repoId: REPO_ID, runId });
      if ("submissionStopReason" in recovered) {
        throw new Error(`Expected a bound submission, but the run was closed pre-submit (${recovered.submissionStopReason}).`);
      }
      expect(recovered.status.status).toBe("running");
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
    }, TEST_TIMEOUT_MS);

    test("finalizes an observed completion with a recorded stop and never reopens the terminal", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("completion", "race");
      await prepareRun(fixture, runId);
      const consumer = createConsumer(fixture);
      await prepareBoundRun(runId, consumer);
      await recordStopIntent(fixture, runId, "cancel_requested");
      await fixture.controlPlane.setScenario("operation-status-completed");

      const outcome = await progressAdmittedRun(
        consumer,
        { repoId: REPO_ID, runId },
        { signal: idleSignal(), onIdle: idle }
      );

      // The observed completion owns this outcome: it finalizes through the
      // accepted path, and the recorded stop is never delivered.
      expect(outcome).toEqual({ kind: "terminal", status: "completed" });
      const terminal = await readStatus(fixture, runId);
      expect(terminal).toMatchObject({
        status: "completed",
        result_found: true,
        completed_at: expect.any(String)
      });
      const terminalEvents = await readEvents(fixture, runId);
      expect(eventTypes(terminalEvents).filter((event) => event === "completed")).toHaveLength(1);
      expect(await interruptCalls(fixture)).toEqual([]);
      expect(await readIntent(fixture, runId)).toMatchObject({ state: "requested", interrupt_attempts: 0 });

      // A later restart observes the same terminal once: no upstream call, no
      // second event, and no reopened run.
      const callsBefore = await fixture.controlPlane.readCalls();
      await crashRunner(fixture, runId);
      const restarted = createConsumer(fixture);
      const replayed = await progressAdmittedRun(
        restarted,
        { repoId: REPO_ID, runId },
        { signal: idleSignal(), onIdle: idle }
      );

      expect(replayed).toEqual({ kind: "terminal", status: "completed" });
      expect(await readStatus(fixture, runId)).toEqual(terminal);
      expect(await readEvents(fixture, runId)).toEqual(terminalEvents);
      expect(await fixture.controlPlane.readCalls()).toEqual(callsBefore);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
    }, TEST_TIMEOUT_MS);
  });

  describe("daemon stop episodes", () => {
    test("closes a queued run with a recorded stop and makes no upstream call", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("queued", "local-close");
      await prepareRun(fixture, runId);
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      const intentBytes = await readFile(join(fixture.root, cancelIntentPath(runId)), "utf8");

      const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 25 });
      const terminal = await waitForStatus(fixture, runId, "timed_out");
      daemon.requestStop("requested");
      await result;

      // The intent is the whole decision: an unbound run is closed locally, so
      // the adapter was never launched for it.
      expect(terminal).toMatchObject({ status: "timed_out", completed_at: expect.any(String) });
      expect(eventTypes(await readEvents(fixture, runId))).toEqual(["claimed", "timed_out"]);
      expect(await fixture.controlPlane.readCalls()).toEqual([]);
      expect(await fixture.controlPlane.readLaunches()).toEqual([]);
      expect(await readFile(join(fixture.root, cancelIntentPath(runId)), "utf8")).toBe(intentBytes);
      await expectMissingArtifact(join(fixture.root, runPaths(runId).lock_path));
    }, TEST_TIMEOUT_MS);

    test("restarts into a stop episode without a second submission or interrupt", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("daemon", "restart-episode");
      await prepareRun(fixture, runId);
      const first = startDaemon(fixture, { scanIntervalMs: 25 });

      await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
      await waitForFirstObservation(fixture);
      const running = await waitForStatus(fixture, runId, "running");
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      await waitForValue("the acknowledged stop", async () => {
        const intent = await readIntent(fixture, runId);
        if (intent?.state !== "acked") return undefined;
        // The acknowledgement and the bounded delivery settle together: the
        // poll that observes the intent and the reconcile that delivers it can
        // both be in flight, so wait for the exact delivery count instead of
        // assuming one interrupt call has happened when the state flips.
        return (await interruptCalls(fixture)).length === 1 ? intent : undefined;
      });
      expect(await interruptCalls(fixture)).toHaveLength(1);
      const intentPath = join(fixture.root, cancelIntentPath(runId));
      const intentBytes = await readFile(intentPath, "utf8");
      const bindingBefore = await readBinding(fixture, runId);
      expect(bindingBefore?.operation_id).toBe("operation-1");

      first.daemon.requestStop("requested");
      await first.result;

      // A bounded stop releases only this instance's lease: the intent, the
      // binding, and the run's status are exactly what the first instance left.
      await expectMissingArtifact(join(fixture.root, runPaths(runId).lock_path));
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);
      expect((await readBinding(fixture, runId))?.operation_id).toBe(bindingBefore?.operation_id);
      expect(await readStatus(fixture, runId)).toEqual(running);

      // The upstream then reports the end of the turn the stop already reached.
      await fixture.controlPlane.setScenario("operation-status-interrupted");
      const second = startDaemon(fixture, { scanIntervalMs: 25 });
      const terminal = await waitForTerminalEvent(fixture, runId, "timed_out", ["claimed", "started", "timed_out"]);

      expect(terminal.revision).toBe(running!.revision + 1);
      expect(terminal.completed_at).not.toBeNull();
      expect(await interruptCalls(fixture)).toHaveLength(1);
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);

      second.daemon.requestStop("requested");
      await second.result;
    }, TEST_TIMEOUT_MS);

    test("bounds the recovery step during an outage and ends the expired window as failed", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0
      });
      const runId = runIdFor("outage", "budgeted-stop");
      await prepareRun(fixture, runId);
      const first = startDaemon(fixture, { scanIntervalMs: 25 });

      await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
      await waitForFirstObservation(fixture);
      const running = await waitForStatus(fixture, runId, "running");
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      await waitForValue("the acknowledged stop", async () => {
        const intent = await readIntent(fixture, runId);
        if (intent?.state !== "acked") return undefined;
        // The acknowledgement and the bounded delivery settle together: the
        // poll that observes the intent and the reconcile that delivers it can
        // both be in flight, so wait for the exact delivery count instead of
        // assuming one interrupt call has happened when the state flips.
        return (await interruptCalls(fixture)).length === 1 ? intent : undefined;
      });
      expect(await interruptCalls(fixture)).toHaveLength(1);
      const intentPath = join(fixture.root, cancelIntentPath(runId));
      const intentBytes = await readFile(intentPath, "utf8");
      const bindingBefore = await readBinding(fixture, runId);

      // The upstream dies during the stop episode: the failure is transient, so
      // it opens exactly one bounded recovery step instead of a terminal.
      const restoreUpstream = await breakUpstream(fixture);
      const episode = await waitForValue("the recorded recovery step", async () => {
        const attempt = await readAttemptQuiet(fixture, runId);
        return attempt !== undefined && attempt.recovery_attempts > 0 ? attempt : undefined;
      });
      expect(episode.recovery_attempts).toBe(1);
      expect(episode.recovery_last_code).toMatch(/^RUNNER_CONTROL_PLANE_/);
      const deadlineAt = Date.parse(episode.recovery_deadline_at!);
      const nextAttemptAt = Date.parse(episode.recovery_next_attempt_at!);
      expect(nextAttemptAt).toBeGreaterThan(Date.now());
      expect(deadlineAt - nextAttemptAt).toBeGreaterThan(14 * 60_000);

      first.daemon.requestStop("requested");
      await first.result;

      // The episode, the intent, the binding, and the budget checkpoint all
      // survive the stop unchanged.
      const attemptAfterStop = await readAttempt(fixture, runId);
      expect(attemptAfterStop).toMatchObject({
        recovery_attempts: episode.recovery_attempts,
        recovery_deadline_at: episode.recovery_deadline_at,
        recovery_next_attempt_at: episode.recovery_next_attempt_at,
        recovery_last_code: episode.recovery_last_code,
        started_at: episode.started_at
      });
      expect(attemptAfterStop!.runtime_active_ms).toBeGreaterThanOrEqual(episode.runtime_active_ms);
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);
      expect((await readBinding(fixture, runId))?.operation_id).toBe(bindingBefore?.operation_id);
      expect(await readStatus(fixture, runId)).toEqual(running);

      // Simulate the elapsed window: the bounded episode the runner recorded is
      // now past its deadline. Nothing else about the run is touched.
      await new DelegationAttemptStore(fixture.root).write({
        ...attemptAfterStop!,
        recovery_deadline_at: new Date(Date.now() - 60_000).toISOString(),
        recovery_next_attempt_at: new Date(Date.now() - 30_000).toISOString()
      });
      const expired = await readAttempt(fixture, runId);
      const brokenLaunches = await failingAttempts(fixture);

      // The upstream is still broken: the expired window is decided by the gate
      // before anything can be launched.
      const second = startDaemon(fixture, { scanIntervalMs: 25 });
      const failed = await waitForTerminalEvent(fixture, runId, "failed", ["claimed", "started", "failed"]);

      expect(failed.revision).toBe(running!.revision + 1);
      expect(failed.completed_at).not.toBeNull();
      const failedEvents = (await readEvents(fixture, runId)).filter((event) => event.event_type === "failed");
      expect(failedEvents).toHaveLength(1);
      expect(failedEvents[0]!.summary).toBe(RUNNER_RECOVERY_EXHAUSTED);
      // No replacement submission, no launch, and no lost evidence: the binding
      // and the episode stay exactly as the runner recorded them.
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await failingAttempts(fixture)).toBe(brokenLaunches);
      expect((await readBinding(fixture, runId))?.operation_id).toBe(bindingBefore?.operation_id);
      expect(await readAttempt(fixture, runId)).toMatchObject({
        recovery_attempts: episode.recovery_attempts,
        recovery_last_code: episode.recovery_last_code,
        recovery_deadline_at: expired?.recovery_deadline_at
      });
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);
      const supervisor = await waitForValue("the exhausted code in the supervisor record", async () => {
        const published = await readSupervisorQuiet(fixture);
        return published?.warnings.includes(RUNNER_RECOVERY_EXHAUSTED) === true ? published : undefined;
      });
      expect(supervisor).toMatchObject({ active_run_id: null, status: "ready" });

      second.daemon.requestStop("requested");
      await second.result;

      // A terminal run is never resubmitted and the exhausted gate launched
      // nothing at all.
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);
      expect(await failingAttempts(fixture)).toBe(brokenLaunches);
      await restoreUpstream();
    }, TEST_TIMEOUT_MS);

    test("suppresses a repeated stop request and never spends a fourth interrupt attempt", async () => {
      const fixture = await createFixture({
        scenario: "operation-status-running",
        pollRecommended: false,
        recommendedPollAfterSeconds: 0,
        interruptMode: "unsupported"
      });
      const runId = runIdFor("daemon", "bounded-interrupts");
      await prepareRun(fixture, runId);
      const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 25 });

      await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
      await waitForFirstObservation(fixture);
      await waitForStatus(fixture, runId, "running");
      await recordStopIntent(fixture, runId, "runtime_budget_exhausted");
      const unresolved = await waitForValue("the spent interrupt budget", async () => {
        const intent = await readIntent(fixture, runId);
        return intent?.state === "unresolved" ? intent : undefined;
      });
      expect(unresolved.interrupt_attempts).toBe(MAX_INTERRUPT_ATTEMPTS);
      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
      const intentPath = join(fixture.root, cancelIntentPath(runId));
      const intentBytes = await readFile(intentPath, "utf8");

      // Repeating the request at the store level rewrites nothing: the first
      // request wins, whatever reason or identity the repeat carries.
      const repeated = await new CancelIntentStore(fixture.root).requestCancel({
        repoId: REPO_ID,
        runId,
        reason: "cancel_requested",
        operationId: "operation-replacement"
      });
      expect(repeated).toEqual(unresolved);
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);

      // Further daemon progression keeps observing the run and never reaches
      // for a fourth interrupt.
      const observationsBefore = (await callsNamed(fixture, "codex_get_operation_status")).length;
      await waitFor(
        "further progression of the unresolved run",
        async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= observationsBefore + 3
      );
      await waitFor("the bounded diagnostic", async () => daemon.snapshot().warnings.includes(CANCEL_UNRESOLVED_WARNING));

      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
      expect(await readFile(intentPath, "utf8")).toBe(intentBytes);
      expect(await readIntent(fixture, runId)).toEqual(unresolved);
      expect(await readStatus(fixture, runId)).toMatchObject({ status: "running", completed_at: null });
      expect(await submitIdentities(fixture)).toEqual([clientRequestId(runId)]);

      daemon.requestStop("requested");
      await result;

      expect(await interruptCalls(fixture)).toHaveLength(MAX_INTERRUPT_ATTEMPTS);
      await expectMissingArtifact(join(fixture.root, runPaths(runId).lock_path));
    }, TEST_TIMEOUT_MS);
  });
});

type RepoEntry = {
  repoId: string;
  root: string;
  baseline: NonNullable<QueuedV3RunOptions["baseline"]>;
};

type Fixture = {
  tempRoot: string;
  configPath: string;
  registry: RootRegistry;
  controlPlane: FakeControlPlane;
  repo: RepoEntry;
  /** Canonical approved root, exactly the one every store writes through. */
  root: string;
};

async function createFixture(
  controlPlaneOptions: Omit<FakeControlPlaneOptions, "directory" | "name"> = {}
): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "delegation-recovery-integration-"));
  tempRoots.push(tempRoot);

  const repo = await createGitRepo(tempRoot, REPO_ID);
  const repoSections = [{ repo_id: REPO_ID, display_name: `${REPO_ID} fixture`, root: repo.root }];
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify({ repos: repoSections, limits: {} }, null, 2)}\n`, "utf8");

  const registry = await RootRegistry.fromConfig({ repos: repoSections, limits: {} });
  // The registry canonicalizes every approved root; use the same root the
  // runner writes through so relative assertions cannot drift.
  repo.root = registry.get(REPO_ID).root;

  const controlPlane = await createFakeControlPlane({ directory: tempRoot, ...controlPlaneOptions });
  return { tempRoot, configPath, registry, controlPlane, repo, root: repo.root };
}

async function createGitRepo(tempRoot: string, repoId: string): Promise<RepoEntry> {
  const root = join(tempRoot, `approved repo ${repoId}`);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n", "utf8");
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Delegation recovery integration"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "--quiet", "-m", "initial fixture"]);

  const gitService = new GitService(root);
  const status = await gitService.status();
  const changedPaths = [...new Set(status.files.flatMap((file) => [file.original_path, file.path]
    .filter((path): path is string => Boolean(path))))].sort((left, right) => left.localeCompare(right));
  return {
    repoId,
    root,
    baseline: {
      head_sha: status.head_sha,
      worktree_fingerprint: await gitService.worktreeFingerprint(),
      initial_changed_paths: changedPaths,
      initial_path_states: await gitService.pathStates(changedPaths)
    }
  };
}

function startDaemon(
  fixture: Fixture,
  overrides: Partial<DelegationRunnerSettings> = {}
): { daemon: DelegationRunnerDaemon; result: Promise<RunnerDaemonResult> } {
  const startup: RunnerStartupEnabled = {
    enabled: true,
    configPath: fixture.configPath,
    registry: fixture.registry,
    settings: {
      provider: "codex_app_server",
      repoIds: [REPO_ID],
      controlPlane: {
        executablePath: fixture.controlPlane.executablePath,
        callTimeoutMs: 5_000
      },
      scanIntervalMs: 25,
      pollIntervalMs: 50,
      heartbeatIntervalMs: 50,
      maxConcurrentTasks: 1,
      supervisorStaleAfterMs: 5_000,
      ...overrides
    }
  };
  const daemon = new DelegationRunnerDaemon({ startup, io: { stdout: () => undefined, stderr: () => undefined } });
  const started = { daemon, result: daemon.run() };
  startedDaemons.push(started);
  return started;
}

/** One queued v3 run with a RESULT and a dirty worktree, ready to be progressed. */
async function prepareRun(
  fixture: Fixture,
  runId: string,
  options: { maxRuntimeMs?: number } = {}
): Promise<void> {
  await writeQueuedV3Run(fixture.root, runId, {
    runner: "codex_app_server",
    validation: null,
    baseline: fixture.repo.baseline,
    ...(options.maxRuntimeMs === undefined ? {} : { max_runtime_ms: options.maxRuntimeMs })
  });
  await writeFile(join(fixture.root, "src", "app.ts"), "export const app = 2;\n", "utf8");
  await writeV3Result(fixture.root, runId, { changed_files: ["src/app.ts"] });
}

function createConsumer(fixture: Fixture, now?: () => Date): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.controlPlane.executablePath,
      callTimeoutMs: 5_000
    },
    ...(now === undefined ? {} : { now })
  });
  consumers.push(consumer);
  return consumer;
}

/** Claim and submit one prepared run so it is bound to a live upstream operation. */
async function prepareBoundRun(runId: string, consumer: DelegationConsumer): Promise<void> {
  await consumer.claim({ repoId: REPO_ID, runId });
  const submitted = await consumer.submitClaimed({ repoId: REPO_ID, runId });
  if ("submissionStopReason" in submitted) {
    throw new Error(`Expected a bound submission, but the run was closed pre-submit (${submitted.submissionStopReason}).`);
  }
  expect(submitted.status.status).toBe("running");
}

/** Record the stop intent exactly like the cancel entrypoint does. */
async function recordStopIntent(
  fixture: Fixture,
  runId: string,
  reason: CancelIntentReason,
  now?: () => Date
): Promise<CancelIntentRecord> {
  const binding = await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId);
  return await new CancelIntentStore(fixture.root, now).requestCancel({
    repoId: REPO_ID,
    runId,
    reason,
    operationId: binding?.operation_id ?? null
  });
}

/**
 * Leave exactly the durable state a crashed runner process leaves behind: a
 * lease that has not been refreshed since a moment no clock reaches any more.
 * The next process takes it over through the accepted stale-lease recovery
 * instead of seeing a live owner.
 */
async function crashRunner(fixture: Fixture, runId: string): Promise<void> {
  const store = new RunnerLockStore(fixture.root);
  const existing = await store.read(REPO_ID, runId);
  if (existing === undefined) throw new Error(`Expected a run lease for ${runId}.`);
  const stale = AgentRunnerLockSchema.parse({
    ...existing,
    owner_id: "crashed-runner",
    lease_token: "6ba7b810-9dad-41d1-80b4-00c04fd430c8",
    acquired_at: "2020-01-01T00:00:00.000Z",
    updated_at: "2020-01-01T00:00:00.000Z"
  });
  await writeFile(join(fixture.root, runPaths(runId).lock_path), `${JSON.stringify(stale)}\n`, "utf8");
}

/** A clock that is `aheadMs` past the wall clock: elapsed runtime without waiting. */
function clockAheadBy(aheadMs: number): () => Date {
  return () => new Date(Date.now() + aheadMs);
}

const idle = async (): Promise<void> => undefined;

function idleSignal(): AbortSignal {
  return new AbortController().signal;
}

async function readStatus(fixture: Fixture, runId: string): Promise<AgentRunnerStatus> {
  const status = await new DelegationRunStore(fixture.root).readStatus(runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return AgentRunnerStatusSchema.parse(status);
}

/** Tolerant status read for waits: an artifact mid-replacement is "not yet". */
async function readStatusQuiet(fixture: Fixture, runId: string): Promise<AgentRunnerStatus | undefined> {
  try {
    const status = await new DelegationRunStore(fixture.root).readStatus(runId);
    return status === undefined ? undefined : AgentRunnerStatusSchema.parse(status);
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

/**
 * Wait for a status the daemon has already written. The accepted daemon suites
 * gate every status read behind artifact-free evidence - a call-log entry from
 * the same pass - because on this host a read that lands inside the atomic
 * replace can make the writer's rename fail with a transient EPERM.
 */
async function waitForStatus(
  fixture: Fixture,
  runId: string,
  expected: AgentRunnerStatus["status"]
): Promise<AgentRunnerStatus> {
  return await waitForValue(`the ${expected} status`, async () => {
    const status = await readStatusQuiet(fixture, runId);
    return status?.status === expected ? status : undefined;
  });
}

/**
 * Wait for a terminal status AND its lifecycle event to be on disk. The daemon
 * writes the status before it appends the event, so a wait that only watches the
 * status can resolve inside that window under load.
 */
async function waitForTerminalEvent(
  fixture: Fixture,
  runId: string,
  expected: AgentRunnerStatus["status"],
  expectedEvents: string[]
): Promise<AgentRunnerStatus> {
  const status = await waitForValue(`the ${expected} terminal event`, async () => {
    const current = await readStatusQuiet(fixture, runId);
    if (current?.status !== expected) return undefined;
    const events = await readEvents(fixture, runId);
    return expectedEvents.every((eventType) => events.some((event) => event.event_type === eventType))
      ? current
      : undefined;
  });
  expect(eventTypes(await readEvents(fixture, runId))).toEqual(expectedEvents);
  return status;
}

/** The upstream observation a pass records after it already wrote its status. */
async function waitForFirstObservation(fixture: Fixture): Promise<void> {
  await waitFor(
    "the first upstream observation",
    async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
  );
}

async function readEvents(fixture: Fixture, runId: string): Promise<AgentRunnerEvent[]> {
  let raw: string;
  try {
    raw = await readFile(join(fixture.root, runPaths(runId).events_path), "utf8");
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

function eventTypes(events: AgentRunnerEvent[]): string[] {
  return events.map(({ event_type }) => event_type);
}

async function readIntent(fixture: Fixture, runId: string): Promise<CancelIntentRecord | undefined> {
  return await new CancelIntentStore(fixture.root).read(REPO_ID, runId);
}

async function readAttempt(fixture: Fixture, runId: string): Promise<AgentRunnerAttempt | undefined> {
  return await new DelegationAttemptStore(fixture.root).read(REPO_ID, runId);
}

async function readAttemptQuiet(fixture: Fixture, runId: string): Promise<AgentRunnerAttempt | undefined> {
  try {
    return await new DelegationAttemptStore(fixture.root).read(REPO_ID, runId);
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

async function readBinding(fixture: Fixture, runId: string) {
  return await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId);
}

async function readBudget(
  fixture: Fixture,
  runId: string,
  now?: () => Date
): Promise<DelegationRuntimeBudget> {
  const run = await new DelegationRunStore(fixture.root).readRun(runId);
  const status = await readStatus(fixture, runId);
  return await new AgentRunRuntimeReader(fixture.root, now === undefined ? {} : { now }).read(run, status, []);
}

async function readSupervisorQuiet(fixture: Fixture): Promise<AgentRunnerSupervisorState | undefined> {
  try {
    const raw = await readFile(join(fixture.root, AGENT_RUNNER_SUPERVISOR_STATE_PATH), "utf8");
    return AgentRunnerSupervisorStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

async function callsNamed(fixture: Fixture, name: string): Promise<FakeControlPlaneCall[]> {
  return (await fixture.controlPlane.readCalls()).filter((call) => call.name === name);
}

async function interruptCalls(fixture: Fixture): Promise<FakeControlPlaneCall[]> {
  return await callsNamed(fixture, "codex_interrupt_turn");
}

async function submitIdentities(fixture: Fixture): Promise<string[]> {
  return (await callsNamed(fixture, "codex_submit_task")).map((call) => String(call.args.client_request_id));
}

function clientRequestId(runId: string): string {
  return `gpt-repo:${REPO_ID}:${runId}`;
}

function runIdFor(group: string, name: string): string {
  return `2026-09-16T100000Z-recovery-${group}-${name}`;
}

/**
 * Replace the configured control-plane executable with a script that records
 * every launch attempt and fails immediately, and return the restore step. The
 * runner launches the wrapper per call, so the next launch observes the broken
 * upstream while the durable state of the previous one stays untouched.
 */
async function breakUpstream(fixture: Fixture): Promise<() => Promise<void>> {
  const original = await readFile(fixture.controlPlane.executablePath);
  await replaceFile(fixture.controlPlane.executablePath, failingUpstreamScript(attemptsPath(fixture)));
  return async () => {
    await replaceFile(fixture.controlPlane.executablePath, original);
  };
}

function attemptsPath(fixture: Fixture): string {
  return join(fixture.tempRoot, "failing-upstream.attempts");
}

function failingUpstreamScript(attempts: string): string {
  if (process.platform === "win32") {
    return ["@echo off", `>>"${attempts}" echo attempt`, "exit /b 1", ""].join("\r\n");
  }
  return ["#!/bin/sh", `echo attempt >> '${attempts.replaceAll("'", `'"'"'`)}'`, "exit 1", ""].join("\n");
}

async function failingAttempts(fixture: Fixture): Promise<number> {
  try {
    const raw = await readFile(attemptsPath(fixture), "utf8");
    return raw.split(/\r?\n/).filter(Boolean).length;
  } catch (error) {
    if (isTransientReadFailure(error)) return 0;
    throw error;
  }
}

/**
 * Swap a file through a temporary artifact. A wrapper that is still being read
 * can hold the target open on Windows, which is why the rename retries.
 */
async function replaceFile(path: string, content: string | Buffer): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, content);
    try {
      await rename(temporaryPath, path);
      return;
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      if (attempt >= 5 || !isTransientWriteFailure(error)) throw error;
      await sleep(50);
    }
  }
}

async function expectMissingArtifact(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function waitFor(
  description: string,
  condition: () => Promise<boolean>,
  timeoutMs = WAIT_TIMEOUT_MS
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

async function waitForValue<T>(
  description: string,
  read: () => Promise<T | undefined>,
  timeoutMs = WAIT_TIMEOUT_MS
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(POLL_INTERVAL_MS);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function isTransientReadFailure(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && ["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EBUSY", "EIO"].includes(String(error.code));
}

function isTransientWriteFailure(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && ["EPERM", "EACCES", "EBUSY"].includes(String(error.code));
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8"
  });
  return result.stdout;
}
