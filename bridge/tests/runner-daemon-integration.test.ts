import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { access, chmod, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { ZodType } from "zod";
import {
  AGENT_RUNNER_RUNS_DIR,
  AgentRunnerStatusSchema,
  AgentRunnerSupervisorStateSchema,
  type AgentRunnerStatus,
  type AgentRunnerSupervisorState
} from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationInteractionStore, interactionPaths } from "../src/delegation/interaction-store.js";
import { runPaths } from "../src/delegation/run-store.js";
import {
  AGENT_RUNNER_SUPERVISOR_STATE_PATH,
  DelegationSupervisorStore,
  type SupervisorPublishInput
} from "../src/delegation/supervisor-store.js";
import {
  AgentRunsResultSchema,
  type AgentRunsInput,
  type AgentRunsResult
} from "../src/contracts/agent-runs.contract.js";
import { AgentReplyResultSchema, type AgentReplyInput, type AgentReplyResult } from "../src/contracts/agent-reply.contract.js";
import { CodexReviewResultSchema, type CodexReviewInput, type CodexReviewResult } from "../src/contracts/codex-task.contract.js";
import type { RunnerDaemonResult } from "../src/runner/runner-daemon.js";
import { ObservingDaemon } from "./fixtures/observing-daemon.js";
import type { DelegationRunnerSettings, RunnerStartupEnabled } from "../src/runner/runner-config.js";
import { GitService } from "../src/services/git-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { agentRunsHandler, codexReviewHandler, writeAgentReplyHandler } from "../src/tools/handlers/delegation.js";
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
/** The harness drives real control-plane processes per call, so waits are wide but bounded. */
const TEST_TIMEOUT_MS = 60_000;
const WAIT_TIMEOUT_MS = 30_000;
const REPO_A = "alpha";
const REPO_B = "beta";
/**
 * The complete tool surface an approved runner may reach. Anything else - and
 * especially a worker start or an autostart - would mean the daemon spawned work
 * the fake upstream never exposes.
 */
const CONTROL_PLANE_TOOLS: Record<string, true> = {
  codex_health_summary: true,
  codex_preflight_project_run: true,
  codex_submit_task: true,
  codex_get_operation_status: true,
  codex_list_pending_interactions: true,
  codex_answer_pending_interaction: true,
  codex_interrupt_turn: true
};
/**
 * Codes that a contended host can produce without breaking any control-plane
 * contract: a supervisor publication or lease replace that lost a rename race
 * with a concurrent reader, a publisher conflict that later resolves, and the
 * last-resort bucket for an unexpected pass error with no owning code. The
 * run-level contract (one logical operation, completion, no interrupt) is
 * asserted separately, and the deterministic loop tests keep the last-resort
 * bucket strict.
 */
const TRANSIENT_WARNING_CODES: Record<string, true> = {
  RUNNER_SUPERVISOR_PUBLISH_FAILED: true,
  RUNNER_DAEMON_ACTIVE: true,
  RUNNER_LEASE_REFRESH_FAILED: true,
  RUNNER_DAEMON_PASS_FAILED: true
};
/**
 * Admission, lease, discovery, and progress codes a stopped daemon must never
 * carry: each one would mean a run was lost, stolen, blocked, or never scanned.
 */
const FORBIDDEN_WARNINGS: Record<string, true> = {
  RUNNER_LOCK_LOST: true,
  RUNNER_LOCK_ACTIVE: true,
  RUNNER_POLICY_BLOCKED: true,
  RUNNER_LEASE_RELEASE_FAILED: true,
  RUNNER_REPO_SCAN_FAILED: true,
  RUNNER_RUN_SCAN_FAILED: true,
  RUNNER_SUPERVISOR_REPO_UNRESOLVED: true
};

afterEach(async () => {
  for (const { daemon, result } of startedDaemons.splice(0)) {
    daemon.requestStop("requested");
    await result.catch(() => undefined);
  }
  vi.restoreAllMocks();
  await Promise.all(tempRoots.splice(0).map(removeRepoFixture));
});

/**
 * End-to-end proof for the Stage 6E gate: the configured daemon progresses
 * approved runs across two repositories, while queue inspection, replies, and
 * final review keep flowing through the public tool surface. The daemon runs
 * in-process, standing in for the separate local runner process, and the only
 * upstream it ever reaches is the fake control plane behind its configured
 * executable.
 */
describe("runner daemon integration closure", () => {
  test("progresses approved runs across two repositories and reports bounded supervisor state", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const completes = "2026-09-15T130000Z-integration-alpha-completes";
    const replies = "2026-09-15T131000Z-integration-beta-replies";
    const malformed = "2026-09-15T132000Z-integration-alpha-malformed";
    await prepareRun(fixture, REPO_A, completes);
    await prepareRun(fixture, REPO_B, replies);
    await prepareMalformedRun(fixture, REPO_A, malformed);
    const frozen = await freezeArtifacts([
      ...runArtifactPaths(fixture, REPO_A, completes),
      ...runArtifactPaths(fixture, REPO_B, replies),
      join(repoOf(fixture, REPO_A).root, runPaths(malformed).manifest_path)
    ]);
    const gitBefore = await captureRepoStates(fixture);
    const published = recordPublications();
    const { daemon, result } = startDaemon(fixture, { pollIntervalMs: 500, heartbeatIntervalMs: 100 });

    // Serial admission: the first repository's run owns the only slot, and the
    // other repository's eligible run is never claimed while it is admitted.
    await waitFor("the first admitted run", async () => daemon.snapshot().activeRunId === completes);
    await waitFor("the first submission", async () => (await submitIdentities(fixture)).length === 1);
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${completes}`]);
    expect(await readStatus(repoOf(fixture, REPO_B).root, replies)).toBeUndefined();

    const scansEarly = await repoScans(fixture);
    await waitFor("both repositories to be scanned again", async () => {
      const later = await repoScans(fixture);
      return later[REPO_A] !== null && later[REPO_B] !== null
        && later[REPO_A] !== scansEarly[REPO_A]
        && later[REPO_B] !== scansEarly[REPO_B];
    });

    // The same pass cadence is visible to the bounded public queue view: the
    // owner reports the admitted run, the other repository reports its own run
    // as merely queued, and the malformed run is a bounded list warning instead
    // of an obstruction to the healthy run in the same repository.
    const ownerList = await agentRuns(fixture, { repo_id: REPO_A });
    expect(ownerList.runs?.map(({ run_id, effective_status }) => [run_id, effective_status])).toEqual([[completes, "running"]]);
    expect(ownerList.matched_count).toBe(1);
    expect(ownerList.warnings).toContain(`AGENT_RUN_INVALID:${malformed}`);
    expect(ownerList.supervisor).toMatchObject({
      readiness: "ready",
      liveness: "alive",
      status: "running",
      active_run_id: completes,
      last_claimed_run_id: completes,
      upstream_status: "healthy",
      last_scan_at: expect.any(String)
    });
    const queuedList = await agentRuns(fixture, { repo_id: REPO_B });
    expect(queuedList.runs?.map(({ run_id, effective_status }) => [run_id, effective_status])).toEqual([[replies, "queued"]]);
    expect(queuedList.supervisor).toMatchObject({
      readiness: "ready",
      liveness: "alive",
      status: "ready",
      active_run_id: null,
      last_claimed_run_id: null,
      upstream_status: "healthy"
    });

    // Fair scanning: every pass publishes both repositories, so neither can
    // starve while the other owns the admitted run.
    await waitFor(
      "further passes for both repositories",
      async () => new Set(scanSequence(published, REPO_A)).size >= 3,
      WAIT_TIMEOUT_MS
    );
    expect(scanSequence(published, REPO_A)).toEqual(scanSequence(published, REPO_B));
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${completes}`]);

    // Lifecycle completion through the accepted finalization path: the first
    // run terminalizes with its RESULT and Git evidence before the second
    // repository's run is admitted at all.
    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor(
      "the first run to reach its terminal status",
      async () => (await readStatus(repoOf(fixture, REPO_A).root, completes))?.status === "completed",
      WAIT_TIMEOUT_MS
    );
    await waitFor("the second submission", async () => (await submitIdentities(fixture)).length === 2, WAIT_TIMEOUT_MS);
    expect(await readStatus(repoOf(fixture, REPO_A).root, completes)).toMatchObject({
      status: "completed",
      result_found: true
    });
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_A}:${completes}`,
      `gpt-repo:${REPO_B}:${replies}`
    ]);

    // The second repository's run parks at the interaction wait.
    await fixture.controlPlane.setScenario("answer-completed");
    await waitFor(
      "the parked admission",
      async () => daemon.snapshot().activeRunId === replies && daemon.snapshot().admission === "parked",
      WAIT_TIMEOUT_MS
    );
    const parked = await waitForValue("the parked run detail", async () => {
      const detail = await agentRuns(fixture, { repo_id: REPO_B, run_id: replies });
      return detail.run?.effective_status === "awaiting_input" ? detail : undefined;
    }, WAIT_TIMEOUT_MS);
    const parkedQuestion = parked.run?.interaction;
    const replyPayload = parked.next_tool_payloads.repo_write_agent_reply;
    expect(parkedQuestion).toMatchObject({
      status: "awaiting_input",
      turn_index: 1,
      questions: [{ question_id: "q-1", prompt: "Proceed?", options: ["yes", "no"] }]
    });
    // The supervisor view is publication-backed, so wait for the publication
    // that carries this park instead of assuming it already landed.
    const parkedSupervisor = await waitForValue("the parked supervisor publication", async () => {
      const supervisor = (await agentRuns(fixture, { repo_id: REPO_B })).supervisor;
      return supervisor?.active_run_id === replies && supervisor.status === "running" ? supervisor : undefined;
    }, WAIT_TIMEOUT_MS);
    expect(parkedSupervisor).toMatchObject({
      readiness: "ready",
      liveness: "alive",
      status: "running",
      active_run_id: replies,
      upstream_status: "healthy"
    });
    if (replyPayload === undefined) throw new Error("The parked run exposed no reply payload.");
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_A}:${completes}`,
      `gpt-repo:${REPO_B}:${replies}`
    ]);

    // The reply round trip goes through the public tool surface, and the
    // question identity it must carry is derived from the parked run's own
    // artifacts exactly like the accepted answer-consumption tests do.
    const questionArtifact = await new DelegationInteractionStore(repoOf(fixture, REPO_B).root)
      .readQuestion(REPO_B, replies, replyPayload.turn_index);
    if (questionArtifact === undefined) throw new Error("The parked run has no projected question artifact.");
    expect(replyPayload.expected_question_sha256).toBe(questionArtifact.sha256);
    expect(replyPayload.question_ids).toEqual(questionArtifact.question.questions.map(({ question_id }) => question_id));

    const reply = await writeAgentReply(fixture, {
      repo_id: REPO_B,
      run_id: replies,
      turn_index: replyPayload.turn_index,
      expected_question_sha256: replyPayload.expected_question_sha256,
      answers: replyPayload.question_ids.map((question_id) => ({ question_id, answer: "yes" }))
    });
    expect(reply).toMatchObject({ repo_id: REPO_B, run_id: replies, turn_index: 1 });
    expect(reply.agent_run.run).toMatchObject({ run_id: replies, effective_status: "awaiting_input" });

    await waitFor(
      "the replied run to complete",
      async () => (await readStatus(repoOf(fixture, REPO_B).root, replies))?.status === "completed",
      WAIT_TIMEOUT_MS
    );
    // The reply resumes the same logical operation: no replacement submission,
    // and the answer is delivered to the exact upstream interaction.
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_A}:${completes}`,
      `gpt-repo:${REPO_B}:${replies}`
    ]);
    expect(await callsNamed(fixture, "codex_answer_pending_interaction")).toEqual([
      {
        name: "codex_answer_pending_interaction",
        args: { interaction_id: "interaction-input", answers: { "upstream-q-1": "yes" } }
      }
    ]);
    expect(await readStatus(repoOf(fixture, REPO_B).root, replies)).toMatchObject({
      status: "completed",
      result_found: true
    });

    await waitFor("both repositories to release their slots", async () => {
      const [owner, queued] = await Promise.all([readSupervisor(fixture, REPO_A), readSupervisor(fixture, REPO_B)]);
      return owner?.active_run_id === null && queued?.active_run_id === null;
    }, WAIT_TIMEOUT_MS);

    // Final review of both completed runs stays on the public surface, and the
    // worktree evidence stays unstaged: a completed run is not a commit.
    const ownerReview = await codexReview(fixture, { repo_id: REPO_A, run_id: completes });
    expect(ownerReview).toMatchObject({ repo_id: REPO_A, run_id: completes, result_found: true });
    expect(ownerReview.git_review?.changed_paths.map(({ path }) => path)).toContain("src/app.ts");
    expect(ownerReview.git_review?.changed_paths.filter(({ staged }) => staged)).toEqual([]);
    const repliedReview = await codexReview(fixture, { repo_id: REPO_B, run_id: replies });
    expect(repliedReview).toMatchObject({ repo_id: REPO_B, run_id: replies, result_found: true });
    expect(repliedReview.git_review?.changed_paths.map(({ path }) => path)).toContain("src/app.ts");

    daemon.requestStop("requested");
    // The stop is truthful before it is durable: the daemon reports `stopping`
    // immediately and its last publication per repository is `stopped`.
    expect(daemon.snapshot().status).toBe("stopping");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    expect(daemon.snapshot().status).toBe("stopped");
    // Both repositories were scanned on every pass, and the malformed run was
    // skipped by discovery instead of aborting the pass around it.
    expect([...(finished.lastPass?.repos.map(({ repoId }) => repoId) ?? [])].sort()).toEqual([REPO_A, REPO_B]);
    const ownerOutcome = finished.lastPass?.repos.find(({ repoId }) => repoId === REPO_A);
    expect(ownerOutcome?.skipped).toContainEqual({ runId: malformed, reason: "malformed" });
    expect(ownerOutcome?.warnings).not.toContain("RUNNER_REPO_SCAN_FAILED");

    await expectCleanShutdown(fixture, published);
    await expectNoWorkerStartup(fixture);
    await expectNoInterrupts(fixture);
    await expectNoAutoCommit(fixture, gitBefore);
    await expectArtifactsUnchanged(frozen);
    // The malformed run stays exactly as it was found and never earns a status
    // artifact, a lease, or a submission of its own.
    expect(await readStatus(repoOf(fixture, REPO_A).root, malformed)).toBeUndefined();
    await expectMissingArtifact(join(repoOf(fixture, REPO_A).root, runPaths(malformed).lock_path));
    // Nothing was deleted either: every run directory the harness created is
    // still discoverable under the owner repository's runs root.
    expect(await readdir(join(repoOf(fixture, REPO_A).root, AGENT_RUNNER_RUNS_DIR)))
      .toEqual(expect.arrayContaining([completes, malformed, ".runner-supervisor.json"]));
    for (const [repoId, runId] of [[REPO_A, completes], [REPO_B, replies]] as const) {
      expect(await readStatus(repoOf(fixture, repoId).root, runId)).toMatchObject({ status: "completed" });
    }
  }, TEST_TIMEOUT_MS);

  test("isolates a retry, parked reply and finalization from another repository's long poll", async () => {
    const fixture = await createFixture({
      scenario: "operation-status-running", pollRecommended: true, recommendedPollAfterSeconds: 60
    });
    const long = "2026-09-15T130000Z-long";
    const replies = "2026-09-15T131000Z-reply";
    await prepareRun(fixture, REPO_A, long);
    const { daemon, result } = startDaemon(fixture, { maxConcurrentTasks: 2, pollIntervalMs: 100 });
    await waitFor("the first run in a long poll", async () =>
      (await readSupervisor(fixture, REPO_A))?.upstream_status === "healthy");

    await fixture.controlPlane.setScenario("health-tool-error");
    await prepareRun(fixture, REPO_B, replies);
    await waitFor("only the second run degraded", async () =>
      (await readSupervisor(fixture, REPO_B))?.status === "degraded");
    expect(daemon.snapshot().status).toBe("degraded");
    const polling = await readSupervisor(fixture, REPO_A);
    expect(polling).toMatchObject({ active_run_id: long, status: "running", upstream_status: "healthy" });
    expect(polling?.warnings.some((code) => code.startsWith("RUNNER_CONTROL_PLANE_"))).toBe(false);
    expect(daemon.snapshot().activeRuns).toHaveLength(2);

    await fixture.controlPlane.setScenario("answer-completed");
    await waitFor("the second run parked", async () =>
      daemon.snapshot().activeRuns.some((run) => run.repoId === REPO_B && run.parked));
    const reply = (await agentRuns(fixture, { repo_id: REPO_B, run_id: replies })).next_tool_payloads.repo_write_agent_reply;
    if (reply === undefined) throw new Error("Missing reply for the parked run.");
    await writeAgentReply(fixture, {
      repo_id: REPO_B, run_id: replies, turn_index: reply.turn_index,
      expected_question_sha256: reply.expected_question_sha256,
      answers: reply.question_ids.map((question_id) => ({ question_id, answer: "yes" }))
    });
    await waitFor("the second run to finalize", async () =>
      (await readStatus(repoOf(fixture, REPO_B).root, replies))?.status === "completed"
      && daemon.snapshot().activeRuns.length === 1);
    expect(daemon.snapshot().activeRuns).toEqual([{ repoId: REPO_A, runId: long, parked: false }]);
    expect(daemon.snapshot().status).toBe("running");
    daemon.requestStop("requested");
    await result;
    expect(await readStatus(repoOf(fixture, REPO_A).root, long)).toMatchObject({ status: "running" });

    await fixture.controlPlane.setScenario("operation-status-completed");
    const restarted = startDaemon(fixture, { maxConcurrentTasks: 2 });
    await waitFor("the original poll to finalize after restart", async () =>
      (await readStatus(repoOf(fixture, REPO_A).root, long))?.status === "completed");
    restarted.daemon.requestStop("requested");
    await restarted.result;
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${long}`, `gpt-repo:${REPO_B}:${replies}`]);
    for (const [repo_id, run_id] of [[REPO_A, long], [REPO_B, replies]] as const) {
      const review = await codexReview(fixture, { repo_id, run_id });
      expect(review).toMatchObject({ repo_id, run_id, result_found: true });
      expect(review.git_review?.changed_paths.map(({ path }) => path)).toEqual(["src/app.ts"]);
    }
  }, TEST_TIMEOUT_MS);

  test("survives a failing upstream with a bounded cadence and resumes to completion", async () => {
    const fixture = await createFixture({ scenario: "operation-status-running", pollRecommended: false });
    const runId = "2026-09-15T133000Z-integration-upstream-outage";
    await prepareRun(fixture, REPO_A, runId);
    const gitBefore = await captureRepoStates(fixture);
    const published = recordPublications();
    // The cadence is the daemon's only brake on a failing upstream, so a broken
    // call must be backed by a realistic pass interval.
    const { daemon, result } = startDaemon(fixture, { scanIntervalMs: 10, pollIntervalMs: 1_500, heartbeatIntervalMs: 100 });

    await waitFor("the admitted run", async () => daemon.snapshot().activeRunId === runId);
    await waitFor("the submission", async () => (await submitIdentities(fixture)).length === 1);
    await waitFor(
      "the running status",
      async () => (await readStatus(repoOf(fixture, REPO_A).root, runId))?.status === "running"
    );

    const restoreUpstream = await breakUpstream(fixture);
    try {
      await waitFor(
        "the degraded upstream",
        async () => daemon.snapshot().upstreamStatus === "degraded" && daemon.snapshot().status === "degraded",
        WAIT_TIMEOUT_MS
      );
      const degraded = await waitForValue("the degraded supervisor publication", async () => {
        const state = await readSupervisor(fixture, REPO_A);
        return state?.status === "degraded" && state.active_run_id === runId ? state : undefined;
      }, WAIT_TIMEOUT_MS);
      // The daemon survives, keeps the admission it already made, and reports
      // bounded upstream codes instead of an unbounded failure record.
      expect(degraded).toMatchObject({ status: "degraded", upstream_status: "degraded", active_run_id: runId });
      const degradedWarnings = daemon.snapshot().warnings;
      expect(degradedWarnings.length).toBeLessThanOrEqual(20);
      expect(degradedWarnings.filter((code) => TRANSIENT_WARNING_CODES[code] !== true))
        .toEqual([expect.stringMatching(/^RUNNER_CONTROL_PLANE_/)]);
      // The public supervisor view serves the same bounded truth.
      const publicDegraded = await waitForValue("the degraded public supervisor view", async () => {
        const supervisor = (await agentRuns(fixture, { repo_id: REPO_A })).supervisor;
        return supervisor?.upstream_status === "degraded" ? supervisor : undefined;
      }, WAIT_TIMEOUT_MS);
      expect(publicDegraded).toMatchObject({
        readiness: "degraded",
        liveness: "alive",
        upstream_status: "degraded",
        active_run_id: runId
      });

      // A failing upstream is retried on the pass cadence, never in a tight
      // loop. The broken executable records every launch attempt, so this is a
      // deliberate wall-clock proof rather than a pass-count assertion.
      const attemptsWhileDegraded = await failingAttempts(fixture);
      await sleep(600);
      expect(await failingAttempts(fixture)).toBeLessThanOrEqual(attemptsWhileDegraded + 1);
      expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${runId}`]);
      expect(daemon.snapshot()).toMatchObject({ admission: "active", activeRunId: runId });
    } finally {
      await restoreUpstream();
    }

    // The retained admission resumes exactly where it stopped: the same run is
    // submitted once, finalized once, and the upstream is healthy again.
    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor(
      "the retained admission to complete after recovery",
      async () => (await readStatus(repoOf(fixture, REPO_A).root, runId))?.status === "completed",
      WAIT_TIMEOUT_MS
    );
    await waitFor(
      "the recovered upstream",
      async () => (await readSupervisor(fixture, REPO_A))?.upstream_status === "healthy",
      WAIT_TIMEOUT_MS
    );
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${runId}`]);
    expect(await readStatus(repoOf(fixture, REPO_A).root, runId)).toMatchObject({
      status: "completed",
      result_found: true
    });

    daemon.requestStop("requested");
    const finished = await result;

    expect(finished.stopReason).toBe("requested");
    await expectCleanShutdown(fixture, published);
    await expectNoWorkerStartup(fixture);
    // The outage never became a second logical operation and never interrupted
    // the task.
    await expectNoInterrupts(fixture);
    expect(await callsNamed(fixture, "codex_submit_task")).toHaveLength(1);
    await expectNoAutoCommit(fixture, gitBefore);
  }, TEST_TIMEOUT_MS);

  test("converges a fresh instance on the existing bindings with one submit per run", async () => {
    const fixture = await createFixture({ scenario: "answer-completed", pollRecommended: false });
    const parked = "2026-09-15T134000Z-integration-restart-parked";
    const queued = "2026-09-15T135000Z-integration-restart-queued";
    await prepareRun(fixture, REPO_A, parked);
    await prepareRun(fixture, REPO_B, queued);
    const ownerRoot = repoOf(fixture, REPO_A).root;
    const gitBefore = await captureRepoStates(fixture);
    const published = recordPublications();
    const first = startDaemon(fixture, { pollIntervalMs: 500, heartbeatIntervalMs: 100 });

    await waitFor(
      "the parked admission",
      async () => first.daemon.snapshot().activeRunId === parked && first.daemon.snapshot().admission === "parked",
      WAIT_TIMEOUT_MS
    );
    await waitForValue("the projected interaction question", async () => {
      const question = await readQuestionArtifact(fixture, REPO_A, parked, 1);
      return question === undefined ? undefined : question;
    }, WAIT_TIMEOUT_MS);
    // The parked run holds durable evidence a restart must preserve: its lease,
    // its control-plane binding, and the projected question it waits on.
    expect(await leaseExists(join(ownerRoot, runPaths(parked).lock_path))).toBe(true);
    const binding = await new ControlPlaneStateStore(ownerRoot).read(REPO_A, parked);
    expect(binding?.operation_id).not.toBeNull();
    // Task artifacts and the pending question are immutable across recovery,
    // while the lifecycle status and the control-plane binding legitimately
    // advance when the run resumes, so only the first set is checked at the end.
    const frozenTaskArtifacts = await freezeArtifacts([
      ...runArtifactPaths(fixture, REPO_A, parked),
      ...runArtifactPaths(fixture, REPO_B, queued),
      join(ownerRoot, interactionPaths(parked, 1).question_path)
    ]);
    const frozenStopState = await freezeArtifacts([
      join(ownerRoot, runPaths(parked).status_path),
      join(ownerRoot, runPaths(parked).control_plane_path)
    ]);

    first.daemon.requestStop("requested");
    expect(first.daemon.snapshot().status).toBe("stopping");
    const firstFinished = await first.result;

    expect(firstFinished.stopReason).toBe("requested");
    // A clean stop releases only the lease this instance owned, and it preserves
    // every durable artifact of the parked run: the binding, the pending
    // interaction, and the lifecycle status all survive untouched.
    await expectMissingArtifact(join(ownerRoot, runPaths(parked).lock_path));
    await expectArtifactsUnchanged(frozenTaskArtifacts);
    await expectArtifactsUnchanged(frozenStopState);
    expect(await readStatus(ownerRoot, parked)).toMatchObject({ status: "awaiting_input", result_found: false });
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${parked}`]);

    const second = startDaemon(fixture, { pollIntervalMs: 500, heartbeatIntervalMs: 100 });
    await waitFor(
      "the fresh instance to recover the parked run",
      async () => second.daemon.snapshot().activeRunId === parked && second.daemon.snapshot().admission === "parked",
      WAIT_TIMEOUT_MS
    );
    // Recovery adopts the existing binding instead of claiming the run again,
    // and the upstream never sees a second logical operation.
    expect(second.daemon.snapshot().warnings).not.toContain("RUNNER_DAEMON_ACTIVE");
    expect(await submitIdentities(fixture)).toEqual([`gpt-repo:${REPO_A}:${parked}`]);
    expect((await new ControlPlaneStateStore(ownerRoot).read(REPO_A, parked))?.operation_id).toBe(binding?.operation_id);

    const detail = await agentRuns(fixture, { repo_id: REPO_A, run_id: parked });
    const replyPayload = detail.next_tool_payloads.repo_write_agent_reply;
    if (replyPayload === undefined) throw new Error("The recovered run exposed no reply payload.");
    expect(detail.run).toMatchObject({ run_id: parked, effective_status: "awaiting_input" });
    const questionArtifact = await readQuestionArtifact(fixture, REPO_A, parked, replyPayload.turn_index);
    if (questionArtifact === undefined) throw new Error("The recovered run has no projected question artifact.");
    expect(replyPayload.expected_question_sha256).toBe(questionArtifact.sha256);
    await writeAgentReply(fixture, {
      repo_id: REPO_A,
      run_id: parked,
      turn_index: replyPayload.turn_index,
      expected_question_sha256: replyPayload.expected_question_sha256,
      answers: replyPayload.question_ids.map((question_id) => ({ question_id, answer: "yes" }))
    });
    await waitFor(
      "the recovered run to complete",
      async () => (await readStatus(ownerRoot, parked))?.status === "completed",
      WAIT_TIMEOUT_MS
    );

    // The same instance then progresses the other repository's queued run.
    await fixture.controlPlane.setScenario("operation-status-completed");
    await waitFor(
      "the queued run of the second repository to complete",
      async () => (await readStatus(repoOf(fixture, REPO_B).root, queued))?.status === "completed",
      WAIT_TIMEOUT_MS
    );
    // One logical operation per run across both instances, each with the stable
    // documented identity, and no replacement submission anywhere.
    expect(await submitIdentities(fixture)).toEqual([
      `gpt-repo:${REPO_A}:${parked}`,
      `gpt-repo:${REPO_B}:${queued}`
    ]);
    expect(await callsNamed(fixture, "codex_answer_pending_interaction")).toHaveLength(1);

    second.daemon.requestStop("requested");
    const secondFinished = await second.result;

    expect(secondFinished.stopReason).toBe("requested");
    expect(await new DelegationSupervisorStore(ownerRoot).read()).toMatchObject({ last_claimed_run_id: null });
    await expectCleanShutdown(fixture, published);
    await expectNoWorkerStartup(fixture);
    await expectNoInterrupts(fixture);
    await expectNoAutoCommit(fixture, gitBefore);
    // The recovered run keeps its original prompt, manifest, RESULT and question
    // artifacts: recovery rewrote nothing but its own lifecycle state.
    await expectArtifactsUnchanged(frozenTaskArtifacts);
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

/** One observed supervisor publication: the input the daemon sent and its revision. */
type PublicationRecord = { input: SupervisorPublishInput; revision: number };

/** The pre-run Git and artifact state a run must leave byte-identical. */
type RepoState = {
  repoId: string;
  headSha: string;
  commits: string;
  status: string;
  indexChanges: string;
  remotes: string[];
  remoteRefs: string[];
};

async function createFixture(
  controlPlaneOptions: Omit<FakeControlPlaneOptions, "directory" | "name">
): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "runner-daemon-integration-"));
  tempRoots.push(tempRoot);

  const repos = new Map<string, RepoEntry>();
  for (const repoId of [REPO_A, REPO_B]) {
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
  await git(root, ["config", "user.name", "Runner daemon integration"]);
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
  const daemon = new ObservingDaemon({ startup });
  const started = { daemon, result: daemon.run() };
  startedDaemons.push(started);
  return started;
}

async function prepareRun(fixture: Fixture, repoId: string, runId: string): Promise<void> {
  const { root, baseline } = repoOf(fixture, repoId);
  await writeQueuedV3Run(root, runId, {
    repo_id: repoId,
    runner: "codex_app_server",
    validation: null,
    baseline
  });
  await writeFile(join(root, "src", "app.ts"), "export const app = 2;\n", "utf8");
  await writeV3Result(root, runId, { changed_files: ["src/app.ts"] });
}

/**
 * A run whose manifest cannot be read: discovery must degrade it to a bounded
 * skip, and it must never block the healthy runs that share its repository.
 */
async function prepareMalformedRun(fixture: Fixture, repoId: string, runId: string): Promise<void> {
  const { root, baseline } = repoOf(fixture, repoId);
  await writeQueuedV3Run(root, runId, { repo_id: repoId, runner: "codex_app_server", validation: null, baseline });
  await writeFile(join(root, runPaths(runId).manifest_path), "{ \"schema_version\": 3,\n", "utf8");
}

function repoOf(fixture: Fixture, repoId: string): RepoEntry {
  const entry = fixture.repos.get(repoId);
  if (entry === undefined) throw new Error(`Unknown fixture repository ${repoId}.`);
  return entry;
}

async function agentRuns(fixture: Fixture, input: AgentRunsInput): Promise<AgentRunsResult> {
  const result = await agentRunsHandler(input, { registry: fixture.registry });
  return payloadOf(AgentRunsResultSchema, result.structuredContent);
}

async function writeAgentReply(fixture: Fixture, input: AgentReplyInput): Promise<AgentReplyResult> {
  const result = await writeAgentReplyHandler(input, { registry: fixture.registry });
  return payloadOf(AgentReplyResultSchema, result.structuredContent);
}

async function codexReview(fixture: Fixture, input: CodexReviewInput): Promise<CodexReviewResult> {
  const result = await codexReviewHandler(input, { registry: fixture.registry });
  return payloadOf(CodexReviewResultSchema, result.structuredContent);
}

/** A failing public tool call is a hard failure, never a silently empty payload. */
function payloadOf<T>(schema: ZodType<T>, structuredContent: unknown): T {
  const parsed = schema.safeParse(structuredContent);
  if (!parsed.success) {
    throw new Error(`Tool call returned an unexpected payload: ${JSON.stringify(structuredContent)}`);
  }
  return parsed.data;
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

async function repoScans(fixture: Fixture): Promise<Record<string, string | null>> {
  const [owner, other] = await Promise.all([readSupervisor(fixture, REPO_A), readSupervisor(fixture, REPO_B)]);
  return { [REPO_A]: owner?.last_scan_at ?? null, [REPO_B]: other?.last_scan_at ?? null };
}

async function readQuestionArtifact(fixture: Fixture, repoId: string, runId: string, turnIndex: number) {
  try {
    return await new DelegationInteractionStore(repoOf(fixture, repoId).root).readQuestion(repoId, runId, turnIndex);
  } catch {
    // A projection may still be mid-write; the next poll observes it.
    return undefined;
  }
}

function runArtifactPaths(fixture: Fixture, repoId: string, runId: string): string[] {
  const { root } = repoOf(fixture, repoId);
  const paths = runPaths(runId);
  return [
    join(root, paths.manifest_path),
    join(root, paths.prompt_path),
    join(root, paths.result_json_path)
  ];
}

/**
 * Freeze the bytes of every artifact a run already produced. The harness
 * compares them after the daemon has passed over the repository, so "nothing
 * improper was rewritten or deleted" is a byte-level claim.
 */
async function freezeArtifacts(paths: string[]): Promise<Map<string, string>> {
  const frozen = new Map<string, string>();
  for (const path of paths) {
    frozen.set(path, createHash("sha256").update(await readFile(path)).digest("hex"));
  }
  return frozen;
}

async function expectArtifactsUnchanged(frozen: Map<string, string>): Promise<void> {
  for (const [path, digest] of frozen) {
    expect([path, createHash("sha256").update(await readFile(path)).digest("hex")]).toEqual([path, digest]);
  }
}

async function expectMissingArtifact(path: string): Promise<void> {
  await expect(access(path)).rejects.toMatchObject({ code: "ENOENT" });
}

async function leaseExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Prove the clean shutdown contract for a stopped daemon: the last published
 * state of every repository is `stopped` with no admitted run, the run leases
 * are released for a later instance, and no snapshot carries an admission,
 * lease, or progress code.
 */
async function expectCleanShutdown(fixture: Fixture, published: PublicationRecord[]): Promise<void> {
  for (const repoId of [REPO_A, REPO_B]) {
    const state = await waitForValue(`the stopped publication for ${repoId}`, async () => {
      const candidate = await readSupervisor(fixture, repoId);
      return candidate?.status === "stopped" ? candidate : undefined;
    }, WAIT_TIMEOUT_MS);
    expect(state).toMatchObject({ repo_id: repoId, status: "stopped", active_run_id: null });
    expect(state.warnings.length).toBeLessThanOrEqual(20);
    expect(state.warnings.filter((code) => FORBIDDEN_WARNINGS[code] === true)).toEqual([]);
    expect(published.filter((record) => record.input.repo_id === repoId).at(-1)?.input.status).toBe("stopped");
  }
}

/**
 * The only processes behind this upstream are the adapter's own connections:
 * one launch per tool call, every call inside the stable control-plane surface,
 * and no worker start or autostart anywhere in the call log.
 */
async function expectNoWorkerStartup(fixture: Fixture): Promise<void> {
  const calls = await fixture.controlPlane.readCalls();
  const launches = await fixture.controlPlane.readLaunches();
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.filter(({ name }) => CONTROL_PLANE_TOOLS[name] !== true)).toEqual([]);
  expect(calls.map(({ name }) => name).filter((name) => /worker|autostart/i.test(name))).toEqual([]);
  // One launch is one adapter connection, and an adapter issues at least one
  // call, so launches can never exceed calls - anything beyond that would be a
  // process this runner started on its own.
  expect(launches.length).toBeGreaterThan(0);
  expect(launches.length).toBeLessThanOrEqual(calls.length);
}

async function expectNoInterrupts(fixture: Fixture): Promise<void> {
  expect(await callsNamed(fixture, "codex_interrupt_turn")).toEqual([]);
}

/**
 * A completed run must not commit, stage, or push anything: HEAD, the commit
 * count, the index, and the working tree stay exactly as the harness left them,
 * and no remote is configured for any of it to reach.
 */
async function expectNoAutoCommit(fixture: Fixture, before: RepoState[]): Promise<void> {
  for (const state of before) {
    const after = await captureRepoState(fixture, state.repoId);
    expect(after).toEqual(state);
    expect(after.remotes).toEqual([]);
    expect(after.remoteRefs).toEqual([]);
  }
}

async function captureRepoStates(fixture: Fixture): Promise<RepoState[]> {
  return Promise.all([captureRepoState(fixture, REPO_A), captureRepoState(fixture, REPO_B)]);
}

async function captureRepoState(fixture: Fixture, repoId: string): Promise<RepoState> {
  const { root } = repoOf(fixture, repoId);
  return {
    repoId,
    headSha: (await git(root, ["rev-parse", "HEAD"])).trim(),
    commits: (await git(root, ["rev-list", "--count", "HEAD"])).trim(),
    status: await git(root, ["status", "--porcelain"]),
    indexChanges: await git(root, ["diff", "--cached", "--raw"]),
    remotes: (await git(root, ["remote"])).split(/\r?\n/).filter(Boolean),
    remoteRefs: (await git(root, ["for-each-ref", "refs/remotes"])).split(/\r?\n/).filter(Boolean)
  };
}

/**
 * Replace the configured control-plane executable with a script that records
 * every launch attempt and fails immediately, and return the restore step. The
 * daemon reads the path from its settings, so this switch is exactly what a
 * broken upstream looks like from the runner's side.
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
  for (let attempt = 0; ; attempt += 1) {
    const temporaryPath = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporaryPath, content);
    if (process.platform !== "win32") await chmod(temporaryPath, 0o755);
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

/**
 * Record every supervisor publication while the real store keeps writing.
 * Entries are appended in call order, so per-repository sequences are stable and
 * can prove both fair scanning and the final `stopped` state.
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

/** The scan evidence every repository publication carried, in publication order. */
function scanSequence(published: PublicationRecord[], repoId: string): Array<string | null> {
  return published.filter((record) => record.input.repo_id === repoId).map((record) => record.input.last_scan_at);
}

async function callsNamed(fixture: Fixture, name: string): Promise<FakeControlPlaneCall[]> {
  return (await fixture.controlPlane.readCalls()).filter((call) => call.name === name);
}

async function submitIdentities(fixture: Fixture): Promise<string[]> {
  return (await callsNamed(fixture, "codex_submit_task"))
    .map((call) => String(call.args.client_request_id));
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

/**
 * Poll interval for observable state. Run artifacts are replaced through an
 * atomic rename, and on this host a read that lands inside the replacement can
 * make the *writer's* rename fail with a transient EPERM, so the harness reads
 * as rarely as its bounded timeouts allow.
 */
const POLL_INTERVAL_MS = 100;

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

