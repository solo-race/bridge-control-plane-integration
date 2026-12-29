import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import {
  AGENT_RUNNER_RUNS_DIR,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerLock,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationSupervisorStore } from "../src/delegation/supervisor-store.js";
import { runPaths } from "../src/delegation/run-store.js";
import { POLL_IDLE_SLICE_MS } from "../src/runner/delegation-polling.js";
import type { RunnerDaemonResult } from "../src/runner/runner-daemon.js";
import { ObservingDaemon } from "./fixtures/observing-daemon.js";
import type { DelegationRunnerSettings, RunnerStartupEnabled } from "../src/runner/runner-config.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import { GitService } from "../src/services/git-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  createFakeControlPlane,
  type FakeControlPlane,
  type FakeControlPlaneCall,
  type FakeControlPlaneOptions
} from "./fixtures/fake-control-plane-executable.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";
import {
  writeQueuedV3Run,
  writeV3Result,
  type QueuedV3RunOptions
} from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const startedDaemons: Array<{ daemon: ObservingDaemon; result: Promise<RunnerDaemonResult> }> = [];
const TEST_TIMEOUT_MS = 90_000;
const utcTimestamp = expect.stringMatching(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
/** A stop request must land long before this window in the responsiveness tests. */
const STOP_WINDOW_MS = 5_000;
/**
 * Real control-plane processes are launched per upstream call, so a recovery
 * wait is bounded by process spawn latency on a loaded host, not by the daemon.
 */
const RECOVERY_WAIT_MS = 60_000;

afterEach(async () => {
  for (const { daemon, result } of startedDaemons.splice(0)) {
    daemon.requestStop("requested");
    await result.catch(() => undefined);
  }
  await Promise.all(tempRoots.splice(0).map(removeRepoFixture));
});

describe("runner daemon consumer loop", () => {
  test("claims, submits, and finalizes a completed run exactly once", async () => {
    const fixture = await createFixture(["fixture"], {
      statusSequence: ["accepted", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-09-15T100000Z-daemon-complete";
    await prepareRun(fixture, "fixture", runId);
    const { root } = repoOf(fixture, "fixture");
    const events: string[] = [];
    const { daemon, result } = startDaemon(fixture, {}, (line) => events.push(line));

    // The daemon owns the run from the first pass, and the slot is released
    // only after the shared finalizer persisted the terminal status. Every
    // runner artifact is read once the daemon is no longer writing it.
    await waitFor("the admitted run", async () => daemon.snapshot().activeRunId === runId);
    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    await waitFor("the completed run to release its slot", async () => daemon.snapshot().activeRunId === null);
    const scansAtCompletion = daemon.snapshot().lastScanAt;
    await waitFor("a later pass", async () => daemon.snapshot().lastScanAt !== scansAtCompletion);
    // Real control-plane processes cannot be driven by fake timers; the window
    // below is a deliberate wall-clock proof that no later pass submits again.
    const launchesAfterCompletion = (await fixture.controlPlane.readLaunches()).length;
    await sleep(200);

    expect((await fixture.controlPlane.readLaunches()).length).toBe(launchesAfterCompletion);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    await expectNoInterrupts(fixture);
    expect(daemon.snapshot()).toMatchObject({
      status: "ready",
      admission: "idle",
      activeRunId: null,
      upstreamStatus: "healthy"
    });
    expectDaemonWarnings(daemon, []);

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(finished.passes).toBeGreaterThanOrEqual(2);
    expect(events.map(line => JSON.parse(line))).toEqual([
      { timestamp: utcTimestamp, event: "runner_admitted", run_id: runId, kind: "queued" },
      { timestamp: utcTimestamp, event: "runner_terminal", run_id: runId, status: "completed" }
    ]);
    expect(finished.lastPass?.repos.map((repo) => repo.repoId)).toEqual(["fixture"]);
    expect(await readStatus(root, runId)).toMatchObject({
      status: "completed",
      result_found: true,
      revision: 3
    });
    expect(daemon.snapshot()).toMatchObject({ status: "stopped", activeRunId: null });
    expect(daemon.snapshot().lastHeartbeatAt).toEqual(expect.any(String));
    expect(await new DelegationSupervisorStore(root).read()).toMatchObject({ last_claimed_run_id: runId });
    // The lease is released on a clean stop, so a restart can recover the run.
    await expectMissingArtifact(join(root, runPaths(runId).lock_path));
    expect((await new ControlPlaneStateStore(root).read("fixture", runId))?.operation_id).not.toBeNull();
  }, TEST_TIMEOUT_MS);

  test("admits one run at a time and submits each admitted run exactly once", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const firstRun = "2026-09-15T101000Z-daemon-serial-first";
    const secondRun = "2026-09-15T101100Z-daemon-serial-second";
    await prepareRun(fixture, "fixture", firstRun);
    await prepareRun(fixture, "fixture", secondRun);
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture);

    await waitFor("the first admitted run", async () => daemon.snapshot().activeRunId === firstRun);
    await waitFor("the first submission", async () => (await submitIdentities(fixture)).length === 1);
    const scansWhileAdmitted = daemon.snapshot().lastScanAt;
    await waitFor("further passes while admitted", async () => daemon.snapshot().lastScanAt !== scansWhileAdmitted);

    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${firstRun}`]);
    // The other eligible run is never claimed while the first one is admitted.
    expect(await readStatus(root, secondRun)).toBeUndefined();
    expect(daemon.snapshot().activeRunId).toBe(firstRun);

    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor("the first run to release its slot", async () => daemon.snapshot().activeRunId === null);
    await waitFor("the second submission", async () => (await submitIdentities(fixture)).length === 2);
    await waitFor(
      "the second run to complete",
      async () => daemon.snapshot().activeRunId === null
    );

    daemon.requestStop("requested");
    await result;

    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:fixture:${firstRun}`,
      `gpt-repo:fixture:${secondRun}`
    ]);
    await expectNoInterrupts(fixture);
    expect(await readStatus(root, firstRun)).toMatchObject({ status: "completed" });
    expect(await readStatus(root, secondRun)).toMatchObject({ status: "completed" });
    expect(await new DelegationSupervisorStore(root).read()).toMatchObject({ last_claimed_run_id: secondRun });
  }, TEST_TIMEOUT_MS);

  test("refills a lost slot during a long poll and recovers both bindings ahead of queued work", async () => {
    const fixture = await createFixture(["alpha", "beta", "gamma"], {
      scenario: "operation-status-running", pollRecommended: true, recommendedPollAfterSeconds: 60
    });
    // Identical run IDs must not conflate repositories, leases or bindings.
    const runId = "2026-09-15T101000Z-parallel";
    const queued = "2026-09-15T100000Z-queued";
    const lock = (repoId: string) => join(repoOf(fixture, repoId).root, runPaths(runId).lock_path);
    const options = { maxConcurrentTasks: 2, heartbeatIntervalMs: 100 };
    await prepareRun(fixture, "alpha", runId);
    const first = startDaemon(fixture, options);
    await waitFor("alpha polling", async () => (await callsNamed(fixture, "codex_get_operation_status")).length >= 1);
    await prepareRun(fixture, "alpha", queued);
    await prepareRun(fixture, "beta", runId);
    await waitFor("beta polling alongside alpha", async () =>
      (await callsNamed(fixture, "codex_get_operation_status")).length >= 2);
    await prepareRun(fixture, "gamma", runId);
    const lastScan = first.daemon.snapshot().lastScanAt;
    await waitFor("another scan at capacity", async () => first.daemon.snapshot().lastScanAt !== lastScan);
    expect(first.daemon.snapshot().activeRuns).toEqual([
      { repoId: "alpha", runId, parked: false }, { repoId: "beta", runId, parked: false }
    ]);
    expect(await readStatus(repoOf(fixture, "gamma").root, runId)).toBeUndefined();
    expect(await readStatus(repoOf(fixture, "alpha").root, queued)).toBeUndefined();

    const betaLease = await readLease(lock("beta"));
    await installForeignLease(lock("alpha"), AgentRunnerLockSchema.parse({
      ...await readLease(lock("alpha")), owner_id: "foreign", lease_token: randomUUID()
    }));
    await waitFor("gamma to fill only the lost slot", async () =>
      (await callsNamed(fixture, "codex_get_operation_status")).length >= 3);
    expect(first.daemon.snapshot().activeRuns.map((run) => run.repoId)).toEqual(["beta", "gamma"]);
    expect(first.daemon.snapshot().warnings).toContain("RUNNER_LOCK_LOST");
    expect((await readLease(lock("beta"))).lease_token).toBe(betaLease.lease_token);
    first.daemon.requestStop("requested");
    await first.result;
    expect(first.daemon.snapshot().activeRuns).toEqual([]);
    expect((await readLease(lock("alpha"))).owner_id).toBe("foreign");
    for (const repoId of ["beta", "gamma"]) await expectMissingArtifact(lock(repoId));

    await prepareRun(fixture, "beta", queued);
    const before = (await callsNamed(fixture, "codex_get_operation_status")).length;
    const second = startDaemon(fixture, options);
    await waitFor("both recovered polls", async () =>
      (await callsNamed(fixture, "codex_get_operation_status")).length >= before + 2);
    expect(second.daemon.snapshot().activeRuns).toEqual([
      { repoId: "beta", runId, parked: false }, { repoId: "gamma", runId, parked: false }
    ]);
    second.daemon.requestStop("requested");
    await second.result;
    expect(await readStatus(repoOf(fixture, "beta").root, queued)).toBeUndefined();
    expect(await submitIdentities(fixture)).toEqual(["alpha", "beta", "gamma"].map((id) => `gpt-repo:${id}:${runId}`));
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("keeps a parked run's admission until its reply is consumed", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "answer-completed",
      pollRecommended: false
    });
    const parkedRun = "2026-09-15T102000Z-daemon-parked-first";
    const waitingRun = "2026-09-15T102100Z-daemon-parked-second";
    await prepareRun(fixture, "fixture", parkedRun);
    await prepareRun(fixture, "fixture", waitingRun);
    const { root } = repoOf(fixture, "fixture");
    // A long pass cadence keeps the parked run from racing the stop request:
    // the completion pass is followed by a one second idle interval.
    const { daemon, result } = startDaemon(fixture, {
      scanIntervalMs: 50,
      pollIntervalMs: 1_000,
      heartbeatIntervalMs: 100
    });

    await waitFor("the parked projection", async () => (await callsNamed(fixture, "codex_list_pending_interactions")).length >= 1);
    await waitFor("the admitted parked run", async () => daemon.snapshot().activeRunId === parkedRun);
    const parkedScan = daemon.snapshot().lastScanAt;
    await waitFor("further passes while parked", async () => daemon.snapshot().lastScanAt !== parkedScan);
    const laterScan = daemon.snapshot().lastScanAt;
    await waitFor("another pass while parked", async () => daemon.snapshot().lastScanAt !== laterScan);

    expect(daemon.snapshot().activeRunId).toBe(parkedRun);
    expect(daemon.snapshot().admission).toBe("parked");
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${parkedRun}`]);
    expect(await readStatus(root, waitingRun)).toBeUndefined();

    const interactionStore = new DelegationInteractionStore(root);
    const question = await waitForValue("the projected interaction question", async () => {
      try {
        return await interactionStore.readQuestion("fixture", parkedRun, 1);
      } catch {
        // The projection may still be writing; the next poll observes it.
        return undefined;
      }
    });
    await interactionStore.writeReply({
      repo_id: "fixture",
      run_id: parkedRun,
      turn_index: 1,
      question_sha256: question.sha256,
      answers: question.question.questions.map(({ question_id }) => ({ question_id, answer: "yes" }))
    });

    await waitFor(
      "the answered run to complete",
      async () => daemon.snapshot().activeRunId === null,
      TEST_TIMEOUT_MS
    );
    expect(await callsNamed(fixture, "codex_answer_pending_interaction")).toEqual([
      {
        name: "codex_answer_pending_interaction",
        args: { interaction_id: "interaction-input", answers: { "upstream-q-1": "yes" } }
      }
    ]);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${parkedRun}`]);

    daemon.requestStop("requested");
    await result;

    expect(await readStatus(root, parkedRun)).toMatchObject({ status: "completed", result_found: true });
    // The stop lands before the next pass can admit the other eligible run.
    expect(await readStatus(root, waitingRun)).toBeUndefined();
    await expectNoInterrupts(fixture);
    expect(daemon.snapshot().status).toBe("stopped");
  }, TEST_TIMEOUT_MS);

  test("keeps the cadence responsive with no work and stops promptly", async () => {
    const fixture = await createFixture(["fixture"], {});
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture);

    const scannedAt = await waitForScan(daemon);
    await waitFor("a later pass", async () => daemon.snapshot().lastScanAt !== scannedAt);
    expect(daemon.snapshot()).toMatchObject({
      status: "ready",
      activeRunId: null,
      upstreamStatus: "unknown"
    });
    expectDaemonWarnings(daemon, []);

    const stopStartedAt = Date.now();
    daemon.requestStop("requested");
    const finished = await result;

    expect(Date.now() - stopStartedAt).toBeLessThan(STOP_WINDOW_MS);
    expect(finished.stopReason).toBe("requested");
    expect(finished.passes).toBeGreaterThanOrEqual(2);
    expect(daemon.snapshot().status).toBe("stopped");
    // No candidate means no upstream process and no run artifact: the only
    // artifact this process owns is its Stage 6D supervisor state.
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);
    expect(await readdir(join(root, AGENT_RUNNER_RUNS_DIR))).toEqual([".runner-supervisor.json"]);
    expect(JSON.parse(await readFile(join(root, AGENT_RUNNER_RUNS_DIR, ".runner-supervisor.json"), "utf8")))
      .toMatchObject({ repo_id: "fixture", status: "stopped", active_run_id: null, last_claimed_run_id: null });
  }, TEST_TIMEOUT_MS);

  test("stops during a long upstream poll wait without interrupting the task", async () => {
    const fixture = await createFixture(["fixture"], {
      pollRecommended: true,
      recommendedPollAfterSeconds: 30
    });
    const runId = "2026-09-15T104000Z-daemon-long-poll";
    await prepareRun(fixture, "fixture", runId, { result: false });
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture);

    // Two launches bound the pass: the submit adapter and the poll adapter. The
    // poll then honors a 30 second recommendation, which the stop must cut
    // short. The runner status is stable from here, so it can be read safely.
    await waitFor("the long upstream poll wait", async () => (await fixture.controlPlane.readLaunches()).length === 2);
    const before = await readStatus(root, runId);
    expect(before).toMatchObject({ status: "running" });

    const stopStartedAt = Date.now();
    daemon.requestStop("requested");
    const finished = await result;

    expect(Date.now() - stopStartedAt).toBeLessThan(STOP_WINDOW_MS);
    expect(finished.stopReason).toBe("requested");
    await expectNoInterrupts(fixture);
    // Clean stop releases only the lease this daemon owns; the bound operation,
    // the runner status, and the pending task evidence stay untouched.
    await expectMissingArtifact(join(root, runPaths(runId).lock_path));
    expect(await readStatus(root, runId)).toEqual(before);
    expect((await new ControlPlaneStateStore(root).read("fixture", runId))?.operation_id).not.toBeNull();
    expect(await fixture.controlPlane.readLaunches()).toHaveLength(2);
  }, TEST_TIMEOUT_MS);

  test("converges a restarted daemon on the existing binding", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T105000Z-daemon-restart";
    await prepareRun(fixture, "fixture", runId);
    const { root } = repoOf(fixture, "fixture");
    const first = startDaemon(fixture);

    await waitFor("the first admitted run", async () => first.daemon.snapshot().activeRunId === runId);
    await waitFor("the first submission", async () => (await submitIdentities(fixture)).length === 1);
    first.daemon.requestStop("requested");
    const firstResult = await first.result;

    expect(firstResult.stopReason).toBe("requested");
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    const binding = await new ControlPlaneStateStore(root).read("fixture", runId);
    expect(binding?.operation_id).not.toBeNull();
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });

    const launchesBeforeRestart = (await fixture.controlPlane.readLaunches()).length;
    const second = startDaemon(fixture);
    await waitFor(
      "the second daemon to recover the binding",
      async () => (await fixture.controlPlane.readLaunches()).length > launchesBeforeRestart
    );
    await waitFor("the recovered admission", async () => second.daemon.snapshot().activeRunId === runId);
    const scansAfterRecovery = second.daemon.snapshot().lastScanAt;
    await waitFor("further passes after recovery", async () => second.daemon.snapshot().lastScanAt !== scansAfterRecovery);

    // Recovery inspects the existing binding and never claims or submits again.
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);

    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor("the recovered run to release its slot", async () => second.daemon.snapshot().activeRunId === null);
    second.daemon.requestStop("requested");
    await second.result;

    expect(await new DelegationSupervisorStore(root).read()).toMatchObject({ last_claimed_run_id: null });
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    expect((await new ControlPlaneStateStore(root).read("fixture", runId))?.operation_id).toBe(binding?.operation_id);
    expect(await readStatus(root, runId)).toMatchObject({ status: "completed" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("releases a lost admission and re-admits the run after the lease frees up", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T106000Z-daemon-lease-loss";
    await prepareRun(fixture, "fixture", runId);
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture, { heartbeatIntervalMs: 20 });

    await waitFor("the admitted run", async () => daemon.snapshot().activeRunId === runId);
    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    // The submitting pass has written its status; later passes only cache
    // upstream state, so the runner status artifact is stable from here.
    const scansBeforeLoss = daemon.snapshot().lastScanAt;
    await waitFor("a later pass", async () => daemon.snapshot().lastScanAt !== scansBeforeLoss);
    const before = await readStatus(root, runId);
    expect(before).toMatchObject({ status: "running" });

    const lockPath = join(root, runPaths(runId).lock_path);
    const owned = await readLease(lockPath);
    await installForeignLease(lockPath, AgentRunnerLockSchema.parse({
      ...owned,
      owner_id: "foreign-runner",
      lease_token: randomUUID(),
      acquired_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }));

    await waitFor(
      "the admission to be released",
      async () => daemon.snapshot().activeRunId === null,
      RECOVERY_WAIT_MS
    );
    expect(daemon.snapshot().warnings).toContain("RUNNER_LOCK_LOST");
    expect(daemon.snapshot().admission).toBe("idle");
    // The daemon never steals, rewrites, or deletes another owner's lease.
    expect(await readLease(lockPath)).toMatchObject({ owner_id: "foreign-runner" });
    expect(await readStatus(root, runId)).toEqual(before);

    const scansWhileForeign = daemon.snapshot().lastScanAt;
    await waitFor("further passes while the foreign owner holds the lease", async () => daemon.snapshot().lastScanAt !== scansWhileForeign);
    expect(daemon.snapshot().activeRunId).toBeNull();

    // The competing owner releases the lease, which frees the same run for this
    // instance: it recovers its ownership and needs no second submission.
    await rm(lockPath, { force: true });
    await waitFor(
      "the same instance to re-admit the run after the lease frees up",
      async () => (await leaseExists(lockPath)) && daemon.snapshot().activeRunId === runId,
      RECOVERY_WAIT_MS
    );
    expect(daemon.snapshot().admission).toBe("active");
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);

    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor(
      "the re-admitted run to complete",
      async () => daemon.snapshot().activeRunId === null,
      RECOVERY_WAIT_MS
    );
    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    expect(await readStatus(root, runId)).toMatchObject({ status: "completed" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("keeps a run whose lease file was deleted progressing with one submit", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T108000Z-daemon-lease-deleted";
    await prepareRun(fixture, "fixture", runId);
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture, { heartbeatIntervalMs: 20 });

    await waitFor("the admitted run", async () => daemon.snapshot().activeRunId === runId);
    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    const lockPath = join(root, runPaths(runId).lock_path);
    const scansBeforeLoss = daemon.snapshot().lastScanAt;
    await waitFor("a later pass", async () => daemon.snapshot().lastScanAt !== scansBeforeLoss);

    // Deleting the lease must not poison this daemon instance. Either the next
    // lease refresh observes the gap (RUNNER_LOCK_LOST, the admission is
    // dropped, and a later pass re-admits the same run with a fresh lease) or a
    // refresh already in flight restores the lease before the gap is observed.
    // Both interleavings are accepted here; the durable contract that must hold
    // either way is that this instance keeps progressing the same run as one
    // logical operation.
    await rm(lockPath, { force: true });
    await waitFor(
      "the same instance to keep the run admitted",
      async () => (await leaseExists(lockPath)) && daemon.snapshot().activeRunId === runId,
      RECOVERY_WAIT_MS
    );
    expect(daemon.snapshot().admission).toBe("active");
    // The loss is either observed or never observed; tolerate exactly that one
    // code, never an unrelated admission, lease, discovery, or progress code.
    expectDaemonWarnings(
      daemon,
      daemon.snapshot().warnings.includes("RUNNER_LOCK_LOST") ? ["RUNNER_LOCK_LOST"] : []
    );
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);

    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor(
      "the re-admitted run to complete",
      async () => daemon.snapshot().activeRunId === null,
      RECOVERY_WAIT_MS
    );
    daemon.requestStop("requested");
    await result;

    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    expect(await readStatus(root, runId)).toMatchObject({ status: "completed" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("keeps the lease heartbeat alive during a long upstream poll wait", async () => {
    const fixture = await createFixture(["fixture"], {
      pollRecommended: true,
      recommendedPollAfterSeconds: 3
    });
    const runId = "2026-09-15T109000Z-daemon-heartbeat-slices";
    await prepareRun(fixture, "fixture", runId, { result: false });
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture, { heartbeatIntervalMs: 200 });

    // The submit adapter and the poll adapter: the pass is now inside the poll
    // wait, which recommends three seconds.
    await waitFor("the long upstream poll wait", async () => (await fixture.controlPlane.readLaunches()).length === 2);
    // Slicing is observed on the real clock, because the upstream recommendation
    // is what the daemon is waiting on.
    const heartbeats = new Set<string>();
    const watchUntil = Date.now() + POLL_IDLE_SLICE_MS * 4;
    while (Date.now() < watchUntil) {
      const at = daemon.snapshot().lastHeartbeatAt;
      if (at !== null) heartbeats.add(at);
      await sleep(25);
    }

    expect(heartbeats.size).toBeGreaterThanOrEqual(3);
    expect(daemon.snapshot().activeRunId).toBe(runId);

    const stopStartedAt = Date.now();
    daemon.requestStop("requested");
    const finished = await result;

    // The sliced wait also bounds the stop: the abort ends the current slice.
    expect(Date.now() - stopStartedAt).toBeLessThan(STOP_WINDOW_MS);
    expect(finished.stopReason).toBe("requested");
    await expectMissingArtifact(join(root, runPaths(runId).lock_path));
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("detects a foreign takeover inside a long upstream poll wait", async () => {
    const fixture = await createFixture(["fixture"], {
      pollRecommended: true,
      recommendedPollAfterSeconds: 30
    });
    const runId = "2026-09-15T110000Z-daemon-takeover-slices";
    await prepareRun(fixture, "fixture", runId, { result: false });
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture, { heartbeatIntervalMs: 200 });

    await waitFor("the long upstream poll wait", async () => (await fixture.controlPlane.readLaunches()).length === 2);
    const lockPath = join(root, runPaths(runId).lock_path);
    const owned = await readLease(lockPath);
    await installForeignLease(lockPath, AgentRunnerLockSchema.parse({
      ...owned,
      owner_id: "foreign-runner",
      lease_token: randomUUID(),
      acquired_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    }));

    // A thirty second recommendation must not hide the takeover: the heartbeat
    // between slices detects it within a few slices.
    await waitFor(
      "the takeover to be detected inside the sliced wait",
      async () => daemon.snapshot().activeRunId === null,
      POLL_IDLE_SLICE_MS * 5
    );
    expect(daemon.snapshot().warnings).toContain("RUNNER_LOCK_LOST");

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(await readLease(lockPath)).toMatchObject({ owner_id: "foreign-runner" });
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:fixture:${runId}`]);
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);

  test("logs only bounded Control Plane failure fields for the admitted run", async () => {
    const fixture = await createFixture(["fixture"], { scenario: "health-tool-error" });
    const runId = "2026-09-15T107000Z-daemon-health-error";
    await prepareRun(fixture, "fixture", runId);
    const errors: string[] = [];
    const { daemon, result } = startDaemon(fixture, {}, (line) => errors.push(line));

    await waitFor("the degraded upstream", async () => daemon.snapshot().upstreamStatus === "degraded");
    daemon.requestStop("requested");
    await result;

    expect(errors.map((line) => JSON.parse(line))).toEqual([
      { timestamp: utcTimestamp, event: "runner_admitted", run_id: runId, kind: "queued" },
      {
        timestamp: utcTimestamp,
        event: "runner_failure",
        code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
        run_id: runId,
        tool: "codex_health_summary",
        category: "upstream_error",
        upstream_code: "CODEX_STATE_BUSY"
      }
    ]);
    expect(await submitIdentities(fixture)).toEqual([]);
  }, TEST_TIMEOUT_MS);

  test("preserves the scheduler error code when a detached poll's diagnostic sink fails", async () => {
    const fixture = await createFixture(["fixture"], { scenario: "health-tool-error" });
    await prepareRun(fixture, "fixture", "2026-09-15T107000Z-sink-error");
    const { daemon, result } = startDaemon(fixture, { maxConcurrentTasks: 2 }, (line) => {
      if (JSON.parse(line).event !== "runner_failure") return;
      throw new RepoReaderError("INTERNAL_ERROR", "diagnostic sink failed");
    });

    await waitFor("the scheduler warning", async () => daemon.snapshot().warnings.includes("INTERNAL_ERROR"));
    daemon.requestStop("requested");
    await result;
    expect(daemon.snapshot().warnings).toContain("RUNNER_CONTROL_PLANE_CALL_FAILED");
    expect(daemon.snapshot().warnings).not.toContain("RUNNER_DAEMON_PASS_FAILED");
  }, TEST_TIMEOUT_MS);

  test("survives a failing upstream, keeps the admission, and backs off", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "broken-health",
      pollRecommended: false
    });
    const runId = "2026-09-15T107000Z-daemon-degraded";
    await prepareRun(fixture, "fixture", runId);
    const { root } = repoOf(fixture, "fixture");
    const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 10, pollIntervalMs: 1_500 });

    await waitFor("the degraded upstream", async () => daemon.snapshot().upstreamStatus === "degraded");
    expect(daemon.snapshot()).toMatchObject({
      status: "degraded",
      admission: "active",
      activeRunId: runId,
      warnings: ["RUNNER_CONTROL_PLANE_CALL_FAILED"]
    });

    // A failing upstream backs off instead of retrying tightly. The window is a
    // deliberate wall-clock proof, because the launches are real processes.
    await sleep(400);
    const launchesWhileDegraded = (await fixture.controlPlane.readLaunches()).length;
    await sleep(600);
    expect((await fixture.controlPlane.readLaunches()).length).toBe(launchesWhileDegraded);

    // The admission survived: once the upstream recovers, the same run is
    // submitted exactly once, without a second logical operation.
    await fixture.controlPlane.setScenario("valid");
    await waitFor("the retained admission to submit after recovery", async () => (await submitIdentities(fixture)).length === 1);

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(daemon.snapshot().status).toBe("stopped");
    expect(await new DelegationSupervisorStore(root).read()).toMatchObject({ last_claimed_run_id: runId });
    expect(await readStatus(root, runId)).toMatchObject({ status: "running" });
    await expectNoInterrupts(fixture);
  }, TEST_TIMEOUT_MS);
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
  repos: Map<string, RepoEntry>;
};

async function createFixture(
  repoIds: string[],
  controlPlaneOptions: Omit<FakeControlPlaneOptions, "directory" | "name">
): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "runner-daemon-loop-"));
  tempRoots.push(tempRoot);

  const repos = new Map<string, RepoEntry>();
  for (const repoId of repoIds) {
    repos.set(repoId, await createGitRepo(tempRoot, repoId));
  }
  const repoSections = [...repos.values()].map(({ repoId, root }) => ({
    repo_id: repoId,
    display_name: `${repoId} fixture`,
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
  await git(root, ["config", "user.name", "Runner daemon loop"]);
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
  overrides: Partial<DelegationRunnerSettings> = {},
  stderr: (line: string) => void = () => undefined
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
      scanIntervalMs: 10,
      pollIntervalMs: 10,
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

async function prepareRun(
  fixture: Fixture,
  repoId: string,
  runId: string,
  options: { result?: boolean } = {}
): Promise<void> {
  const { root, baseline } = repoOf(fixture, repoId);
  await writeQueuedV3Run(root, runId, {
    repo_id: repoId,
    runner: "codex_app_server",
    validation: null,
    baseline
  });
  await writeFile(join(root, "src", "app.ts"), "export const app = 2;\n", "utf8");
  if (options.result ?? true) {
    await writeV3Result(root, runId, { changed_files: ["src/app.ts"] });
  }
}

function repoOf(fixture: Fixture, repoId: string): RepoEntry {
  const entry = fixture.repos.get(repoId);
  if (entry === undefined) throw new Error(`Unknown fixture repository ${repoId}.`);
  return entry;
}

/**
 * Read the runner status through one bounded open. The daemon replaces the
 * artifact atomically, so an unlucky concurrent read can be rejected by the
 * platform: a transient failure means "not observable yet", never a failure.
 */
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

/**
 * Install a competing owner's lease and prove it is the one in place, retrying
 * if the daemon re-acquired its own lease in the window between the removal and
 * the replacement.
 */
async function installForeignLease(path: string, lock: AgentRunnerLock): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    await takeOverLease(path, lock);
    const installed = await readLease(path);
    if (installed.owner_id === lock.owner_id && installed.lease_token === lock.lease_token) return;
    await sleep(10);
  }
  throw new Error("The competing owner could not hold the lease.");
}

/**
 * Take the lease over the way a competing runner would: the previous lease is
 * removed and the replacement is created from a temporary file, so a concurrent
 * reader can never observe a partially written lease.
 */
async function takeOverLease(path: string, lock: AgentRunnerLock): Promise<void> {
  await rm(path, { force: true });
  for (let attempt = 0; ; attempt += 1) {
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, `${JSON.stringify(lock)}\n`, "utf8");
    try {
      await rename(temporaryPath, path);
      return;
    } catch (error) {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
      if (attempt >= 2 || !isTransientWriteFailure(error)) throw error;
      await sleep(25);
    }
  }
}

async function readLease(path: string): Promise<AgentRunnerLock> {
  return AgentRunnerLockSchema.parse(JSON.parse(await readFile(path, "utf8")));
}

async function leaseExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function isTransientReadFailure(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && ["ENOENT", "EPERM", "EACCES", "EBUSY", "EIO"].includes(String(error.code));
}

function isTransientWriteFailure(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && ["EPERM", "EACCES", "EBUSY"].includes(String(error.code));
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

/**
 * Supervisor publication is advisory evidence written through an atomic
 * replacement, so a rename that loses a race with a concurrent artifact reader
 * is transient and bounded. Admission, lease, discovery, and progress codes are
 * never excused this way.
 */
const PUBLISH_TRANSIENT_WARNINGS: Record<string, true> = {
  RUNNER_SUPERVISOR_PUBLISH_FAILED: true,
  RUNNER_DAEMON_ACTIVE: true,
  RUNNER_LEASE_REFRESH_FAILED: true
};

function expectDaemonWarnings(daemon: ObservingDaemon, forbidden: string[]): void {
  const warnings = daemon.snapshot().warnings;
  expect(warnings.filter((code) => PUBLISH_TRANSIENT_WARNINGS[code] !== true)).toEqual(forbidden);
}

async function expectMissingArtifact(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function waitFor(
  description: string,
  condition: () => Promise<boolean>,
  timeoutMs = 20_000
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await condition()) return;
    await sleep(25);
  }
  throw new Error(`Timed out waiting for ${description}.`);
}

/** Wait for the first completed scan and return its bounded timestamp. */
async function waitForScan(daemon: ObservingDaemon): Promise<string> {
  await waitFor("the first scan", async () => daemon.snapshot().lastScanAt !== null);
  return daemon.snapshot().lastScanAt!;
}

async function waitForValue<T>(
  description: string,
  read: () => Promise<T | undefined>,
  timeoutMs = 20_000
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await read();
    if (value !== undefined) return value;
    await sleep(25);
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
