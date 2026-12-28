import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { access, lstat, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AGENT_RUNNER_RUNS_DIR,
  AgentRunnerStatusSchema,
  AgentRunnerSupervisorStateSchema,
  type AgentRunnerStatus,
  type AgentRunnerSupervisorState
} from "../src/delegation/artifact-contracts.js";
import {
  SUPERVISOR_MUTEX_RELATIVE_PATH,
  AGENT_RUNNER_SUPERVISOR_STATE_PATH,
  DelegationSupervisorStore,
  type SupervisorPublishInput
} from "../src/delegation/supervisor-store.js";
import { runPaths } from "../src/delegation/run-store.js";
import { AgentRunsResultSchema } from "../src/contracts/agent-runs.contract.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import { atomicWriteJson } from "../src/runtime/fs-helpers.js";
import { DelegationRunnerDaemon, type RunnerDaemonResult } from "../src/runner/runner-daemon.js";
import type { DelegationRunnerSettings, RunnerStartupEnabled } from "../src/runner/runner-config.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { GitService } from "../src/services/git-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  createFakeControlPlane,
  type FakeControlPlane,
  type FakeControlPlaneOptions
} from "./fixtures/fake-control-plane-executable.js";
import {
  writeQueuedV3Run,
  writeV3Result,
  type QueuedV3RunOptions
} from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const TEST_TIMEOUT_MS = 30_000;
const PUBLISHER_A = "gpt-repo-runner:1001:publisher-a";
const PUBLISHER_B = "gpt-repo-runner:1002:publisher-b";
/** A predecessor daemon identity that never matches this process's own. */
const PREDECESSOR_PUBLISHER = "gpt-repo-runner:1000:predecessor";
const tempRoots: string[] = [];
const startedDaemons: Array<{ daemon: DelegationRunnerDaemon; result: Promise<RunnerDaemonResult> }> = [];

afterEach(async () => {
  for (const { daemon, result } of startedDaemons.splice(0)) {
    daemon.requestStop("requested");
    await result.catch(() => undefined);
  }
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("runner supervisor publication", () => {
  test("publishes one bounded artifact per configured repository without mixing repositories", async () => {
    const fixture = await createFixture(["fixture", "fixture-idle"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T120000Z-supervisor-primary-only";
    await prepareRun(fixture, "fixture", runId);
    const { daemon, result } = startDaemon(fixture, { provider: "pi_rpc" });

    await waitFor(
      "the owner publication of the admitted run",
      async () => (await readSupervisor(fixture, "fixture"))?.active_run_id === runId
    );
    const owner = await readSupervisor(fixture, "fixture");
    const idle = await readSupervisor(fixture, "fixture-idle");

    expect(owner).toMatchObject({
      schema_version: 1,
      repo_id: "fixture",
      runner: "codex_app_server",
      status: "running",
      active_run_id: runId,
      last_claimed_run_id: runId,
      upstream_status: "healthy"
    });
    // The idle repository reports its own identity and owns no run: nothing
    // about the admitted run may appear in another repository's evidence.
    expect(idle).toMatchObject({
      repo_id: "fixture-idle",
      runner: "pi_rpc",
      status: "ready",
      active_run_id: null,
      last_claimed_run_id: null
    });
    expect(JSON.stringify(idle)).not.toContain(runId);
    expect(owner?.publisher_id).toBeDefined();
    expect(owner?.publisher_id).toBe(idle?.publisher_id);

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("advances revision, heartbeat and scan evidence across passes", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    await prepareRun(fixture, "fixture", "2026-09-15T121000Z-supervisor-revisions");
    const published = recordPublications();
    const { daemon, result } = startDaemon(fixture);

    const afterFirstPass = await waitForValue("the first pass publication", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && state.last_scan_at !== null ? state : undefined;
    });
    const afterLaterPass = await waitForValue("a later pass publication", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && state.revision >= afterFirstPass.revision + 2 ? state : undefined;
    });

    expect(afterLaterPass.revision - afterFirstPass.revision).toBeGreaterThanOrEqual(2);
    expect(Date.parse(afterLaterPass.heartbeat_at)).toBeGreaterThan(Date.parse(afterFirstPass.heartbeat_at));
    expect(Date.parse(afterLaterPass.updated_at)).toBeGreaterThan(Date.parse(afterFirstPass.updated_at));
    expect(Date.parse(afterLaterPass.last_scan_at ?? "")).toBeGreaterThan(Date.parse(afterFirstPass.last_scan_at ?? ""));
    // One writer owns the repository: every resolved publication advances the
    // revision by exactly one, with no gaps and no repeats.
    const revisions = publicationsFor(published, "fixture")
      .map((record) => record.revision)
      .filter((revision) => revision > 0);
    expect(revisions.length).toBeGreaterThanOrEqual(3);
    expect(revisions).toEqual(revisions.map((_, index) => index + 1));

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("publishes truthful ready, running and degraded statuses with upstream transitions", async () => {
    const fixture = await createFixture(["fixture", "fixture-idle"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T122000Z-supervisor-statuses";
    await prepareRun(fixture, "fixture", runId);
    const published = recordPublications();
    const { daemon, result } = startDaemon(fixture);

    await waitFor(
      "the owner publication of the admitted run",
      async () => (await readSupervisor(fixture, "fixture"))?.active_run_id === runId
    );

    // The very first publication precedes any pass: a fresh process is
    // observable as `starting` with no upstream contact yet.
    expect(published[0]?.input).toMatchObject({ repo_id: "fixture", status: "starting", upstream_status: "unknown", last_scan_at: null });
    expect(published[1]?.input).toMatchObject({ repo_id: "fixture-idle", status: "starting", upstream_status: "unknown" });
    expect(await readSupervisor(fixture, "fixture")).toMatchObject({ status: "running", upstream_status: "healthy" });
    expect(await readSupervisor(fixture, "fixture-idle")).toMatchObject({ status: "ready", upstream_status: "healthy" });
    expect(await statusFor(fixture, "fixture", runId)).toMatchObject({ status: "running" });

    await fixture.controlPlane.setScenario("broken-health");
    await waitFor(
      "the degraded publication",
      async () => (await readSupervisor(fixture, "fixture"))?.status === "degraded"
    );
    // Degradation is daemon-wide evidence, and it never masks the run this
    // repository still owns.
    expect(await readSupervisor(fixture, "fixture")).toMatchObject({
      status: "degraded",
      active_run_id: runId,
      upstream_status: "degraded"
    });
    expect(await readSupervisor(fixture, "fixture-idle")).toMatchObject({ status: "degraded", upstream_status: "degraded" });

    const upstream = publicationsFor(published, "fixture").map((record) => record.input.upstream_status);
    expect(upstream[0]).toBe("unknown");
    expect(upstream).toContain("healthy");
    expect(upstream[upstream.length - 1]).toBe("degraded");

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("publishes stopping while the stop is honored and stopped once the loop exited", async () => {
    const fixture = await createFixture(["fixture"], {
      pollRecommended: true,
      recommendedPollAfterSeconds: 30
    });
    const runId = "2026-09-15T123000Z-supervisor-stopping";
    await prepareRun(fixture, "fixture", runId);
    const published = recordPublications();
    const { daemon, result } = startDaemon(fixture);

    // Two launches bound the in-flight pass: the submit adapter and the poll
    // adapter. The pass is now inside the recommended wait, so the stop below
    // lands inside a pass this daemon still owns.
    await waitFor("the long upstream poll wait", async () => (await fixture.controlPlane.readLaunches()).length === 2);
    expect(daemon.snapshot()).toMatchObject({ status: "running", admission: "active", activeRunId: runId });

    // A thirty second wait must not leave the durable evidence behind the live
    // daemon: the supervisor heartbeat keeps advancing at the configured
    // cadence while the run stays admitted, so an external reader sees a live
    // owner with truthful running state instead of a record stuck at its
    // startup publication.
    const owned = await waitForValue("a durable publication of the admitted run", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && state.status === "running" && state.active_run_id === runId ? state : undefined;
    });
    const queued = "2026-09-15T123010Z-supervisor-queued";
    await prepareRun(fixture, "fixture", queued);
    const queuedAt = Date.now();
    const advanced = await waitForValue("a fresh scan and heartbeat during the poll", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && Date.parse(state.heartbeat_at) > Date.parse(owned.heartbeat_at)
        && Date.parse(state.last_scan_at ?? "") > queuedAt ? state : undefined;
    }, 5_000);
    expect(advanced).toMatchObject({
      repo_id: "fixture",
      status: "running",
      active_run_id: runId
    });
    // The pass is still in flight, so the upstream exchange is either not yet
    // accounted for by this daemon ("unknown") or already recorded ("healthy");
    // what must never happen is a stale or fabricated value.
    expect(["unknown", "healthy"]).toContain(advanced.upstream_status);
    expect(daemon.snapshot().activeRunId).toBe(runId);

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    // A real scan saw the second run, but the first still held the only slot.
    expect(finished.lastPass?.repos[0]?.candidates.map((run) => run.runId)).toContain(queued);
    expect(await fixture.controlPlane.readLaunches()).toHaveLength(2);
    const statuses = publicationsFor(published, "fixture").map((record) => record.input.status);
    expect(statuses.slice(-2)).toEqual(["stopping", "stopped"]);
    expect(await readSupervisor(fixture, "fixture")).toMatchObject({ status: "stopped", active_run_id: null });
    expect(daemon.snapshot().status).toBe("stopped");
  }, TEST_TIMEOUT_MS);

  test("keeps a parked run distinguishable through the run's own effective status", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "answer-completed",
      pollRecommended: false
    });
    const runId = "2026-09-15T124000Z-supervisor-parked";
    await prepareRun(fixture, "fixture", runId);
    const { daemon, result } = startDaemon(fixture);

    await waitFor("the parked admission", async () => daemon.snapshot().admission === "parked");
    await waitForValue("the parked status artifact", async () => {
      const status = await statusFor(fixture, "fixture", runId);
      return status?.status === "awaiting_input" ? status : undefined;
    });
    // Publication follows the pass that parked the run, so the durable
    // supervisor evidence is waited for instead of read immediately.
    await waitFor(
      "the published parked admission",
      async () => (await readSupervisor(fixture, "fixture"))?.active_run_id === runId
    );

    // Run waiting needs no new supervisor field: the admission names the run,
    // and the run's own public state says it awaits input.
    expect(await readSupervisor(fixture, "fixture")).toMatchObject({ status: "running", active_run_id: runId });
    const detail = await service(repoOf(fixture, "fixture").root).read({ repo_id: "fixture", run_id: runId });
    expect(detail.run).toMatchObject({ run_id: runId, effective_status: "awaiting_input" });
    expect(detail.run?.status).toMatchObject({ status: "awaiting_input" });
    expect(() => AgentRunsResultSchema.parse(detail)).not.toThrow();

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("isolates a repository whose supervisor state cannot be published", async () => {
    const fixture = await createFixture(["fixture", "fixture-idle"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    // Only the idle repository has an unusable runs directory. Report both
    // the failed publication and its cause without affecting the owner.
    await mkdir(join(repoOf(fixture, "fixture-idle").root, ".chatgpt"), { recursive: true });
    await writeFile(join(repoOf(fixture, "fixture-idle").root, AGENT_RUNNER_RUNS_DIR), "not a directory\n", "utf8");
    const { daemon, result } = startDaemon(fixture);

    const published = await waitForValue("the owner publication", async () => readSupervisor(fixture, "fixture"));
    const later = await waitForValue("a later owner publication", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && state.revision > published.revision ? state : undefined;
    });

    expect(later).toMatchObject({ repo_id: "fixture", status: "ready", active_run_id: null });
    // The failing repository's code is the daemon's own evidence: it is recorded
    // for the repository that hit it, and the owner's record keeps no ownership
    // conflict either way.
    expect(daemon.snapshot().warnings).toContain("RUNNER_SUPERVISOR_PUBLISH_FAILED");
    expect(daemon.snapshot().warnings).toContain("AGENT_RUN_ARTIFACT_INVALID");
    expect(later.warnings).not.toContain("AGENT_RUN_ARTIFACT_INVALID");
    expect(later.warnings).not.toContain("RUNNER_DAEMON_ACTIVE");
    // The failing repository has no state at all, and the daemon keeps passing.
    expect(await readSupervisor(fixture, "fixture-idle")).toBeUndefined();
    const scans = daemon.snapshot().lastScanAt;
    await waitFor("a further pass", async () => daemon.snapshot().lastScanAt !== scans);
    expect(daemon.snapshot().status).toBe("ready");

    daemon.requestStop("requested");
    const finished = await result;
    expect(finished.stopReason).toBe("requested");
  }, TEST_TIMEOUT_MS);

  test("takes over a predecessor that exited or crashed instead of waiting out its staleness window", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const root = repoOf(fixture, "fixture").root;
    const store = new DelegationSupervisorStore(root);
    const deadPid = await deadProcessId();

    // Both predecessors hold a fresh heartbeat for a full minute, so only the
    // declared exit and the dead process can explain the immediate takeover.
    for (const predecessor of [
      publishInput(PREDECESSOR_PUBLISHER, { status: "stopped", publisher_pid: deadPid, stale_after_ms: 60_000 }),
      publishInput(PREDECESSOR_PUBLISHER, { status: "running", publisher_pid: deadPid, stale_after_ms: 60_000 })
    ]) {
      await store.publish(predecessor);
      const { daemon, result } = startDaemon(fixture);

      const adopted = await waitForValue("the adopted supervisor record", async () => {
        const state = await readSupervisor(fixture, "fixture");
        return state !== undefined && state.publisher_id !== PREDECESSOR_PUBLISHER && state.status === "ready"
          ? state
          : undefined;
      });

      expect(adopted.publisher_id).toContain("gpt-repo-runner:");
      expect(adopted.publisher_pid).toBe(process.pid);
      expect(adopted.warnings).not.toContain("RUNNER_DAEMON_ACTIVE");
      // The public view serves the live daemon, not the dead predecessor.
      const publicState = await service(root).read({ repo_id: "fixture" });
      expect(publicState.supervisor).toMatchObject({ readiness: "ready", liveness: "alive", status: "ready" });
      expect(publicState.supervisor?.warnings).not.toContain("RUNNER_DAEMON_ACTIVE");

      daemon.requestStop("requested");
      await result;
    }
  }, TEST_TIMEOUT_MS);

  test("stops reporting an ownership conflict once it owns the record", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const store = new DelegationSupervisorStore(repoOf(fixture, "fixture").root);
    // A genuinely live foreign publisher: this test process stands in for it.
    await store.publish(publishInput(PREDECESSOR_PUBLISHER, {
      status: "running",
      publisher_pid: process.pid,
      stale_after_ms: 60_000
    }));
    const { daemon, result } = startDaemon(fixture);

    await waitFor(
      "the refused publication",
      async () => daemon.snapshot().warnings.includes("RUNNER_DAEMON_ACTIVE")
    );
    expect((await readSupervisor(fixture, "fixture"))?.publisher_id).toBe(PREDECESSOR_PUBLISHER);

    // The predecessor stops: from the next publication on the record is ours,
    // and the conflict it reported is no longer true.
    await store.publish(publishInput(PREDECESSOR_PUBLISHER, {
      status: "stopped",
      publisher_pid: process.pid,
      stale_after_ms: 60_000
    }));
    const adopted = await waitForValue("the adopted supervisor record", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state !== undefined && state.publisher_id !== PREDECESSOR_PUBLISHER && state.status === "ready"
        ? state
        : undefined;
    });

    expect(adopted.warnings).not.toContain("RUNNER_DAEMON_ACTIVE");
    expect(daemon.snapshot().warnings).not.toContain("RUNNER_DAEMON_ACTIVE");
    expect((await service(repoOf(fixture, "fixture").root).read({ repo_id: "fixture" })).supervisor)
      .toMatchObject({ readiness: "ready", liveness: "alive" });

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("fences execution for a repository whose supervisor ownership is held elsewhere", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const ownedRun = "2026-09-15T125000Z-supervisor-fence-owner";
    const fencedRun = "2026-09-15T125100Z-supervisor-fence-other";
    await prepareRun(fixture, "fixture", ownedRun);
    await prepareRun(fixture, "fixture", fencedRun);
    const ownerPublisher = "gpt-repo-runner:9001:fence-owner";
    const otherPublisher = "gpt-repo-runner:9002:fence-other";

    const owner = startDaemon(fixture, {}, ownerPublisher);
    await waitFor(
      "the owner publication",
      async () => (await readSupervisor(fixture, "fixture"))?.publisher_id === ownerPublisher
    );
    await waitFor("the owner admission", async () => owner.daemon.snapshot().activeRunId === ownedRun);

    const fenced = startDaemon(fixture, {}, otherPublisher);
    await waitFor(
      "the fenced daemon to report the ownership conflict",
      async () => fenced.daemon.snapshot().warnings.includes("RUNNER_DAEMON_ACTIVE")
    );

    // Bounded observation continues, but ownership is an execution fence: the
    // fenced instance admits nothing, claims nothing, and never touches the
    // second run while another daemon owns the repository.
    const scannedAt = fenced.daemon.snapshot().lastScanAt;
    await waitFor("a further fenced pass", async () => fenced.daemon.snapshot().lastScanAt !== scannedAt);
    expect(fenced.daemon.snapshot()).toMatchObject({
      admission: "idle",
      activeRunId: null
    });
    expect(await statusFor(fixture, "fixture", fencedRun)).toBeUndefined();
    // The owner's run advances through claim to running inside its own pass, so
    // one bounded wait on the published record is enough evidence that the
    // owner is executing while the fenced instance is not. Do not read the
    // owner's status artifact while its daemon is still writing it: on Windows
    // that reader/writer overlap can make the atomic replacement report EPERM.
    await waitFor(
      "the owner run to reach its admitted state",
      async () => owner.daemon.snapshot().activeRunId === ownedRun
    );
    // The repository record still belongs to the owner and names its run.
    const ownerRecord = await waitForValue("the owner publication of its run", async () => {
      const state = await readSupervisor(fixture, "fixture");
      return state?.active_run_id === ownedRun ? state : undefined;
    });
    expect(ownerRecord.publisher_id).toBe(ownerPublisher);

    // The fence is per repository, not a daemon-wide lock: the owner keeps
    // progressing its own run while the other instance keeps observing.
    expect(owner.daemon.snapshot().activeRunId).toBe(ownedRun);

    fenced.daemon.requestStop("requested");
    await fenced.result;
    owner.daemon.requestStop("requested");
    await owner.result;
  }, TEST_TIMEOUT_MS);

  test("stops long-poll progression at a supervisor takeover without interrupting the upstream turn", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: true,
      recommendedPollAfterSeconds: 30
    });
    const runId = "2026-09-15T125200Z-supervisor-long-poll-fence";
    await prepareRun(fixture, "fixture", runId);
    const daemon = startDaemon(fixture, { heartbeatIntervalMs: 200 }, PUBLISHER_A);

    await waitFor("the long upstream poll wait", async () => (await fixture.controlPlane.readLaunches()).length === 2);
    const root = repoOf(fixture, "fixture").root;
    // Model an external owner replacing the durable supervisor evidence:
    // the owning daemon must observe the live identity at its next heartbeat safe point.
    await plantSupervisor(root, publishInput(PREDECESSOR_PUBLISHER, {
      status: "running",
      publisher_pid: process.pid,
      stale_after_ms: 60_000
    }));

    // The external write is not itself the daemon's safe point: one final
    // upstream status may already be in flight before the next idle heartbeat
    // confirms the foreign publisher. Capture the call boundary at that
    // confirmation and require no progression after it.
    await waitFor(
      "the heartbeat to confirm the foreign publisher",
      async () => daemon.daemon.snapshot().warnings.includes("RUNNER_DAEMON_ACTIVE"),
      5_000
    );
    const callsAtFence = await fixture.controlPlane.readCalls();

    await waitFor(
      "the admitted run to stop at the supervisor fence",
      async () => daemon.daemon.snapshot().activeRunId === null,
      5_000
    );
    await sleep(250);

    const afterFence = await fixture.controlPlane.readCalls();
    const progressionCalls = (calls: typeof callsAtFence) => calls.filter((call) =>
      ["codex_submit_task", "codex_get_operation_status", "codex_interrupt_turn"].includes(call.name));
    expect(progressionCalls(afterFence)).toEqual(progressionCalls(callsAtFence));
    expect(progressionCalls(afterFence).some((call) => call.name === "codex_interrupt_turn")).toBe(false);

    daemon.daemon.requestStop("requested");
    await daemon.result;

    // The upstream binding and non-terminal run state remain intact after the
    // local poll stop; only this daemon's lease is released.
    await expect(access(join(repoOf(fixture, "fixture").root, runPaths(runId).control_plane_path))).resolves.toBeUndefined();
    expect(await statusFor(fixture, "fixture", runId)).toMatchObject({ status: "running" });
  }, TEST_TIMEOUT_MS);

  test("warns instead of crashing for a configured repository whose root no longer resolves", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const { daemon, result } = startDaemon(fixture, { repoIds: ["fixture", "retired"] });

    const published = await waitForValue("the resolvable publication", async () => readSupervisor(fixture, "fixture"));

    // The unresolvable repository publishes nothing and stays a bounded code,
    // while the resolvable repository keeps publishing.
    expect(published.repo_id).toBe("fixture");
    expect(published.warnings).toContain("RUNNER_SUPERVISOR_REPO_UNRESOLVED");
    expect(daemon.snapshot().warnings).toContain("RUNNER_SUPERVISOR_REPO_UNRESOLVED");

    daemon.requestStop("requested");
    const finished = await result;
    expect(finished.stopReason).toBe("requested");
    // Every configured repository is still scanned; only the resolvable one
    // publishes.
    expect([...(finished.lastPass?.repos.map((repo) => repo.repoId) ?? [])].sort()).toEqual(["fixture", "retired"]);
  }, TEST_TIMEOUT_MS);
});

describe("supervisor publisher ownership", () => {
  test("refuses a live publisher, takes over a stale one, and refuses a fresh legacy state", async () => {
    const root = await createTempRoot("supervisor-publisher-");
    const store = new DelegationSupervisorStore(root);
    const statePath = join(root, AGENT_RUNNER_SUPERVISOR_STATE_PATH);

    const first = await store.publish(publishInput(PUBLISHER_A, { status: "ready" }));
    expect(first).toMatchObject({ revision: 1, publisher_id: PUBLISHER_A, upstream_status: "unknown" });

    await expect(store.publish(publishInput(PUBLISHER_B, { status: "running" }))).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE",
      diagnostics: { category: "publisher" }
    } satisfies Partial<RepoReaderError>);
    // The refused publication leaves the live evidence byte-identical.
    expect(await readFile(statePath, "utf8")).toBe(JSON.stringify(first, null, 2) + "\n");
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_A, live: true });

    // A stale publisher no longer owns the repository.
    await plantSupervisor(root, publishInput(PUBLISHER_B, { status: "running", heartbeat_at: staleHeartbeat(), publisher_id: PUBLISHER_B }));
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_B, live: false });
    const takenOver = await store.publish(publishInput(PUBLISHER_A, { status: "running" }));
    expect(takenOver).toMatchObject({ publisher_id: PUBLISHER_A, status: "running" });

    // A fresh publisher-less (legacy) artifact is live evidence: only its
    // heartbeat can release the repository.
    await plantSupervisor(root, { ...publishInput(PUBLISHER_A, { status: "ready" }), publisher_id: undefined });
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: null, live: false });
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "ready" }))).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE"
    } satisfies Partial<RepoReaderError>);
    await plantSupervisor(root, {
      ...publishInput(PUBLISHER_A, { status: "ready", heartbeat_at: staleHeartbeat() }),
      publisher_id: undefined
    });
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "ready" }))).resolves.toMatchObject({
      publisher_id: PUBLISHER_B
    });

    // Historical publisher-less records remain readable.
    await plantSupervisor(root, { ...publishInput(PUBLISHER_A, { status: "stopped" }), publisher_id: undefined });
    const legacy = await store.read();
    expect(legacy?.status).toBe("stopped");
    expect(legacy?.publisher_id).toBeUndefined();
  });

  test("lets only one of two concurrent stores acquire a fresh repository", async () => {
    for (let round = 0; round < 5; round += 1) {
      const root = await createTempRoot(`supervisor-acquisition-race-${round}-`);
      const first = new DelegationSupervisorStore(root);
      const second = new DelegationSupervisorStore(root);

      const settled = await Promise.allSettled([
        first.publish(publishInput(PUBLISHER_A, { status: "ready" })),
        second.publish(publishInput(PUBLISHER_B, { status: "ready" }))
      ]);
      const fulfilled = settled.filter((result) => result.status === "fulfilled");
      const rejected = settled.filter((result) => result.status === "rejected");

      // Exactly one writer may observe the absent record and write itself in.
      expect([fulfilled.length, rejected.length]).toEqual([1, 1]);
      expect((rejected[0] as PromiseRejectedResult).reason).toMatchObject({ code: "RUNNER_DAEMON_ACTIVE" });
      const winner = (fulfilled[0] as PromiseFulfilledResult<AgentRunnerSupervisorState>).value;
      expect(await first.read()).toMatchObject({ revision: 1, publisher_id: winner.publisher_id });
      expect(await first.readPublisher()).toMatchObject({ publisher_id: winner.publisher_id, live: true });
    }
  });

  test("fails closed on a live acquisition mutex and recovers a stale or malformed one", async () => {
    const root = await createTempRoot("supervisor-acquisition-mutex-");
    const store = new DelegationSupervisorStore(root);
    const mutexPath = join(root, SUPERVISOR_MUTEX_RELATIVE_PATH);
    await mkdir(dirname(mutexPath), { recursive: true });
    const holder = {
      schema_version: 1,
      token: randomUUID(),
      publisher_id: PUBLISHER_A,
      pid: process.pid,
      hostname: hostname(),
      acquired_at: new Date().toISOString(),
      updated_at: new Date().toISOString()
    };
    await writeFile(mutexPath, `${JSON.stringify(holder)}\n`, "utf8");

    // A live holder is respected: the write fails closed and leaves both the
    // mutex and the (absent) state untouched.
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "ready" }))).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE"
    } satisfies Partial<RepoReaderError>);
    expect(await store.read()).toBeUndefined();
    expect(JSON.parse(await readFile(mutexPath, "utf8"))).toMatchObject({ token: holder.token });

    // A crashed holder is quarantined through the re-validating takeover.
    await writeFile(mutexPath, `${JSON.stringify({ ...holder, updated_at: new Date(Date.now() - 60_000).toISOString() })}\n`, "utf8");
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "ready" }))).resolves.toMatchObject({
      publisher_id: PUBLISHER_B
    });
    await expect(access(mutexPath)).rejects.toMatchObject({ code: "ENOENT" });

    // A malformed holder names no owner this writer can trust, so it fails
    // closed instead of overwriting the record.
    await writeFile(mutexPath, "{ not-json\n", "utf8");
    await expect(store.publish(publishInput(PUBLISHER_A, { status: "running" }))).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    } satisfies Partial<RepoReaderError>);
    expect(await readFile(mutexPath, "utf8")).toBe("{ not-json\n");
  });

  test("fails closed when an existing supervisor state is malformed or unsafe", async () => {
    for (const kind of ["malformed", "directory"] as const) {
      const root = await createTempRoot(`supervisor-state-${kind}-`);
      const store = new DelegationSupervisorStore(root);
      const statePath = join(root, AGENT_RUNNER_SUPERVISOR_STATE_PATH);
      await mkdir(dirname(statePath), { recursive: true });

      if (kind === "malformed") {
        await writeFile(statePath, "{ not-json\n", "utf8");
      } else {
        await mkdir(statePath);
      }

      await expect(store.publish(publishInput(PUBLISHER_A, { status: "running" }))).rejects.toMatchObject({
        code: "AGENT_RUN_ARTIFACT_INVALID"
      } satisfies Partial<RepoReaderError>);

      if (kind === "malformed") {
        expect(await readFile(statePath, "utf8")).toBe("{ not-json\n");
      } else {
        expect((await lstat(statePath)).isDirectory()).toBe(true);
      }
    }
  });

  test("accepts a publisher whose own identity already owns the artifact", async () => {
    const root = await createTempRoot("supervisor-same-publisher-");
    const store = new DelegationSupervisorStore(root);

    const first = await store.publish(publishInput(PUBLISHER_A));
    const second = await store.publish(publishInput(PUBLISHER_A));

    expect(second.revision).toBe(first.revision + 1);
    expect(second.publisher_id).toBe(PUBLISHER_A);
  });

  test("takes over a publisher that declared its exit or crashed, and refuses a pid-less one", async () => {
    const root = await createTempRoot("supervisor-liveness-");
    const store = new DelegationSupervisorStore(root);
    const deadPid = await deadProcessId();

    // A clean stop declares the exit, so the successor never waits out the
    // staleness window of a predecessor that is already gone.
    await store.publish(publishInput(PUBLISHER_A, {
      status: "stopped",
      publisher_pid: deadPid,
      stale_after_ms: 60_000
    }));
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_A, live: false });
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "running", stale_after_ms: 60_000 })))
      .resolves.toMatchObject({ publisher_id: PUBLISHER_B, status: "running" });

    // A crash leaves a fresh heartbeat and a dead process behind.
    await plantSupervisor(root, publishInput(PUBLISHER_A, {
      status: "running",
      publisher_pid: deadPid,
      stale_after_ms: 60_000
    }));
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_A, live: false });
    await expect(store.publish(publishInput(PUBLISHER_B, { status: "ready", stale_after_ms: 60_000 })))
      .resolves.toMatchObject({ publisher_id: PUBLISHER_B });

    // A record that names no process cannot be proven dead, so it stays live.
    await plantSupervisor(root, publishInput(PUBLISHER_A, { status: "running", stale_after_ms: 60_000 }));
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_A, live: true });
    await expect(store.publish(publishInput(PUBLISHER_B, { stale_after_ms: 60_000 }))).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE"
    } satisfies Partial<RepoReaderError>);

    // A live process keeps its ownership.
    await store.publish(publishInput(PUBLISHER_A, {
      status: "running",
      publisher_pid: process.pid,
      stale_after_ms: 60_000
    }));
    await expect(store.readPublisher()).resolves.toEqual({ publisher_id: PUBLISHER_A, live: true });
    await expect(store.publish(publishInput(PUBLISHER_B, { stale_after_ms: 60_000 }))).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE"
    } satisfies Partial<RepoReaderError>);
  });
});

describe("public supervisor projection", () => {
  test("exposes liveness, readiness and upstream health without private publisher metadata", async () => {
    const fixture = await createFixture(["fixture"], {
      scenario: "operation-status-running",
      pollRecommended: false
    });
    const runId = "2026-09-15T126000Z-supervisor-public";
    await prepareRun(fixture, "fixture", runId);
    const { daemon, result } = startDaemon(fixture);

    await waitFor(
      "the published admitted run",
      async () => (await readSupervisor(fixture, "fixture"))?.active_run_id === runId
    );
    const runs = service(repoOf(fixture, "fixture").root);
    const list = await runs.read({ repo_id: "fixture" });
    const detail = await runs.read({ repo_id: "fixture", run_id: runId });

    expect(list.supervisor).toMatchObject({
      readiness: "ready",
      liveness: "alive",
      status: "running",
      upstream_status: "healthy",
      active_run_id: runId,
      last_claimed_run_id: runId
    });
    expect(list.supervisor?.warnings).not.toContain("RUNNER_SUPERVISOR_STALE");
    expect(detail.run).toMatchObject({ run_id: runId, effective_status: "running" });
    expect(() => AgentRunsResultSchema.parse(detail)).not.toThrow();

    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("publisher_id");
    expect(serialized).not.toContain("publisher_pid");
    expect(serialized).not.toContain("gpt-repo-runner");
    expect(serialized).not.toContain(hostname());
    expect(serialized).not.toContain("operation_id");
    expect(serialized).not.toContain("thread_id");
    expect(serialized).not.toContain("turn_id");
    const supervisorPayload = JSON.stringify(list.supervisor);
    expect(supervisorPayload).not.toContain(String(process.pid));
    expect(supervisorPayload).not.toContain(hostname());

    daemon.requestStop("requested");
    await result;
  }, TEST_TIMEOUT_MS);

  test("reports a stale supervisor artifact as stale without upgrading its readiness", async () => {
    const root = await createTempRoot("supervisor-stale-");
    const store = new DelegationSupervisorStore(root);
    await store.publish(publishInput(PUBLISHER_A, {
      status: "starting",
      heartbeat_at: staleHeartbeat(),
      updated_at: staleHeartbeat(),
      upstream_status: "unknown",
      stale_after_ms: 2_000
    }));

    const stale = await service(root).read({ repo_id: "fixture" });

    expect(stale.supervisor).toMatchObject({
      readiness: "starting",
      liveness: "stale",
      status: "starting",
      upstream_status: "unknown"
    });
    expect(stale.supervisor?.warnings).toContain("RUNNER_SUPERVISOR_STALE");
    expect(() => AgentRunsResultSchema.parse(stale)).not.toThrow();

    await store.publish(publishInput(PUBLISHER_A, {
      status: "degraded",
      heartbeat_at: staleHeartbeat(),
      updated_at: staleHeartbeat(),
      upstream_status: "degraded",
      stale_after_ms: 2_000
    }));
    expect((await service(root).read({ repo_id: "fixture" })).supervisor).toMatchObject({
      readiness: "degraded",
      liveness: "stale",
      upstream_status: "degraded"
    });

    // A stopping daemon is still alive, and readiness never upgrades it: the
    // stop is reported instead of an idle `ready`.
    await store.publish(publishInput(PUBLISHER_A, { status: "stopping", upstream_status: "healthy" }));
    expect((await service(root).read({ repo_id: "fixture" })).supervisor).toMatchObject({
      readiness: "stopping",
      liveness: "alive",
      status: "stopping",
      upstream_status: "healthy"
    });
  });
});

/** One observed publication: the input the daemon sent and the revision it resolved to. */
type PublicationRecord = { input: SupervisorPublishInput; revision: number };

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
  const tempRoot = await createTempRoot("runner-supervisor-publish-");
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

async function createTempRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

async function createGitRepo(tempRoot: string, repoId: string): Promise<RepoEntry> {
  const root = join(tempRoot, `approved repo ${repoId}`);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n", "utf8");
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Runner supervisor publish"]);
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
  publisherId?: string
): { daemon: DelegationRunnerDaemon; result: Promise<RunnerDaemonResult> } {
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
  const daemon = new DelegationRunnerDaemon({
    startup,
    ...(publisherId === undefined ? {} : { publisherId })
  });
  const started = { daemon, result: daemon.run() };
  startedDaemons.push(started);
  return started;
}

async function prepareRun(fixture: Fixture, repoId: string, runId: string): Promise<void> {
  const { root, baseline } = repoOf(fixture, repoId);
  await writeQueuedV3Run(root, runId, {
    runner: "codex_app_server",
    validation: null,
    baseline
  });
  await writeFile(join(root, "src", "app.ts"), "export const app = 2;\n", "utf8");
  await writeV3Result(root, runId, { changed_files: ["src/app.ts"] });
}

function repoOf(fixture: Fixture, repoId: string): RepoEntry {
  const entry = fixture.repos.get(repoId);
  if (entry === undefined) throw new Error(`Unknown fixture repository ${repoId}.`);
  return entry;
}

function service(root: string): AgentRunsService {
  return new AgentRunsService(root, new PathSandbox(root));
}

async function readSupervisor(fixture: Fixture, repoId: string): Promise<AgentRunnerSupervisorState | undefined> {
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
 * Read the runner status through one bounded open. The daemon replaces the
 * artifact atomically, so an unlucky concurrent read can be rejected by the
 * platform: a transient failure means "not observable yet".
 */
async function statusFor(fixture: Fixture, repoId: string, runId: string): Promise<AgentRunnerStatus | undefined> {
  try {
    const raw = await readFile(join(repoOf(fixture, repoId).root, runPaths(runId).status_path), "utf8");
    const parsed = AgentRunnerStatusSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch (error) {
    if (isTransientReadFailure(error)) return undefined;
    throw error;
  }
}

function isTransientReadFailure(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && ["ENOENT", "ENOTDIR", "EPERM", "EACCES", "EBUSY", "EIO"].includes(String(error.code));
}

/**
 * Record every supervisor publication while the real store keeps writing.
 * Entries are appended in call order so per-repository sequences are stable,
 * and each entry carries the revision the write resolved to.
 */
function recordPublications(): PublicationRecord[] {
  const published: PublicationRecord[] = [];
  const original = DelegationSupervisorStore.prototype.publish;
  vi.spyOn(DelegationSupervisorStore.prototype, "publish").mockImplementation(async function (
    this: DelegationSupervisorStore,
    input: SupervisorPublishInput
  ) {
    const record: PublicationRecord = { input, revision: 0 };
    published.push(record);
    const state = await original.call(this, input);
    record.revision = state.revision;
    return state;
  });
  return published;
}

function publicationsFor(published: PublicationRecord[], repoId: string): PublicationRecord[] {
  return published.filter((record) => record.input.repo_id === repoId);
}

/** Model foreign takeovers and pre-publisher artifacts without bypassing production ownership. */
async function plantSupervisor(
  root: string,
  input: Omit<SupervisorPublishInput, "publisher_id"> & { publisher_id?: string }
): Promise<void> {
  await atomicWriteJson(join(root, AGENT_RUNNER_SUPERVISOR_STATE_PATH), AgentRunnerSupervisorStateSchema.parse(input));
}

function publishInput(
  publisherId: string,
  overrides: Partial<SupervisorPublishInput> = {}
): SupervisorPublishInput {
  const at = new Date().toISOString();
  return {
    repo_id: "fixture",
    runner: "codex_app_server",
    status: "ready",
    heartbeat_at: at,
    updated_at: at,
    last_scan_at: at,
    last_claimed_run_id: null,
    active_run_id: null,
    stale_after_ms: 2_000,
    upstream_status: "unknown",
    warnings: [],
    publisher_id: publisherId,
    ...overrides
  };
}

/** A heartbeat outside every `stale_after_ms` used here. */
function staleHeartbeat(): string {
  return new Date(Date.now() - 60_000).toISOString();
}

/** A pid that is guaranteed dead: a short-lived child process that already exited. */
async function deadProcessId(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  const pid = child.pid;
  if (pid === undefined) throw new Error("Could not spawn the helper process for a dead pid.");
  await once(child, "exit");
  return pid;
}

/**
 * Poll interval for observable state. The daemon replaces its artifacts through
 * atomic renames, and a read that lands inside a replacement can make the
 * writer's rename fail with a transient EPERM on this host, so the tests read
 * as rarely as their bounded timeouts allow.
 */
const POLL_INTERVAL_MS = 100;

async function waitFor(
  description: string,
  condition: () => Promise<boolean>,
  timeoutMs = 20_000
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
  timeoutMs = 20_000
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
