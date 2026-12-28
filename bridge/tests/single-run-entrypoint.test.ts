import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import type { DelegationRunManifestV3 } from "../src/contracts/delegation-v3.contract.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { runCodexTaskCli } from "../src/cli/run-codex-task.js";
import { createMcpServer } from "../src/register.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import * as resultFinalizer from "../src/runner/result-finalizer.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { progressAdmittedRun } from "../src/runner/runner-progress.js";
import { runSingleDelegation } from "../src/runner/single-run-entrypoint.js";
import { GitService } from "../src/services/git-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolRegistry } from "../src/tools/registry.js";
import {
  writeQueuedV3Run,
  writeV3Result,
  type V3ResultOptions
} from "./fixtures/delegation-v3-run-fixture.js";
import { createFakeControlPlane, type FakeControlPlane, type FakeControlPlaneOptions } from "./fixtures/fake-control-plane-executable.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map(removeRepoFixture));
});

describe("single-run entrypoint", () => {
  test("returns an expired observation as history in both the CLI result and MCP detail", async () => {
    const fixture = await createFixture("observation-progress");
    const runId = "2026-12-20T120000Z-observed";
    await prepareRun(fixture, runId);
    const result = await runSingle(fixture, runId);
    expect(result).toMatchObject({
      upstreamStatus: "running",
      controlPlane: {
        activity: "outcome_unknown", executionObservation: {
          state: "unknown", recordedStatus: "running", currentStatus: null, stage: "executing_tool"
        },
        reconciliationState: { trustedTerminal: false }
      }
    });
    const server = createMcpServer({ registry: fixture.registry });
    const client = new Client({ name: "observation-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
    try {
      await client.listTools();
      const detail = await client.callTool({ name: "repo_agent_runs", arguments: { repo_id: "fixture", run_id: runId } });
      expect(detail.structuredContent).toMatchObject({ run: { control_plane: result.controlPlane } });
      expect(JSON.stringify(detail.structuredContent)).not.toContain("rawCommand");
    } finally {
      await Promise.all([server.close(), client.close()]);
    }
  }, 30_000);

  test("runs one eligible queued run through claim, submit, and completed observation", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090000Z-entrypoint-success";
    await prepareRun(fixture, runId);
    await writeFile(fixture.projectPath, "export const app = 2;\n", "utf8");
    await writeV3Result(fixture.root, runId, { changed_files: ["src/app.ts"] });
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const result = await runSingle(fixture, runId);

    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "completed",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "completed",
      revision: 3,
      result_found: true,
      completed_at: expect.any(String),
      head_before: fixture.baseline.head_sha,
      head_after: fixture.baseline.head_sha,
      worktree_fingerprint_before: fixture.baseline.worktree_fingerprint,
      worktree_fingerprint_after: beforeGit.fingerprint,
      changed_paths: ["src/app.ts"]
    });
    expect(status.validation).toEqual({ status: "missing", profile: null, artifact_path: null });
    expect(status.commit).toEqual({ attempted: false, allowed: false, status: "skipped", commit_sha: null });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event",
      "result_detected",
      "completed"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
    const beforeMcp = await readGitSnapshot(fixture);
    const server = createMcpServer({ registry: fixture.registry });
    const client = new Client({ name: "single-run-entrypoint-success-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport)
    ]);
    let agentRunsResult: {
      ok: boolean;
      mode: string;
      run?: {
        effective_status: string;
        manifest_version: number;
        result_presence: { result_json: boolean; reviewable: boolean; legacy_result_md?: boolean };
        status?: { status: string; result_found: boolean };
      };
      next_tool_payloads?: { repo_codex_review?: { repo_id: string; run_id: string } };
    };
    let reviewResult: {
      result_found: boolean;
      result_source?: string;
      technical_readiness: {
        status: string;
        checks: { integrity: string; baseline: string; scope: string; change_attribution: string; technical_acceptance: string };
      };
      review_attestation: { status: string };
      codex_result?: { source: string };
    };
    try {
      const agentRuns = await client.callTool({
        name: "repo_agent_runs",
        arguments: { repo_id: "fixture", run_id: runId }
      });
      expect(agentRuns.isError).toBeUndefined();
      agentRunsResult = agentRuns.structuredContent as typeof agentRunsResult;
      expect(agentRunsResult).toMatchObject({
        ok: true,
        mode: "detail",
        run: {
          effective_status: "completed",
          manifest_version: 3,
          result_presence: { result_json: true, reviewable: true },
          status: { status: "completed", result_found: true }
        },
        next_tool_payloads: { repo_codex_review: { repo_id: "fixture", run_id: runId } }
      });
      expect(agentRunsResult.run?.result_presence.legacy_result_md).toBeUndefined();

      const review = await client.callTool({
        name: "repo_codex_review",
        arguments: { repo_id: "fixture", run_id: runId }
      });
      expect(review.isError).toBeUndefined();
      reviewResult = review.structuredContent as typeof reviewResult;
      expect(reviewResult).toMatchObject({
        result_found: true,
        result_source: "RESULT.json",
        technical_readiness: {
          status: "passed",
          checks: {
            integrity: "passed",
            baseline: "passed",
            scope: "passed",
            change_attribution: "passed",
            technical_acceptance: "passed"
          }
        },
        review_attestation: { status: "missing" },
        codex_result: { source: "RESULT.json" }
      });
      expect(reviewResult).not.toHaveProperty("legacy_result_path");
    } finally {
      await client.close();
      await server.close();
    }

    const afterMcp = await readGitSnapshot(fixture);
    expectGitSnapshotUnchanged(beforeMcp, afterMcp);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expect(await readOptional(join(fixture.root, runPaths(runId).run_dir, "review.json"))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).run_dir, "review-gate.json"))).toBeUndefined();
    expect(await readOptional(join(fixture.root, ".chatgpt", "validation", "latest.json"))).toBeUndefined();
    const publicResponses = JSON.stringify({ agentRuns: agentRunsResult, review: reviewResult });
    expect(publicResponses).not.toContain(fixture.root);
    expect(publicResponses).not.toMatch(/operation-|thread-|turn-|workflow-/);
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task",
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_get_operation_status",
      "codex_get_operation_status"
    ]);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("restarts a bounded running run without resubmitting the bound operation", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running"],
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090010Z-entrypoint-restart-running";
    await prepareRun(fixture, runId);

    const first = await runSingle(fixture, runId);
    const beforeSecondCalls = await readCalls(fixture.callLogPath);
    const second = await runSingle(fixture, runId);

    expect(first).toMatchObject({
      status: "running",
      stopReason: "poll_not_recommended",
      upstreamStatus: "running",
      controlPlane: { activity: "outcome_unknown" }
    });
    expect(second).toMatchObject({
      status: "running",
      stopReason: "poll_not_recommended",
      upstreamStatus: "running",
      controlPlane: { activity: "outcome_unknown" }
    });
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect(calls.slice(beforeSecondCalls.length).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_health_summary",
      "codex_get_operation_status"
    ]);
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "started")).toHaveLength(1);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "running", revision: 2 });
    expect(await readDurableIdempotencyState(fixture.idempotencyStatePath)).toMatchObject({
      operation_sequence: 1,
      operations: [expect.objectContaining({
        operationId: "operation-1",
        clientRequestId: `gpt-repo:fixture:${runId}`
      })]
    });
  });

  test("recovers a lost submit acknowledgement through the same single-run entrypoint", async () => {
    const fixture = await createFixture("submit-lost-ack", {
      statusSequence: ["completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090011Z-entrypoint-lost-ack";
    await prepareRun(fixture, runId, { result: {} });

    await expect(runSingle(fixture, runId)).rejects.toBeDefined();
    const recovered = await runSingle(fixture, runId);
    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");

    expect(recovered).toMatchObject({
      status: "completed",
      stopReason: "completed_observed",
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    expect(submitCalls).toHaveLength(2);
    expect(submitCalls.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:fixture:${runId}`,
      `gpt-repo:fixture:${runId}`
    ]);
    expect(await readDurableIdempotencyState(fixture.idempotencyStatePath)).toMatchObject({
      operation_sequence: 1,
      operations: [expect.objectContaining({ operationId: "operation-1" })]
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "started")).toHaveLength(1);
  });

  test("returns a terminal run without resubmitting or rewriting its outcome", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090012Z-entrypoint-terminal-repeat";
    await prepareRun(fixture, runId, { result: {} });

    const first = await runSingle(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);
    const second = await runSingle(fixture, runId);

    expect(first.status).toBe("completed");
    expect(second).toMatchObject({
      status: "completed",
      stopReason: "terminal",
      observations: 0,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
    expect(await readCalls(fixture.callLogPath)).toEqual(beforeCalls);
  });

  test("keeps blocked_verification terminal across restart even when RESULT remains invalid", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090016Z-entrypoint-blocked-restart";
    await prepareRun(fixture, runId, { result: {} });
    await writeFile(join(fixture.root, runPaths(runId).result_json_path), "{ malformed RESULT\n", "utf8");

    const first = await runSingle(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);
    const second = await runSingle(fixture, runId);

    expect(first.status).toBe("blocked_verification");
    expect(second).toMatchObject({
      status: "blocked_verification",
      stopReason: "terminal",
      observations: 0,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
    expect(await readCalls(fixture.callLogPath)).toEqual(beforeCalls);
  });

  test("preserves awaiting_input across clean restart without a second submission", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-31T090013Z-entrypoint-awaiting-restart";
    await prepareRun(fixture, runId);

    const first = await runSingle(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const second = await runSingle(fixture, runId);
    const calls = await readCalls(fixture.callLogPath);

    expect(first).toMatchObject({ status: "awaiting_input", stopReason: "awaiting_input" });
    expect(second).toMatchObject({
      status: "awaiting_input",
      stopReason: "awaiting_input",
      upstreamStatus: "waiting_for_user_input"
    });
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_requested")).toHaveLength(1);
  });

  test("completes the public-tool question and reply round trip through the single-run entrypoint", async () => {
    const fixture = await createFixture("answer-valid", {
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090013Z-entrypoint-public-reply";
    await prepareRun(fixture, runId, { result: {} });
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const first = await runSingle(fixture, runId);
    expect(first).toMatchObject({
      status: "awaiting_input",
      stopReason: "awaiting_input",
      upstreamStatus: "waiting_for_user_input"
    });
    const beforeReplyCalls = await readCalls(fixture.callLogPath);
    const server = createMcpServer({ registry: fixture.registry });
    const client = new Client({ name: "single-run-public-reply-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const pending = await client.callTool({
        name: "repo_agent_runs",
        arguments: { repo_id: "fixture", run_id: runId }
      });
      expect(pending.isError).toBeUndefined();
      expect(pending.structuredContent).toMatchObject({
        ok: true,
        mode: "detail",
        run: { effective_status: "awaiting_input" }
      });
      const detail = pending.structuredContent as {
        next_tool_payloads: {
          repo_write_agent_reply: {
            repo_id: string;
            run_id: string;
            turn_index: number;
            expected_question_sha256: string;
            question_ids: string[];
          };
        };
      };
      const replyPayload = detail.next_tool_payloads.repo_write_agent_reply;
      expect(replyPayload).toEqual({
        repo_id: "fixture",
        run_id: runId,
        turn_index: 1,
        expected_question_sha256: expect.stringMatching(/^[a-f0-9]{64}$/),
        question_ids: ["q-1"]
      });

      const reply = await client.callTool({
        name: "repo_write_agent_reply",
        arguments: {
          ...replyPayload,
          answers: replyPayload.question_ids.map((question_id) => ({ question_id, answer: "yes" }))
        }
      });
      expect(reply.isError).toBeUndefined();
      expect(reply.structuredContent).toMatchObject({
        ok: true,
        repo_id: "fixture",
        run_id: runId,
        turn_index: 1,
        written_path: expect.any(String),
        next_tool_payloads: { repo_agent_runs: { repo_id: "fixture", run_id: runId } }
      });
      expect(await readCalls(fixture.callLogPath)).toEqual(beforeReplyCalls);
      expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "awaiting_input" });

      const resumed = await runSingle(fixture, runId);
      expect(resumed).toMatchObject({
        status: "running",
        stopReason: "poll_not_recommended",
        upstreamStatus: "running"
      });
      expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "running" });
      const running = await client.callTool({
        name: "repo_agent_runs",
        arguments: { repo_id: "fixture", run_id: runId }
      });
      expect(running.isError).toBeUndefined();
      expect(running.structuredContent).toMatchObject({
        ok: true,
        run: { effective_status: "running", status: { status: "running" } }
      });
      expect(running.structuredContent).not.toHaveProperty("next_tool_payloads.repo_write_agent_reply");
      expect((await readEvents(fixture.root, runId))
        .map(({ event_type }) => event_type)
        .filter((event) => ["input_requested", "thread_resumed", "input_received"].includes(event)))
        .toEqual(["input_requested", "thread_resumed", "input_received"]);

      await fixture.setScenario("operation-status-completed");
      const finalized = await runSingle(fixture, runId);
      expect(finalized).toMatchObject({
        status: "completed",
        stopReason: "completed_observed",
        upstreamStatus: "completed"
      });
      expect(await readStatus(fixture.root, runId)).toMatchObject({
        status: "completed",
        result_found: true,
        completed_at: expect.any(String),
        validation: { status: "missing", profile: null, artifact_path: null },
        commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null }
      });

      const completed = await client.callTool({
        name: "repo_agent_runs",
        arguments: { repo_id: "fixture", run_id: runId }
      });
      expect(completed.isError).toBeUndefined();
      expect(completed.structuredContent).toMatchObject({
        ok: true,
        run: {
          effective_status: "completed",
          result_presence: { result_json: true, reviewable: true },
          status: { status: "completed", result_found: true }
        }
      });
      expect(completed.structuredContent).not.toHaveProperty("next_tool_payloads.repo_write_agent_reply");
    } finally {
      await client.close();
      await server.close();
    }

    const eventTypes = (await readEvents(fixture.root, runId)).map(({ event_type }) => event_type);
    expect(eventTypes.filter((event) => [
      "input_requested", "thread_resumed", "input_received", "result_detected", "completed"
    ].includes(event))).toEqual([
      "input_requested", "thread_resumed", "input_received", "result_detected", "completed"
    ]);
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toEqual([{
      name: "codex_answer_pending_interaction",
      args: { interaction_id: "interaction-input", answers: { "upstream-q-1": "yes" } }
    }]);
    expect(calls.every(({ name }) => [
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task",
      "codex_get_operation_status",
      "codex_list_pending_interactions",
      "codex_answer_pending_interaction"
    ].includes(name))).toBe(true);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
    await assertNoFinalizationArtifacts(fixture.root, runId);
  });

  test("reconciles authoritative completion while locally awaiting input", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-31T090013Z-entrypoint-awaiting-completed";
    await prepareRun(fixture, runId, { result: {} });

    const first = await runSingle(fixture, runId);
    expect(first.status).toBe("awaiting_input");
    await fixture.setScenario("operation-status-completed");

    const recovered = await runSingle(fixture, runId);
    expect(recovered).toMatchObject({
      status: "completed",
      stopReason: "completed_observed",
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "input_requested",
      "adapter_event",
      "result_detected",
      "completed"
    ]);
  });

  test.each([
    ["failed", "failed"],
    ["canceled", "canceled"]
  ] as const)("maps authoritative %s while locally awaiting input", async (operationStatus, expectedStatus) => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = `2026-08-31T090013Z-entrypoint-awaiting-${operationStatus}`;
    await prepareRun(fixture, runId);

    const first = await runSingle(fixture, runId);
    expect(first.status).toBe("awaiting_input");
    await fixture.setScenario(`operation-status-${operationStatus}`);

    const recovered = await runSingle(fixture, runId);
    expect(recovered).toMatchObject({
      status: expectedStatus,
      stopReason: expectedStatus,
      upstreamStatus: operationStatus
    });
  });

  test("does not reopen a terminal run when a late local reply exists", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = "2026-08-31T090013Z-entrypoint-awaiting-late-reply";
    await prepareRun(fixture, runId, { result: {} });

    await runSingle(fixture, runId);
    await fixture.setScenario("operation-status-completed");
    const completed = await runSingle(fixture, runId);
    const question = await new DelegationInteractionStore(fixture.root).readQuestion("fixture", runId, 1);
    if (!question) throw new Error("Expected the waiting question.");
    await new DelegationInteractionStore(fixture.root).writeReply({
      repo_id: "fixture",
      run_id: runId,
      turn_index: 1,
      question_sha256: question.sha256,
      answers: [{ question_id: "q-1", answer: "yes" }]
    });

    const repeated = await runSingle(fixture, runId);
    expect(completed.status).toBe("completed");
    expect(repeated).toMatchObject({ status: "completed", stopReason: "terminal", observations: 0 });
  });

  test("does not steal a live lease while selecting a recoverable run", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running"],
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090014Z-entrypoint-live-lease";
    await prepareRun(fixture, runId);
    const owner = new DelegationConsumer({
      registry: fixture.registry,
      controlPlane: { executablePath: fixture.executablePath, callTimeoutMs: 5_000 }
    });
    await owner.claim({ repoId: "fixture", runId });

    await expect(runSingle(fixture, runId)).rejects.toMatchObject({ code: "RUNNER_LOCK_ACTIVE" });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(0);
    await owner.close();
  });

  test("recovers a stale lease through the same start-or-resume path", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running"],
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090015Z-entrypoint-stale-lease";
    await prepareRun(fixture, runId);
    const owner = new DelegationConsumer({
      registry: fixture.registry,
      controlPlane: { executablePath: fixture.executablePath, callTimeoutMs: 5_000 }
    });
    await owner.claim({ repoId: "fixture", runId });
    const lockPath = join(fixture.root, runPaths(runId).lock_path);
    const stale = AgentRunnerLockSchema.parse({
      ...JSON.parse(await readFile(lockPath, "utf8")),
      acquired_at: "2020-01-01T00:00:00.000Z",
      updated_at: "2020-01-01T00:00:00.000Z"
    });
    await writeFile(lockPath, `${JSON.stringify(stale)}\n`, "utf8");

    const recovered = await runSingle(fixture, runId);
    expect(recovered).toMatchObject({ status: "running", stopReason: "poll_not_recommended" });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    await owner.close();
  });

  test("re-reads status after lease acquisition instead of reopening a terminal run", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090017Z-entrypoint-stale-decision";
    await prepareRun(fixture, runId, { result: {} });
    await writeFile(join(fixture.root, runPaths(runId).result_json_path), "{ malformed RESULT\n", "utf8");

    let enteredAcquire!: () => void;
    let releaseAcquire!: () => void;
    const acquireEntered = new Promise<void>((resolve) => { enteredAcquire = resolve; });
    const acquireRelease = new Promise<void>((resolve) => { releaseAcquire = resolve; });
    let firstAcquire = true;
    const originalAcquire = RunnerLockStore.prototype.acquire;
    const acquireSpy = vi.spyOn(RunnerLockStore.prototype, "acquire").mockImplementation(async function (this: RunnerLockStore, input) {
      if (firstAcquire) {
        firstAcquire = false;
        enteredAcquire();
        await acquireRelease;
      }
      return originalAcquire.call(this, input);
    });

    try {
      const waiting = runSingle(fixture, runId);
      await acquireEntered;

      const owner = await runSingle(fixture, runId);
      const terminalStatus = await readStatus(fixture.root, runId);
      const terminalEvents = await readEvents(fixture.root, runId);
      const callsBeforeWaitingResumes = await readCalls(fixture.callLogPath);
      expect(owner.status).toBe("blocked_verification");

      releaseAcquire();
      const recovered = await waiting;

      expect(recovered).toMatchObject({
        status: "blocked_verification",
        stopReason: "terminal",
        observations: 0,
        upstreamStatus: "completed"
      });
      expect(await readStatus(fixture.root, runId)).toEqual(terminalStatus);
      expect(await readEvents(fixture.root, runId)).toEqual(terminalEvents);
      expect(await readCalls(fixture.callLogPath)).toEqual(callsBeforeWaitingResumes);
    } finally {
      releaseAcquire();
      acquireSpy.mockRestore();
    }
  });

  test("recovers after binding persistence interruption with one stable upstream operation", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running"],
      pollRecommended: false,
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090018Z-entrypoint-binding-interruption";
    await prepareRun(fixture, runId);
    const bindingSpy = vi.spyOn(ControlPlaneStateStore.prototype, "bindSubmission").mockImplementationOnce(async () => {
      throw new Error("simulated binding persistence interruption");
    });

    try {
      await expect(runSingle(fixture, runId)).rejects.toThrow("simulated binding persistence interruption");
    } finally {
      bindingSpy.mockRestore();
    }
    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toMatchObject({ operation_id: null });

    const recovered = await runSingle(fixture, runId);
    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");
    expect(recovered).toMatchObject({ status: "running", stopReason: "poll_not_recommended" });
    expect(submitCalls).toHaveLength(2);
    expect(submitCalls.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:fixture:${runId}`,
      `gpt-repo:fixture:${runId}`
    ]);
    expect(await readDurableIdempotencyState(fixture.idempotencyStatePath)).toMatchObject({
      operation_sequence: 1,
      operations: [expect.objectContaining({ operationId: "operation-1" })]
    });
    expect(await readOptional(join(fixture.root, runPaths(runId).control_plane_path))).toMatch(/operation-1/);
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "started")).toHaveLength(1);
  });

  test("restarts after completion observation before finalization without duplicating completion evidence", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090019Z-entrypoint-finalization-restart";
    await prepareRun(fixture, runId, { result: {} });
    const finalizeSpy = vi.spyOn(resultFinalizer, "finalizeDelegationResult").mockImplementationOnce(async () => {
      throw new Error("simulated finalization interruption");
    });

    await expect(runSingle(fixture, runId)).rejects.toThrow("simulated finalization interruption");
    finalizeSpy.mockRestore();
    const afterCrashEvents = await readEvents(fixture.root, runId);

    const recovered = await runSingle(fixture, runId);
    const finalEvents = await readEvents(fixture.root, runId);
    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");

    expect(recovered).toMatchObject({ status: "completed", stopReason: "completed_observed" });
    expect(submitCalls).toHaveLength(1);
    expect(afterCrashEvents.filter(({ event_type }) => event_type === "adapter_event")).toHaveLength(1);
    expect(finalEvents.filter(({ event_type }) => event_type === "adapter_event")).toHaveLength(1);
    expect(finalEvents.filter(({ event_type }) => event_type === "result_detected")).toHaveLength(1);
    expect(finalEvents.filter(({ event_type }) => event_type === "completed")).toHaveLength(1);
  });

  test("repairs one missing terminal event without polling or changing status revision", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090020Z-entrypoint-terminal-event-repair";
    await prepareRun(fixture, runId, { result: {} });
    await runSingle(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const events = await readEvents(fixture.root, runId);
    await writeFile(
      join(fixture.root, runPaths(runId).events_path),
      events.filter(({ event_type }) => event_type !== "completed").map((event) => JSON.stringify(event)).join("\n") + "\n",
      "utf8"
    );
    const beforeCalls = await readCalls(fixture.callLogPath);

    const daemon = new DelegationConsumer({ registry: fixture.registry });
    try {
      await expect(progressAdmittedRun(daemon, { repoId: "fixture", runId }, {
        signal: new AbortController().signal,
        onIdle: async () => {}
      })).resolves.toEqual({ kind: "terminal", status: "completed" });
      expect((await readEvents(fixture.root, runId)).some(({ event_type }) => event_type === "completed")).toBe(false);
    } finally {
      await daemon.close();
    }

    const repaired = await runSingle(fixture, runId);
    const afterRepairEvents = await readEvents(fixture.root, runId);
    const repeated = await runSingle(fixture, runId);

    expect(repaired).toMatchObject({ status: "completed", stopReason: "terminal", observations: 0 });
    expect(repeated).toMatchObject({ status: "completed", stopReason: "terminal", observations: 0 });
    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(afterRepairEvents.filter(({ event_type }) => event_type === "completed")).toHaveLength(1);
    expect(await readEvents(fixture.root, runId)).toEqual(afterRepairEvents);
    expect(await readCalls(fixture.callLogPath)).toEqual(beforeCalls);
  });

  test("maps repeated terminal CLI invocations to authoritative exit codes", async () => {
    const cases = [
      {
        name: "completed",
        scenario: "valid",
        options: { statusSequence: ["completed"], recommendedPollAfterSeconds: 0 },
        result: {} as V3ResultOptions,
        expected: 0
      },
      {
        name: "blocked-verification",
        scenario: "valid",
        options: { statusSequence: ["completed"], recommendedPollAfterSeconds: 0 },
        result: {} as V3ResultOptions,
        corruptResult: true,
        expected: 1
      },
      {
        name: "failed",
        scenario: "operation-status-failed",
        options: { recommendedPollAfterSeconds: 0 },
        expected: 1
      },
      {
        name: "canceled",
        scenario: "operation-status-canceled",
        options: { recommendedPollAfterSeconds: 0 },
        expected: 1
      }
    ];

    for (const [index, testCase] of cases.entries()) {
      const fixture = await createFixture(testCase.scenario, testCase.options);
      const runId = `2026-08-31T09002${index}Z-cli-terminal-${testCase.name}`;
      await prepareRun(fixture, runId, "result" in testCase ? { result: testCase.result } : {});
      if ("corruptResult" in testCase && testCase.corruptResult) {
        await writeFile(join(fixture.root, runPaths(runId).result_json_path), "{ malformed RESULT\n", "utf8");
      }

      const firstCode = await runCodexTaskCli(cliArgs(fixture, runId), { stdout: () => undefined, stderr: () => undefined });
      const secondCode = await runCodexTaskCli(cliArgs(fixture, runId), { stdout: () => undefined, stderr: () => undefined });
      expect(firstCode, `${testCase.name} first invocation`).toBe(testCase.expected);
      expect(secondCode, `${testCase.name} repeated invocation`).toBe(testCase.expected);
    }
  }, 15_000);

  test("runs the bounded flow through an actual child-process CLI with bounded output", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090001Z-cli-success";
    await prepareRun(fixture, runId, { result: {} });
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli/run-codex-task.ts",
        "--repo",
        "fixture",
        "--run",
        runId,
        "--control-plane",
        fixture.executablePath,
        "--config",
        fixture.configPath,
        "--call-timeout-ms",
        "5000"
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env },
        encoding: "utf8",
        maxBuffer: 64 * 1024,
        timeout: 15_000
      }
    );

    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(4_096);
    expect(Buffer.byteLength(stderr, "utf8")).toBeLessThan(4_096);
    const result = JSON.parse(stdout.trim()) as Record<string, unknown>;
    expect(result).toMatchObject({
      repoId: "fixture",
      runId,
      status: "completed",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({ status: "completed", revision: 3, result_found: true });
    expect(status.validation).toEqual({ status: "missing", profile: null, artifact_path: null });
    expect(status.commit).toEqual({ attempted: false, allowed: false, status: "skipped", commit_sha: null });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event",
      "result_detected",
      "completed"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_get_operation_status"))
      .toHaveLength(3);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("rejects an unknown repository before launching the control plane", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090002Z-cli-unknown-repo";
    await prepareRun(fixture, runId);

    await expect(runSingle(fixture, runId, "unknown-repo")).rejects.toMatchObject({
      code: "UNKNOWN_REPO"
    });
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
    expect(await readStatusIfPresent(fixture.root, runId)).toBeUndefined();
  });

  test("rejects an ineligible queued runner before creating lifecycle artifacts", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090003Z-cli-ineligible";
    await prepareRun(fixture, runId, { runner: "codex_sdk" });

    await expect(runSingle(fixture, runId)).rejects.toMatchObject({
      code: "RUNNER_POLICY_BLOCKED",
      diagnostics: { reason: "unsupported_runner" }
    });
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
    expect(await readStatusIfPresent(fixture.root, runId)).toBeUndefined();
    const lifecycle = await readLifecycleArtifacts(fixture.root, runId);
    expect(lifecycle.lock).toBeUndefined();
    expect(lifecycle.events).toBeUndefined();
  });

  test("leaves a claimed run unchanged when the upstream submit fails", async () => {
    const fixture = await createFixture("submit-failure");
    const runId = "2026-08-31T090004Z-cli-upstream-failure";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);

    await expect(runSingle(fixture, runId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: true
    });

    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "claimed",
      revision: 1,
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task"
    ]);
  });

  test("maps a running -> failed upstream sequence to a bounded local failure", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running", "failed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090006Z-cli-status-failure";
    await prepareRun(fixture, runId, { result: {} });
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCodexTaskCli(cliArgs(fixture, runId), {
      cwd: process.cwd(),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    });

    expect(code).toBe(1);
    expect(stderr).toEqual([]);
    expect(Buffer.byteLength(stdout.join("\n"), "utf8")).toBeLessThan(4_096);
    const result = JSON.parse(stdout.join("\n")) as Record<string, unknown>;
    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "failed",
      stopReason: "failed",
      observations: 2,
      upstreamStatus: "failed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "failed",
      revision: 3,
      result_found: false
    });
    expect(status.completed_at).not.toBeNull();
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "failed"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task",
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_get_operation_status"
    ]);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("blocks verification when a completed upstream run has no RESULT artifact", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090007Z-cli-missing-result";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const result = await runSingle(fixture, runId);

    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "blocked_verification",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "blocked_verification",
      revision: 3,
      result_found: false,
      completed_at: expect.any(String),
      changed_paths: []
    });
    expect(status.validation).toEqual({ status: "missing", profile: null, artifact_path: null });
    expect(status.commit).toEqual({ attempted: false, allowed: false, status: "skipped", commit_sha: null });
    const eventTypes = (await readEvents(fixture.root, runId)).map(({ event_type }) => event_type);
    expect(eventTypes).not.toContain("result_detected");
    expect(eventTypes).not.toContain("completed");
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
  });

  test("blocks verification for an invalid RESULT without claiming completion", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090008Z-cli-invalid-result";
    await prepareRun(fixture, runId, { result: {} });
    await writeFile(join(fixture.root, runPaths(runId).result_json_path), "{ malformed RESULT\n", "utf8");
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);

    const result = await runSingle(fixture, runId);

    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "blocked_verification",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "blocked_verification",
      revision: 3,
      result_found: true,
      completed_at: expect.any(String),
      changed_paths: []
    });
    expect(status.validation).toEqual({ status: "missing", profile: null, artifact_path: null });
    expect(status.commit).toEqual({ attempted: false, allowed: false, status: "skipped", commit_sha: null });
    const eventTypes = (await readEvents(fixture.root, runId)).map(({ event_type }) => event_type);
    expect(eventTypes).toContain("result_detected");
    expect(eventTypes).toContain("adapter_event");
    expect(eventTypes).not.toContain("completed");
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
  });

  test("maps a valid blocked RESULT to a failed terminal runner state", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090009Z-cli-agent-blocked";
    await prepareRun(fixture, runId, { result: { status: "blocked" } });
    const beforeTask = await readTaskArtifacts(fixture.root, runId);
    const beforeGit = await readGitSnapshot(fixture);
    const stdout: string[] = [];
    const stderr: string[] = [];

    const code = await runCodexTaskCli(cliArgs(fixture, runId), {
      cwd: process.cwd(),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    });

    expect(code).toBe(1);
    expect(stderr).toEqual([]);
    expect(Buffer.byteLength(stdout.join("\n"), "utf8")).toBeLessThan(4_096);
    expect(JSON.parse(stdout.join("\n"))).toEqual({
      repoId: "fixture",
      runId,
      status: "failed",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed",
      controlPlane: { activity: "settled" }
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "failed",
      revision: 3,
      result_found: true,
      completed_at: expect.any(String),
      changed_paths: []
    });
    expect(status.validation).toEqual({ status: "missing", profile: null, artifact_path: null });
    expect(status.commit).toEqual({ attempted: false, allowed: false, status: "skipped", commit_sha: null });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event",
      "result_detected",
      "failed"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    await assertNoFinalizationArtifacts(fixture.root, runId);
    expectGitSnapshotUnchanged(beforeGit, await readGitSnapshot(fixture));
  });

  test("the unified runner requires membership and uses its configured plane without an executable argument", async () => {
    const fixture = await createFixture("valid", { statusSequence: ["completed"], recommendedPollAfterSeconds: 0 });
    const runId = "2026-08-31T090005Z-unified-run";
    await prepareRun(fixture, runId, { result: {} });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const run = () => runCodexTaskCli(["--repo", "fixture", "--run", runId, "--config", fixture.configPath], {
      stdout: line => stdout.push(line),
      stderr: line => stderr.push(line)
    });
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", fixture.configPath + ".other");
    try {
      expect(await run()).toBe(1);
      expect(stderr.at(-1)).toContain("workspace_mismatch");
      vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", fixture.configPath);
      expect(await run()).toBe(1);
      expect(stderr.at(-1)).toContain("not enabled");
      const document = JSON.parse(await readFile(fixture.configPath, "utf8"));
      const otherRoot = join(fixture.root, "other");
      await mkdir(otherRoot);
      document.repos.push({ repo_id: "other", root: otherRoot, display_name: "Other", writes: { enabled: true } });
      document.delegation_runner = { enabled: true, repos: ["other"], control_plane: { executable: fixture.executablePath } };
      await writeFile(fixture.configPath, JSON.stringify(document));
      expect(await run()).toBe(1);
      expect(stderr.at(-1)).toContain("not enabled");
      expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
      document.repos.pop();
      document.delegation_runner.repos = ["fixture"];
      document.repos[0].writes = { enabled: false };
      await writeFile(fixture.configPath, JSON.stringify(document));
      expect(await run()).toBe(1);
      expect(stderr.at(-1)).toContain("artifact_writes_denied");
      expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
      document.repos[0].writes = { enabled: true };
      await writeFile(fixture.configPath, JSON.stringify(document));
      const code = await run();
      expect(code, stderr.at(-1)).toBe(0);
      expect(JSON.parse(stdout[0])).toMatchObject({ repoId: "fixture", runId, status: "completed" });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("rejects forbidden, unknown, and malformed CLI arguments without launching", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090005Z-cli-arguments";
    const cases = [
      { args: [], message: "Missing required option: --repo." },
      { args: ["--repo=fixture", "--repo", "fixture"], message: "Duplicate option: --repo" },
      { args: ["--repo=fixture\nother"], message: "Invalid value for --repo." },
      {
        args: [...cliArgs(fixture, runId), "--clear-admission-block"],
        message: "Unknown option: --clear-admission-block"
      },
      {
        args: [...cliArgs(fixture, runId), "--cwd", fixture.root],
        message: "Unknown option: --cwd"
      },
      {
        args: [...cliArgs(fixture, runId), "--root", fixture.root],
        message: "Unknown option: --root"
      },
      {
        args: [...cliArgs(fixture, runId), "--command", "echo"],
        message: "Unknown option: --command"
      },
      {
        args: [...cliArgs(fixture, runId), "--unknown"],
        message: "Unknown option: --unknown"
      },
      {
        args: cliArgs(fixture, "not-a-run-id"),
        message: "Invalid value for --run."
      }
    ];

    for (const testCase of cases) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCodexTaskCli(testCase.args, {
        cwd: process.cwd(),
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line)
      });

      expect(code).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain(testCase.message);
      expect(stderr.join("\n")).toContain("Usage: run-codex-task");
    }
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
  });

  test("keeps runner execution out of the public MCP tool surface", async () => {
    const fixture = await createFixture("valid");
    const server = createMcpServer({ registry: fixture.registry });
    const client = new Client({ name: "single-run-entrypoint-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport)
    ]);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map(({ name }) => name);
      expect(new Set(names)).toEqual(new Set(toolRegistry.map((tool) => tool.name)));
      expect(names).not.toContain("run_codex_task");
      expect(names).not.toContain("repo_run_codex_task");
      expect(names).not.toContain("repo_finalize_codex_task");
      expect(names).not.toContain("repo_run_agent");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

type Fixture = FakeControlPlane & {
  root: string;
  registry: RootRegistry;
  configPath: string;
  baseline: DelegationRunManifestV3["baseline"];
  projectPath: string;
};

type PrepareRunOptions = {
  runner?: "codex_app_server" | "codex_sdk";
  result?: V3ResultOptions;
};

type GitSnapshot = {
  status: Awaited<ReturnType<GitService["status"]>>;
  fingerprint: string;
  index: Buffer;
  project: Buffer;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(
  scenario = "valid",
  options: Omit<FakeControlPlaneOptions, "directory" | "name" | "scenario"> = {}
): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "single-run-entrypoint-"));
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const projectPath = join(root, "src", "app.ts");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n", "utf8");
  await writeFile(projectPath, "export const app = 1;\n", "utf8");
  await git(root, ["init", "--quiet"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Single-run Test"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "--quiet", "-m", "initial fixture"]);
  const gitService = new GitService(root);
  const baselineStatus = await gitService.status();
  const initialChangedPaths = uniquePaths(baselineStatus.files);
  const baseline: DelegationRunManifestV3["baseline"] = {
    head_sha: baselineStatus.head_sha,
    worktree_fingerprint: await gitService.worktreeFingerprint(),
    initial_changed_paths: initialChangedPaths,
    initial_path_states: await gitService.pathStates(initialChangedPaths)
  };
  const config = {
    repos: [{ repo_id: "fixture", display_name: "Single-run fixture", root }],
    limits: {}
  };
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const registry = await RootRegistry.fromConfig(config);
  const executable = await createFakeControlPlane({
    ...options,
    directory: tempRoot,
    name: `fake-control-plane-${scenario}`,
    scenario
  });
  return { root, registry, configPath, baseline, projectPath, ...executable };
}

async function prepareRun(
  fixture: Fixture,
  runId: string,
  options: PrepareRunOptions = {}
): Promise<void> {
  await writeQueuedV3Run(fixture.root, runId, {
    runner: options.runner ?? "codex_app_server",
    validation: null,
    baseline: fixture.baseline
  });
  if (options.result !== undefined) await writeV3Result(fixture.root, runId, options.result);
}

async function runSingle(
  fixture: Fixture,
  runId: string,
  repoId = "fixture"
) {
  return runSingleDelegation({
    configPath: fixture.configPath,
    repoId,
    runId,
    executablePath: fixture.executablePath,
    callTimeoutMs: 5_000
  });
}

function cliArgs(fixture: Fixture, runId: string): string[] {
  return [
    "--repo",
    "fixture",
    "--run",
    runId,
    "--control-plane",
    fixture.executablePath,
    "--config",
    fixture.configPath,
    "--call-timeout-ms",
    "5000"
  ];
}

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await readStatusIfPresent(root, runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return status;
}

async function readStatusIfPresent(root: string, runId: string): Promise<AgentRunnerStatus | undefined> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  return status === undefined ? undefined : AgentRunnerStatusSchema.parse(status);
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function readTaskArtifacts(root: string, runId: string): Promise<Record<string, Buffer | undefined>> {
  const paths = runPaths(runId);
  return {
    prompt: await readFile(join(root, paths.prompt_path)),
    manifest: await readFile(join(root, paths.manifest_path)),
    result: await readOptionalBuffer(join(root, paths.result_json_path))
  };
}

async function readLifecycleArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = runPaths(runId);
  return {
    lock: await readOptional(join(root, paths.lock_path)),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path))
  };
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
}

async function readDurableIdempotencyState(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

async function readLaunches(path: string): Promise<string[]> {
  const raw = await readOptional(path);
  return raw === undefined ? [] : raw.split(/\r?\n/).filter(Boolean);
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readOptionalBuffer(path: string): Promise<Buffer | undefined> {
  try {
    return await readFile(path);
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function readGitSnapshot(fixture: Fixture): Promise<GitSnapshot> {
  const git = new GitService(fixture.root);
  return {
    status: await git.status(),
    fingerprint: await git.worktreeFingerprint(),
    index: await readFile(join(fixture.root, ".git", "index")),
    project: await readFile(fixture.projectPath)
  };
}

function expectGitSnapshotUnchanged(before: GitSnapshot, after: GitSnapshot): void {
  expect(after.status).toEqual(before.status);
  expect(after.fingerprint).toBe(before.fingerprint);
  expect(after.index).toEqual(before.index);
  expect(after.project).toEqual(before.project);
}

async function assertNoFinalizationArtifacts(root: string, runId: string): Promise<void> {
  const paths = runPaths(runId);
  const names = await readdir(join(root, paths.run_dir));
  expect(names).not.toContain("review.json");
  expect(names).not.toContain("review-gate.json");
  expect(names).not.toContain("validation.json");
  expect(names).not.toContain("commit.json");
}

function uniquePaths(files: Array<{ path: string; original_path?: string }>): string[] {
  return [...new Set(files.flatMap((file) => [file.original_path, file.path]
    .filter((path): path is string => Boolean(path))))]
    .sort((left, right) => left.localeCompare(right));
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8"
  });
  return result.stdout;
}

function assertLifecycleHasNoControlPlaneIds(lifecycle: Record<string, string | undefined>): void {
  const text = Object.values(lifecycle).filter((value): value is string => value !== undefined).join("\n");
  expect(text).not.toMatch(/operation-|gpt-repo:fixture:|canonical-project|thread-|turn-|workflow-/);
}
