import { execFile } from "node:child_process";
import { access, chmod, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerStatusSchema,
  AgentRunnerSupervisorStateSchema,
  type AgentRunnerEvent,
  type AgentRunnerAttempt,
  type AgentRunnerStatus,
  type AgentRunnerSupervisorState
} from "../src/delegation/artifact-contracts.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { runCodexCancelCli } from "../src/cli/run-codex-cancel.js";
import { runPaths } from "../src/delegation/run-store.js";
import { AGENT_RUNNER_SUPERVISOR_STATE_PATH } from "../src/delegation/supervisor-store.js";
import {
  RUNNER_RECOVERY_EXHAUSTED,
  RUNNER_RECOVERY_GUIDANCE_REJECTED
} from "../src/delegation/recovery-policy.js";
import type { RunnerDaemonResult } from "../src/runner/runner-daemon.js";
import { ObservingDaemon } from "./fixtures/observing-daemon.js";
import type { DelegationRunnerSettings, RunnerStartupEnabled } from "../src/runner/runner-config.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import {
  createFakeControlPlane,
  type FakeControlPlane,
  type FakeControlPlaneCall,
  type FakeControlPlaneOptions
} from "./fixtures/fake-control-plane-executable.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const startedDaemons: Array<{ daemon: ObservingDaemon; result: Promise<RunnerDaemonResult> }> = [];
const TEST_TIMEOUT_MS = 90_000;
const WAIT_TIMEOUT_MS = 30_000;
/**
 * Real control-plane processes are launched per adapter connection, so every
 * wall-clock window below is a deliberate proof about launches, never a
 * statement about how fast this host can spawn a process. Run artifacts are
 * replaced through an atomic rename, and on this host a read that lands inside
 * the replacement can make the writer's rename fail with a transient EPERM, so
 * the harness reads as rarely as its bounded timeouts allow.
 */
const POLL_INTERVAL_MS = 100;
const BACKOFF_BASE_MS = 2_000;
const REPO_ID = "fixture";
/**
 * The complete tool surface an approved runner may reach. A repair, restart, or
 * worker action would appear here and fail the test that promises the runner
 * only observes.
 */
const CONTROL_PLANE_TOOLS: Record<string, true> = {
  codex_health_summary: true,
  codex_preflight_project_run: true,
  codex_get_worker_status: true,
  codex_submit_task: true,
  codex_get_operation_status: true,
  codex_list_pending_interactions: true,
  codex_answer_pending_interaction: true,
  codex_interrupt_turn: true
};

afterEach(async () => {
  vi.restoreAllMocks();
  for (const { daemon, result } of startedDaemons.splice(0)) {
    daemon.requestStop("requested");
    await result.catch(() => undefined);
  }
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("runner daemon bounded recovery", () => {
  test("freezes the claimed budget at recovery exhaustion without implying a successful start", async () => {
    const runId = "2026-09-16T122000Z-recovery-runtime";
    const fixture = await expiredFixture(runId);
    const { root } = repoOf(fixture);
    const attempt = (await readAttempt(fixture, runId))!;
    let clock = Date.parse(attempt.started_at) + 900_000;
    const now = () => new Date(clock);
    const consumer = new DelegationConsumer({ registry: fixture.registry, now });
    const runs = new AgentRunsService(root, new PathSandbox(root), { now });
    const charged = async () => (await runs.read({ repo_id: REPO_ID, run_id: runId })).run?.runtime?.active_runtime_ms;
    const input = { repoId: REPO_ID, runId };
    try {
      expect(await charged()).toBe(900_000);
      expect(await consumer.finalizeExhaustedRecovery(input)).toMatchObject({ status: "unknown" });
      clock += 3_600_000;
      expect(await charged()).toBe(900_000);
      expect(await consumer.finalizeExhaustedRecovery(input)).toBeUndefined();
      expect(await readAttempt(fixture, runId)).toMatchObject({
        state: "in_flight", runtime_active_ms: 900_000, recovery_deadline_at: attempt.recovery_deadline_at,
        recovery_attempts: attempt.recovery_attempts, recovery_last_code: attempt.recovery_last_code
      });
      expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    } finally {
      await consumer.close();
    }
  });

  test("does not exhaust an episode cleared before the lease was acquired", async () => {
    const runId = "2026-09-16T122000Z-recovery-handoff";
    const fixture = await expiredFixture(runId);
    const { root } = repoOf(fixture);
    const consumer = new DelegationConsumer({ registry: fixture.registry });
    const acquire = RunnerLockStore.prototype.acquire;
    const handoff = vi.spyOn(RunnerLockStore.prototype, "acquire").mockImplementationOnce(async function (
      this: RunnerLockStore, input
    ) {
      const store = new DelegationAttemptStore(root);
      const attempt = (await store.read(REPO_ID, runId))!;
      await store.write({
        ...attempt, recovery_attempts: 0, recovery_deadline_at: undefined,
        recovery_next_attempt_at: undefined, recovery_last_code: undefined
      });
      return acquire.call(this, input);
    });
    try {
      await expect(consumer.finalizeExhaustedRecovery({ repoId: REPO_ID, runId })).resolves.toBeUndefined();
      expect(handoff).toHaveBeenCalledOnce();
      expect((await readStatus(root, runId))?.status).toBe("claimed");
    } finally {
      handoff.mockRestore();
      await consumer.close();
    }
  });

  test("reports a release failure after exhaustion without progressing a terminal run", async () => {
    const runId = "2026-09-16T122000Z-recovery-release";
    const fixture = await expiredFixture(runId);
    const release = vi.spyOn(DelegationConsumer.prototype, "releaseOwned").mockRejectedValueOnce(new TypeError("release"));
    const events: string[] = [];
    try {
      const { daemon, result } = startDaemon(fixture, {}, (line) => events.push(line));
      await waitFor("release after exhaustion", async () => release.mock.calls.length > 0);
      daemon.requestStop("requested");
      await result;
      expect(daemonWarnings(daemon)).toEqual(expect.arrayContaining(["RUNNER_DAEMON_PASS_FAILED", RUNNER_RECOVERY_EXHAUSTED]));
      expect((await readSupervisor(fixture))?.blocked_run_ids).toContain(runId);
      expect((await readStatus(repoOf(fixture).root, runId))?.status).toBe("unknown");
      expect(events.map(line => JSON.parse(line))).toEqual([
        { timestamp: expect.any(String), event: "runner_admitted", run_id: runId, kind: "recoverable" },
        { timestamp: expect.any(String), event: "runner_terminal", run_id: runId, status: "unknown", code: RUNNER_RECOVERY_EXHAUSTED }
      ]);
      expect(await fixture.controlPlane.readLaunches()).toEqual([]);
      expect(release).toHaveBeenCalledOnce();
    } finally {
      release.mockRestore();
    }
  });

  test("records one attempt for a transient outage, holds the launches, and resets on a healthy answer", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const runId = "2026-09-16T120000Z-recovery-backoff";
    await prepareRun(fixture, runId);
    const { root } = repoOf(fixture);
    const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 25 });

    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    // The first observation happens after the running-status write inside the
    // same pass, so the upstream call log is the artifact-free proof that the
    // write already landed (a read of the status artifact cannot race it).
    await waitFor(
      "the first upstream observation",
      async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
    );
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });
    // The run is bound, so its attempt checkpoint exists: that artifact is the
    // durable home the recovery episode is recorded on.
    const settled = await readAttempt(fixture, runId);
    expect(settled).toMatchObject({ state: "settled", recovery_attempts: 0 });
    expect(settled?.recovery_deadline_at).toBeUndefined();

    const restoreUpstream = await breakUpstream(fixture);
    try {
      const episode = await waitForValue("the recorded recovery attempt", async () => {
        const attempt = await readAttempt(fixture, runId);
        return attempt !== undefined && attempt.recovery_attempts > 0 ? attempt : undefined;
      });
      const recordedAttempts = episode.recovery_attempts;
      // One transient failure, one recorded attempt: a second failure cannot
      // happen inside the backoff the first one scheduled, and this capture
      // happens well inside it.
      expect(recordedAttempts).toBe(1);
      expect(episode.recovery_last_code).toMatch(/^RUNNER_CONTROL_PLANE_/);
      // The first failure sets the window's end and schedules the first step of
      // the doubling backoff inside it.
      const deadlineAt = Date.parse(episode.recovery_deadline_at!);
      const nextAttemptAt = Date.parse(episode.recovery_next_attempt_at!);
      expect(nextAttemptAt).toBeGreaterThan(Date.now());
      expect(deadlineAt).toBeGreaterThan(nextAttemptAt);
      expect(deadlineAt - nextAttemptAt).toBeGreaterThan(14 * 60_000);

      // Inside the backoff the daemon keeps its admission and launches nothing,
      // even though its pass cadence is a few dozen milliseconds.
      const attemptsWhileDeferred = await failingAttempts(fixture);
      expect(attemptsWhileDeferred).toBe(1);
      const untilNextAttemptMs = nextAttemptAt - Date.now();
      expect(untilNextAttemptMs).toBeGreaterThan(250);
      await sleep(untilNextAttemptMs - 200);
      expect(await failingAttempts(fixture)).toBe(attemptsWhileDeferred);
      expect(await readAttempt(fixture, runId)).toMatchObject({ recovery_attempts: recordedAttempts });
      expect(daemon.snapshot()).toMatchObject({ admission: "active", activeRunId: runId });
    } finally {
      await restoreUpstream();
    }

    // The recovered upstream answers again, which ends the episode: the attempt
    // is back to zero and carries no deadline any more.
    await waitFor(
      "the recovered observation to clear the episode",
      async () => (await readAttempt(fixture, runId))?.recovery_attempts === 0,
      WAIT_TIMEOUT_MS
    );
    expect(await readAttempt(fixture, runId)).toMatchObject({ recovery_attempts: 0 });
    const cleared = await readAttempt(fixture, runId);
    expect(cleared?.recovery_deadline_at).toBeUndefined();
    expect(cleared?.recovery_next_attempt_at).toBeUndefined();
    expect(cleared?.recovery_last_code).toBeUndefined();
    await waitFor("the recovered upstream", async () => daemon.snapshot().upstreamStatus === "healthy", WAIT_TIMEOUT_MS);
    // One logical operation, no exhaustion, no rejected guidance, no interrupt.
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${runId}`]);
    expect(await readStatus(root, runId)).toMatchObject({ status: "running", completed_at: null });

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(daemon.snapshot().warnings.filter((code) => code === RUNNER_RECOVERY_EXHAUSTED)).toEqual([]);
    await expectNoInterrupts(fixture);
    await expectMissingArtifact(join(root, runPaths(runId).lock_path));
  }, TEST_TIMEOUT_MS);

  test("keeps the episode and its absolute window across a restart", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const runId = "2026-09-16T121000Z-recovery-restart";
    await prepareRun(fixture, runId);
    const { root } = repoOf(fixture);
    const first = startDaemon(fixture, { scanIntervalMs: 25 });

    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    // The first observation proves the running-status write already happened,
    // without reading the status artifact while it is being replaced.
    await waitFor(
      "the first upstream observation",
      async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
    );
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });

    const restoreUpstream = await breakUpstream(fixture);
    try {
      const episode = await waitForValue("the recorded recovery attempt", async () => {
        const attempt = await readAttempt(fixture, runId);
        return attempt !== undefined && attempt.recovery_attempts > 0 ? attempt : undefined;
      });
      const recordedAttempts = episode.recovery_attempts;
      const deadline = episode.recovery_deadline_at;

      first.daemon.requestStop("requested");
      expect(first.daemon.snapshot().status).toBe("stopping");
      await first.result;

      // A stopped daemon rewrites nothing it does not own: the episode, its
      // deadline, and the scheduled retry are exactly what the first instance
      // recorded.
      const afterStop = await readAttempt(fixture, runId);
      expect(afterStop).toMatchObject({
        recovery_attempts: recordedAttempts,
        recovery_deadline_at: deadline,
        recovery_next_attempt_at: episode.recovery_next_attempt_at
      });

      const second = startDaemon(fixture, { scanIntervalMs: 25 });
      // The restart resumes the same window instead of opening a new one: the
      // scheduled retry is still in the future, so nothing is launched yet,
      // whichever pass of the fresh instance comes around first.
      const restartNextAttemptAt = Date.parse(episode.recovery_next_attempt_at!);
      const attemptsAtRestart = await failingAttempts(fixture);
      const untilNextAttemptMs = restartNextAttemptAt - Date.now();
      expect(untilNextAttemptMs).toBeGreaterThan(250);
      await sleep(Math.min(untilNextAttemptMs - 200, 1_000));
      expect(await failingAttempts(fixture)).toBe(attemptsAtRestart);
      expect(await readAttempt(fixture, runId)).toMatchObject({
        recovery_attempts: recordedAttempts,
        recovery_deadline_at: deadline
      });

      // The next failure happens only once the backoff elapsed, increments the
      // recorded count, and keeps the deadline the first failure set.
      const secondFailure = await waitForValue("the next recorded attempt", async () => {
        const attempt = await readAttempt(fixture, runId);
        return attempt !== undefined && attempt.recovery_attempts > recordedAttempts ? attempt : undefined;
      }, WAIT_TIMEOUT_MS);
      expect(secondFailure.recovery_attempts).toBe(recordedAttempts + 1);
      expect(secondFailure.recovery_deadline_at).toBe(deadline);
      // That failure was scheduled with a delay no shorter than the backoff's
      // first step, measured from a failure that could not happen before the
      // previous schedule: the doubling never retries earlier than the step
      // before it.
      expect(Date.parse(secondFailure.recovery_next_attempt_at!) - restartNextAttemptAt)
        .toBeGreaterThanOrEqual(BACKOFF_BASE_MS);

      second.daemon.requestStop("requested");
      await second.result;
    } finally {
      await restoreUpstream();
    }

    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${runId}`]);
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("binds the recovery window on a first-contact outage and exhausts it", async () => {
    const fixture = await createFixture({ scenario: "broken-health", pollRecommended: false });
    const runId = "2026-09-16T122500Z-recovery-first-contact";
    await prepareRun(fixture, runId);
    const { root } = repoOf(fixture);
    const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 25 });

    // The run is claimed but never submitted, and the first contact with the
    // broken control plane is what creates the checkpoint the episode lives on.
    const episode = await waitForValue("the first-contact episode", async () => {
      const attempt = await readAttempt(fixture, runId);
      return attempt !== undefined && attempt.recovery_attempts > 0 ? attempt : undefined;
    });
    expect(episode.state).toBe("in_flight");
    expect(episode.recovery_last_code).toMatch(/^RUNNER_CONTROL_PLANE_/);
    const nextAttemptAt = Date.parse(episode.recovery_next_attempt_at!);
    const deadlineAt = Date.parse(episode.recovery_deadline_at!);
    expect(nextAttemptAt).toBeGreaterThan(Date.now());
    expect(deadlineAt - nextAttemptAt).toBeGreaterThan(14 * 60_000);
    // The checkpoint carries the run's own start, so the runtime budget stays
    // anchored to the claim instead of the retry.
    expect(episode.started_at).toBe((await readStatus(root, runId))?.started_at);
    // Nothing was submitted: the outage is the only thing the window records.
    expect(await submitIdentities(fixture)).toEqual([]);

    // Inside the backoff the daemon launches nothing, however often its pass
    // cadence comes around.
    const untilNextAttemptMs = nextAttemptAt - Date.now();
    expect(untilNextAttemptMs).toBeGreaterThan(250);
    const launchesWhileDeferred = (await fixture.controlPlane.readLaunches()).length;
    await sleep(untilNextAttemptMs - 200);
    expect((await fixture.controlPlane.readLaunches()).length).toBe(launchesWhileDeferred);
    expect(await readAttempt(fixture, runId)).toMatchObject({ recovery_attempts: episode.recovery_attempts });

    await expireOnNextRecoveryCheck(fixture, runId);

    const failed = await waitForValue("the exhausted run to become terminal", async () => {
      const status = await readStatus(root, runId);
      return status?.status === "unknown" ? status : undefined;
    }, WAIT_TIMEOUT_MS);
    expect(failed.completed_at).not.toBeNull();

    daemon.requestStop("requested");
    await result;

    // Exactly one terminal event, and its only payload is the bounded code. It
    // is asserted after the daemon stops, so the events artifact is stable.
    const failedEvents = (await readEvents(fixture, runId)).filter((event) => event.event_type === "unknown");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]!.summary).toBe(RUNNER_RECOVERY_EXHAUSTED);

    // The bounded window ended a run that never reached upstream: nothing was
    // submitted, nothing was interrupted, and the run ended exactly once.
    expect(await submitIdentities(fixture)).toEqual([]);
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("ends an expired recovery window as unknown without resubmitting or losing the binding", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const runId = "2026-09-16T122000Z-recovery-exhausted";
    await prepareRun(fixture, runId);
    const { root } = repoOf(fixture);
    const first = startDaemon(fixture, { scanIntervalMs: 25 });

    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    // The first observation proves the running-status write already happened,
    // without reading the status artifact while it is being replaced.
    await waitFor(
      "the first upstream observation",
      async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
    );
    const running = await readStatus(root, runId);
    if (running === undefined || running.status !== "running") {
      throw new Error("Expected a running status before the episode expired.");
    }
    const bindingBefore = await new ControlPlaneStateStore(root).read(REPO_ID, runId);
    expect(bindingBefore?.operation_id).not.toBeNull();

    first.daemon.requestStop("requested");
    await first.result;

    // Simulate the elapsed window: the bounded episode the runner recorded is
    // now past its deadline. Everything else about the run is untouched.
    const expired = await expireRecoveryWindow(fixture, runId);

    const second = startDaemon(fixture, { scanIntervalMs: 25 });
    const failed = await waitForValue("the exhausted run to become terminal", async () => {
      const status = await readStatus(root, runId);
      return status?.status === "unknown" ? status : undefined;
    }, WAIT_TIMEOUT_MS);

    expect(failed).toMatchObject({ status: "unknown" });
    expect(failed.revision).toBe(running.revision + 1);
    expect(failed.completed_at).not.toBeNull();

    // The decision is published through the bounded warning channel, and the
    // binding plus the episode stay exactly as they were: the upstream
    // operation is still observable and its id was never rewritten.
    await waitFor(
      "the exhausted code in the supervisor warnings",
      async () => (await readSupervisor(fixture))?.warnings.includes(RUNNER_RECOVERY_EXHAUSTED) === true,
      WAIT_TIMEOUT_MS
    );
    expect(daemonWarnings(second.daemon)).toContain(RUNNER_RECOVERY_EXHAUSTED);
    const bindingAfter = await new ControlPlaneStateStore(root).read(REPO_ID, runId);
    expect(bindingAfter?.operation_id).toBe(bindingBefore?.operation_id);
    expect(await readAttempt(fixture, runId)).toMatchObject({
      recovery_attempts: expired.recovery_attempts,
      recovery_deadline_at: expired.recovery_deadline_at,
      recovery_last_code: expired.recovery_last_code
    });

    // A terminal run is never resubmitted, and nothing was interrupted: the one
    // logical operation the run already had is the only one it ever gets.
    await sleep(300);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${runId}`]);
    expect(await readStatus(root, runId)).toMatchObject({ status: "unknown" });

    second.daemon.requestStop("requested");
    await second.result;

    // The status is written before its event. Read the completed event log after shutdown.
    const failedEvents = (await readEvents(fixture, runId)).filter((event) => event.event_type === "unknown");
    expect(failedEvents).toHaveLength(1);
    expect(failedEvents[0]!.summary).toBe(RUNNER_RECOVERY_EXHAUSTED);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${runId}`]);
    await expectNoInterrupts(fixture);
    await expectMissingArtifact(join(root, runPaths(runId).lock_path));
  }, TEST_TIMEOUT_MS);

  test("blocks replacement work in a repository until an operator clears the block", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const exhaustedRunId = "2026-09-16T124000Z-recovery-blocked";
    const replacementRunId = "2026-09-16T124100Z-recovery-replacement";
    await prepareRun(fixture, exhaustedRunId);
    const { root } = repoOf(fixture);
    const first = startDaemon(fixture, { scanIntervalMs: 25 });

    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    await waitFor(
      "the first upstream observation",
      async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
    );
    first.daemon.requestStop("requested");
    await first.result;
    await expireRecoveryWindow(fixture, exhaustedRunId);

    const second = startDaemon(fixture, { scanIntervalMs: 25 });
    const failed = await waitForValue("the exhausted run to become terminal", async () => {
      const status = await readStatus(root, exhaustedRunId);
      return status?.status === "unknown" ? status : undefined;
    }, WAIT_TIMEOUT_MS);
    expect(failed).toMatchObject({ status: "unknown" });

    // The block is durable and names exactly the run whose window expired: its
    // upstream operation may still be live, so the repository stays closed.
    const blocked = await waitForValue("the published admission block", async () => {
      const state = await readSupervisor(fixture);
      return state?.blocked_run_ids.includes(exhaustedRunId) === true ? state : undefined;
    }, WAIT_TIMEOUT_MS);
    expect(blocked.blocked_run_ids).toEqual([exhaustedRunId]);
    // Status is written before the event. Publishing the block waits for both writes.
    const failedEvents = (await readEvents(fixture, exhaustedRunId)).filter((event) => event.event_type === "unknown");
    expect(failedEvents.map((event) => event.summary)).toEqual([RUNNER_RECOVERY_EXHAUSTED]);

    // A second run of the same repository is queued while the block stands. The
    // pass simply finds no candidate: the run is never submitted, no upstream
    // launch happens for it, and the daemon holds no admission at all.
    await prepareRun(fixture, replacementRunId);
    const launchesWhileBlocked = (await fixture.controlPlane.readLaunches()).length;
    await sleep(600);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${exhaustedRunId}`]);
    expect((await fixture.controlPlane.readLaunches()).length).toBe(launchesWhileBlocked);
    expect(second.daemon.snapshot()).toMatchObject({ admission: "idle", activeRunId: null });
    expect((await readSupervisor(fixture))?.blocked_run_ids).toEqual([exhaustedRunId]);

    // The block lives in the record, not in memory: a restart cannot forget it.
    second.daemon.requestStop("requested");
    await second.result;
    const third = startDaemon(fixture, { scanIntervalMs: 25 });
    await sleep(600);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_ID}:${exhaustedRunId}`]);
    expect((await readSupervisor(fixture))?.blocked_run_ids).toEqual([exhaustedRunId]);

    // Only an explicit operator reconciliation clears it, and it clears exactly
    // the ended run's id. The replacement run is admitted on the next pass while
    // the ended run keeps its single operation.
    const lines: string[] = [];
    const errors: string[] = [];
    const code = await runCodexCancelCli(
      ["--config", fixture.configPath, "--repo", REPO_ID, "--run", exhaustedRunId, "--clear-admission-block"],
      { cwd: fixture.tempRoot, stdout: (line) => lines.push(line), stderr: (line) => errors.push(line) }
    );
    expect(errors).toEqual([]);
    expect(code).toBe(0);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toEqual({
      repo_id: REPO_ID,
      run_id: exhaustedRunId,
      admission_block: "cleared",
      blocked_run_ids: []
    });

    await waitFor(
      "the replacement run to be admitted and submitted",
      async () => (await submitIdentities(fixture)).length === 2,
      WAIT_TIMEOUT_MS
    );
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_ID}:${exhaustedRunId}`,
      `gpt-repo:${REPO_ID}:${replacementRunId}`
    ]);
    expect(await readStatus(root, exhaustedRunId)).toMatchObject({ status: "unknown" });
    expect((await readSupervisor(fixture))?.blocked_run_ids).toEqual([]);

    third.daemon.requestStop("requested");
    await third.result;
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("keeps admitting work for a repository that has no admission block", async () => {
    const otherRepoId = "fixture-other";
    const fixture = await createFixture(
      { scenario: "operation-status-running", pollRecommended: false },
      [REPO_ID, otherRepoId]
    );
    const exhaustedRunId = "2026-09-16T125000Z-recovery-blocked";
    const otherRunId = "2026-09-16T125100Z-recovery-other";
    await prepareRun(fixture, exhaustedRunId);
    const first = startDaemon(fixture, { scanIntervalMs: 25 });

    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    await waitFor(
      "the first upstream observation",
      async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1
    );
    first.daemon.requestStop("requested");
    await first.result;
    await expireRecoveryWindow(fixture, exhaustedRunId);

    const second = startDaemon(fixture, { scanIntervalMs: 25 });
    await waitForValue("the exhausted run to become terminal", async () => {
      const status = await readStatus(repoOf(fixture).root, exhaustedRunId);
      return status?.status === "unknown" ? status : undefined;
    }, WAIT_TIMEOUT_MS);
    await waitFor(
      "the published admission block",
      async () => (await readSupervisor(fixture))?.blocked_run_ids.includes(exhaustedRunId) === true,
      WAIT_TIMEOUT_MS
    );

    // The block is repository-scoped: a second repository configures no block,
    // publishes none, and still has its queued run admitted and submitted.
    await prepareRun(fixture, otherRunId, otherRepoId);
    await waitFor(
      "the other repository's submission",
      async () => (await submitIdentities(fixture)).includes(`gpt-repo:${otherRepoId}:${otherRunId}`),
      WAIT_TIMEOUT_MS
    );
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_ID}:${exhaustedRunId}`,
      `gpt-repo:${otherRepoId}:${otherRunId}`
    ]);
    expect((await readSupervisor(fixture, otherRepoId))?.blocked_run_ids).toEqual([]);
    expect((await readSupervisor(fixture))?.blocked_run_ids).toEqual([exhaustedRunId]);

    second.daemon.requestStop("requested");
    await second.result;
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_ID}:${exhaustedRunId}`,
      `gpt-repo:${otherRepoId}:${otherRunId}`
    ]);
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("a healthy serial poll supersedes another repository's outage without clearing its admission block", async () => {
    const otherRepoId = "fixture-other";
    const fixture = await createFixture(
      { scenario: "broken-health", pollRecommended: true, recommendedPollAfterSeconds: 30 },
      [REPO_ID, otherRepoId]
    );
    const failedRun = "2026-09-16T125200Z-recovery-outage";
    const healthyRun = "2026-09-16T125300Z-recovery-healthy";
    await prepareRun(fixture, failedRun);
    const { daemon, result } = startDaemon(fixture);
    await waitFor("the first repository's outage", async () =>
      (await readSupervisor(fixture))?.upstream_status === "degraded");

    await expireOnNextRecoveryCheck(fixture, failedRun);
    await fixture.controlPlane.setScenario("operation-status-running");
    await prepareRun(fixture, healthyRun, otherRepoId);
    await waitFor("the second repository's long poll", async () =>
      (await readSupervisor(fixture, otherRepoId))?.active_run_id === healthyRun);
    expect(daemon.snapshot()).toMatchObject({ status: "running", upstreamStatus: "healthy" });
    expect(await readSupervisor(fixture, otherRepoId)).toMatchObject({ status: "running", upstream_status: "healthy" });
    await waitFor("the shared upstream recovery", async () =>
      (await readSupervisor(fixture))?.upstream_status === "healthy");
    expect(await readSupervisor(fixture)).toMatchObject({
      status: "ready", active_run_id: null, blocked_run_ids: [failedRun]
    });

    daemon.requestStop("requested");
    await result;
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${otherRepoId}:${healthyRun}`]);
  }, TEST_TIMEOUT_MS);

  test("records rejected guidance as a bounded warning and executes nothing", async () => {
    const fixture = await createFixture({ scenario: "operation-status-repair-guidance", pollRecommended: false });
    const runId = "2026-09-16T123000Z-recovery-guidance";
    await prepareRun(fixture, runId);
    const { root } = repoOf(fixture);
    const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 50 });

    await waitFor(
      "the rejected guidance code",
      async () => daemon.snapshot().warnings.includes(RUNNER_RECOVERY_GUIDANCE_REJECTED),
      WAIT_TIMEOUT_MS
    );
    // The guidance asked for a repair and the runner only observed: the whole
    // upstream surface stays inside the approved tool set.
    const calls = await fixture.controlPlane.readCalls();
    expect(calls.filter(({ name }) => CONTROL_PLANE_TOOLS[name] !== true)).toEqual([]);
    expect(calls.filter(({ name }) => /repair|restart|worker|autostart/i.test(name))).toEqual([
      { name: "codex_get_worker_status", args: { runner: "codex_app_server" } }
    ]);
    // Guidance never becomes a lifecycle decision either: the run it describes
    // is still running exactly as upstream reported it.
    expect(await readStatus(root, runId)).toMatchObject({ status: "running", completed_at: null });
    expect(await readAttempt(fixture, runId)).toMatchObject({ recovery_attempts: 0 });

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(daemonWarnings(daemon)).toContain(RUNNER_RECOVERY_GUIDANCE_REJECTED);
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);
});

type RepoEntry = {
  repoId: string;
  root: string;
};

type Fixture = {
  tempRoot: string;
  configPath: string;
  registry: RootRegistry;
  controlPlane: FakeControlPlane;
  repos: Map<string, RepoEntry>;
};

async function createFixture(
  controlPlaneOptions: Omit<FakeControlPlaneOptions, "directory" | "name">,
  repoIds: string[] = [REPO_ID]
): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "runner-daemon-recovery-"));
  tempRoots.push(tempRoot);

  const repos = new Map<string, RepoEntry>();
  for (const repoId of repoIds) {
    repos.set(repoId, await createGitRepo(tempRoot, repoId));
  }
  const repoSections = [...repos.values()].map(({ repoId, root }) => ({
    repo_id: repoId,
    display_name: `${repoId} fixture`,
    writes: runnerWrites,
    root
  }));
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify({ repos: repoSections, limits: {} }, null, 2)}\n`, "utf8");

  const registry = await RootRegistry.fromConfig({ repos: repoSections, limits: {} });
  for (const entry of repos.values()) {
    // The registry canonicalizes every approved root; use the same root the
    // runner writes through so relative assertions cannot drift.
    entry.root = registry.get(entry.repoId).root;
  }

  const controlPlane = await createFakeControlPlane({ directory: tempRoot, ...controlPlaneOptions });
  return { tempRoot, configPath, registry, controlPlane, repos };
}

async function createGitRepo(tempRoot: string, repoId: string): Promise<RepoEntry> {
  const root = join(tempRoot, `approved repo ${repoId}`);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n", "utf8");
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Runner daemon recovery"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "--quiet", "-m", "initial fixture"]);

  return { repoId, root };
}

function startDaemon(
  fixture: Fixture,
  overrides: Partial<DelegationRunnerSettings> = {},
  stderr?: (line: string) => void
): { daemon: ObservingDaemon; result: Promise<RunnerDaemonResult> } {
  const startup: RunnerStartupEnabled = {
    enabled: true,
    configPath: fixture.configPath,
    registry: fixture.registry,
    settings: {
      provider: "codex_app_server",
      repoIds: [...fixture.repos.keys()],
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
  const daemon = new ObservingDaemon({ startup, io: { stderr } });
  const started = { daemon, result: daemon.run() };
  startedDaemons.push(started);
  return started;
}

async function prepareRun(fixture: Fixture, runId: string, repoId: string = REPO_ID): Promise<void> {
  const { root } = repoOf(fixture, repoId);
  await writeQueuedV3Run(root, runId, {
    runner: "codex_app_server",
    // The fixture defaults to `fixture`; the manifest must name the repository
    // it actually lives in or the runner treats it as a foreign artifact.
    repo_id: repoId
  });
}

function repoOf(fixture: Fixture, repoId: string = REPO_ID): RepoEntry {
  const entry = fixture.repos.get(repoId);
  if (entry === undefined) throw new Error(`Unknown fixture repository ${repoId}.`);
  return entry;
}

async function expiredFixture(runId: string): Promise<Fixture> {
  const fixture = await createFixture({ scenario: "broken-health" });
  await prepareRun(fixture, runId);
  const { root } = repoOf(fixture);
  const consumer = new DelegationConsumer({ registry: fixture.registry });
  try {
    const { status } = await consumer.claim({ repoId: REPO_ID, runId });
    await new ControlPlaneStateStore(root).create({ repo_id: REPO_ID, run_id: runId, provider: "codex_app_server" });
    await new DelegationAttemptStore(root).beginStart(REPO_ID, runId, status.started_at ?? undefined, "codex_app_server");
    await expireRecoveryWindow(fixture, runId);
  } finally {
    await consumer.close();
  }
  return fixture;
}

// A live serial daemon reads the checkpoint every pass. Replace it just before
// its next read so an open handle cannot block the atomic rename on Windows.
async function expireOnNextRecoveryCheck(fixture: Fixture, runId: string): Promise<void> {
  const read = DelegationAttemptStore.prototype.read;
  let expiry: Promise<AgentRunnerAttempt> | undefined;
  const check = vi.spyOn(DelegationAttemptStore.prototype, "read").mockImplementation(async function (
    this: DelegationAttemptStore, repoId, id
  ) {
    if (repoId === REPO_ID && id === runId) {
      check.mockRestore();
      expiry = expireRecoveryWindow(fixture, runId);
      await expiry;
    }
    return read.call(this, repoId, id);
  });
  // Surface fixture write failures here rather than as a daemon timeout.
  await waitForValue("the next recovery check", async () => expiry);
}

/**
 * Simulate an elapsed recovery window: the bounded episode the runner recorded
 * is now past its deadline. Everything else about the run is untouched.
 */
async function expireRecoveryWindow(fixture: Fixture, runId: string): Promise<AgentRunnerAttempt> {
  const store = new DelegationAttemptStore(repoOf(fixture).root);
  const attempt = await store.read(REPO_ID, runId);
  if (attempt === undefined) throw new Error("Expected a durable attempt checkpoint.");
  return store.write({
    ...attempt,
    updated_at: undefined,
    recovery_attempts: 3,
    recovery_deadline_at: new Date(Date.now() - 60_000).toISOString(),
    recovery_next_attempt_at: new Date(Date.now() - 30_000).toISOString(),
    recovery_last_code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED"
  });
}

/**
 * Replace the configured control-plane executable with a script that records
 * every launch attempt and fails immediately, and return the restore step. A
 * failing launch is exactly the transient shape the runner must retry inside
 * its bounded window.
 */
async function breakUpstream(fixture: Fixture): Promise<() => Promise<void>> {
  const original = await readFile(fixture.controlPlane.executablePath);
  const attemptsPath = join(fixture.tempRoot, "failing-upstream.attempts");
  await replaceFile(fixture.controlPlane.executablePath, failingUpstreamScript(attemptsPath));
  return async () => {
    await replaceFile(fixture.controlPlane.executablePath, original);
  };
}

function failingUpstreamScript(attemptsPath: string): string {
  if (process.platform === "win32") {
    return ["@echo off", `>>"${attemptsPath}" echo attempt`, "exit /b 1", ""].join("\r\n");
  }
  return ["#!/bin/sh", `echo attempt >> '${attemptsPath.replaceAll("'", `'"'"'`)}'`, "exit 1", ""].join("\n");
}

async function failingAttempts(fixture: Fixture): Promise<number> {
  try {
    const raw = await readFile(join(fixture.tempRoot, "failing-upstream.attempts"), "utf8");
    return raw.split(/\r?\n/).filter(Boolean).length;
  } catch (error) {
    if (isTransientReadFailure(error)) return 0;
    throw error;
  }
}

/**
 * Swap a file through a temporary artifact. The daemon launches the wrapper per
 * call, so the next launch observes the switch; a batch file that is still being
 * read can hold the target open on Windows, which is why the rename retries.
 */
async function replaceFile(path: string, content: string | Buffer): Promise<void> {
  const mode = process.platform === "win32" ? undefined : (await stat(path)).mode & 0o777;
  for (let attempt = 0; ; attempt += 1) {
    const temporaryPath = `${path}.${process.pid}.${attempt}.tmp`;
    await writeFile(temporaryPath, content);
    if (mode !== undefined) await chmod(temporaryPath, mode);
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

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus | undefined> {
  let raw: string;
  try {
    raw = await readFile(join(root, runPaths(runId).status_path), "utf8");
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
  const parsed = AgentRunnerStatusSchema.safeParse(JSON.parse(raw));
  return parsed.success ? parsed.data : undefined;
}

async function readEvents(fixture: Fixture, runId: string): Promise<AgentRunnerEvent[]> {
  const { root } = repoOf(fixture);
  let raw: string;
  try {
    raw = await readFile(join(root, runPaths(runId).events_path), "utf8");
  } catch (error) {
    if (isTransientReadFailure(error)) return [];
    throw error;
  }
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function readAttempt(fixture: Fixture, runId: string): Promise<AgentRunnerAttempt | undefined> {
  const { root } = repoOf(fixture);
  try {
    return await new DelegationAttemptStore(root).read(REPO_ID, runId);
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

async function readSupervisor(
  fixture: Fixture,
  repoId: string = REPO_ID
): Promise<AgentRunnerSupervisorState | undefined> {
  const { root } = repoOf(fixture, repoId);
  try {
    const raw = await readFile(join(root, AGENT_RUNNER_SUPERVISOR_STATE_PATH), "utf8");
    return AgentRunnerSupervisorStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

/**
 * Daemon codes only, with the publication codes that a contended host can
 * produce without breaking any contract filtered out, exactly like the
 * deterministic daemon tests do.
 */
const PUBLISH_TRANSIENT_WARNINGS: Record<string, true> = {
  RUNNER_SUPERVISOR_PUBLISH_FAILED: true,
  RUNNER_DAEMON_ACTIVE: true,
  RUNNER_LEASE_REFRESH_FAILED: true
};

function daemonWarnings(daemon: ObservingDaemon): string[] {
  return daemon.snapshot().warnings.filter((code) => PUBLISH_TRANSIENT_WARNINGS[code] !== true);
}

async function callsNamed(fixture: Fixture, name: string): Promise<FakeControlPlaneCall[]> {
  return (await fixture.controlPlane.readCalls()).filter((call) => call.name === name);
}

async function submitIdentities(fixture: Fixture): Promise<string[]> {
  return (await callsNamed(fixture, "codex_submit_task"))
    .map((call) => String(call.args.client_request_id));
}

async function expectNoInterrupts(fixture: Fixture): Promise<void> {
  expect(await callsNamed(fixture, "codex_interrupt_turn")).toEqual([]);
}

async function expectMissingArtifact(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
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

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8"
  });
  return result.stdout;
}
