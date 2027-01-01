import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { normalizePendingInteractionProjection } from "../src/runner/question-artifact-projection.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { CancelIntentStore } from "../src/delegation/cancel-intent-store.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";

const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer question projection", () => {
  test("normalizes only valid turns and uniquely identified questions", () => {
    const input: Parameters<typeof normalizePendingInteractionProjection>[0] = {
      repo_id: "fixture",
      run_id: "2026-09-05T100000Z-projection-index-boundary",
      turn_index: 1,
      created_at: "2026-09-05T10:00:00.000Z",
      interaction: {
        identity: {
          operationId: "operation-1",
          threadId: "thread-1",
          turnId: "opaque-turn-1",
          interactionId: "interaction-input"
        },
        interactionId: "interaction-input",
        interactionType: "user_input",
        status: "pending",
        terminal: false,
        prompt: "Proceed?",
        availableDecisions: [],
        questions: [{
          id: "upstream-question-1",
          question: "Proceed?",
          isSecret: false,
          options: ["yes", "no"]
        }]
      }
    };
    expect(() => normalizePendingInteractionProjection({ ...input, turn_index: 33 })).toThrowError(expect.objectContaining({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: {
        category: "question_projection",
        reason: "invalid_local_turn_index"
      }
    }));
    expect(() => normalizePendingInteractionProjection({ ...input, created_at: "2026-09-05" }))
      .toThrowError(expect.objectContaining({ diagnostics: { category: "question_projection", reason: "invalid_timestamp" } }));
    input.interaction.questions.push(input.interaction.questions[0]!);
    expect(() => normalizePendingInteractionProjection(input)).toThrowError(expect.objectContaining({
      diagnostics: { category: "question_projection", reason: "invalid_question", question_index: 1 }
    }));
  });

  test("projects a supported user-input interaction into one immutable question", async () => {
    const fixture = await createFixture("projection-multi-question");
    const runId = "2026-09-05T100000Z-projection-one";
    const consumer = await submit(fixture, runId);

    const observed = await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    const interactionStore = new DelegationInteractionStore(fixture.root);
    const question = await interactionStore.readQuestion("fixture", runId, 1);
    const session = await interactionStore.readSession("fixture", runId);
    const state = await readControlPlaneState(fixture.root, runId);

    expect(observed.status.status).toBe("awaiting_input");
    expect(question?.question).toMatchObject({
      schema_version: 1,
      repo_id: "fixture",
      run_id: runId,
      turn_index: 1,
      questions: [
        { question_id: "q-1", prompt: "One?", options: ["yes", "no"] },
        { question_id: "q-2", prompt: "Two?", options: ["left", "right"] },
        { question_id: "q-3", prompt: "Three?", options: ["a", "b", "c"] }
      ]
    });
    expect(session).toMatchObject({ provider: "codex_app_server", thread_id: "thread-1", turn_index: 1 });
    expect(state?.projection).toMatchObject({
      operation_id: "operation-1",
      thread_id: "thread-1",
      turn_id: "turn-1",
      interaction_id: "interaction-input",
      interaction_type: "user_input",
      turn_index: 1
    });
    expect(JSON.stringify(question)).not.toContain("operation-1");
    expect(JSON.stringify(question)).not.toContain("thread-1");
    expect(JSON.stringify(question)).not.toContain("turn-1");
  });

  test("a status read does not reset recovery while the pending interaction call keeps failing", async () => {
    const fixture = await createFixture("projection-busy");
    const runId = "2026-09-05T100001Z-projection-busy";
    const input = { repoId: "fixture", runId };
    const consumer = await submit(fixture, runId);
    const attempts = new DelegationAttemptStore(fixture.root);
    const runs = new AgentRunsService(fixture.root, new PathSandbox(fixture.root));
    const readFailure = async () => (await runs.read({ repo_id: "fixture", run_id: runId })).run?.last_failure;
    const failure = {
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      diagnostics: { tool: "codex_list_pending_interactions", upstream_code: "CODEX_STATE_BUSY" }
    };
    await expect(consumer.pollSubmitted(input)).rejects.toMatchObject(failure);
    const first = await attempts.read("fixture", runId);
    expect(first).toMatchObject({ recovery_attempts: 1, recovery_deadline_at: expect.any(String) });
    expect(await readFailure()).toEqual({
      tool: "codex_list_pending_interactions", category: "upstream_error", upstream_code: "CODEX_STATE_BUSY",
      occurred_at: expect.stringMatching(/Z$/), retry_count: 0
    });
    await expect(consumer.pollSubmitted(input)).rejects.toMatchObject(failure);
    await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject(failure);
    expect(await attempts.read("fixture", runId)).toMatchObject({
      recovery_attempts: 3,
      recovery_deadline_at: first?.recovery_deadline_at
    });
    const latest = await readFailure();
    expect(latest?.retry_count).toBe(2);

    await fixture.setScenario("projection-valid");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("awaiting_input");
    expect((await attempts.read("fixture", runId))?.recovery_attempts).toBe(0);
    expect((await runs.read({ repo_id: "fixture" })).runs?.[0]?.last_failure).toEqual(latest);
    await fixture.setScenario("broken-health");
    await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({ diagnostics: { category: "health" } });
    expect(await readFailure()).toMatchObject({
      tool: "codex_health_summary", category: "health", upstream_code: null, retry_count: 0
    });
  }, 15_000);

  test("repeated projection preserves question bytes and lifecycle evidence", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-repeat";
    const consumer = await submit(fixture, runId);
    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const beforeQuestion = await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8");
    const beforeEvents = await readFile(join(fixture.root, paths.events_path), "utf8");
    const beforeStatus = await readFile(join(fixture.root, paths.status_path), "utf8");

    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    expect(await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8")).toBe(beforeQuestion);
    expect(await readFile(join(fixture.root, paths.events_path), "utf8")).toBe(beforeEvents);
    expect(await readFile(join(fixture.root, paths.status_path), "utf8")).toBe(beforeStatus);
  });

  test("clean restart reuses the exact projection and question", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-restart";
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const beforeQuestion = await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8");
    const beforeState = await readFile(join(fixture.root, paths.control_plane_path), "utf8");
    const beforeEvents = await readFile(join(fixture.root, paths.events_path), "utf8");
    await first.close();

    const restarted = await restartConsumer(fixture);
    const recovered = await restarted.reconcileSubmission({ repoId: "fixture", runId });

    expect(recovered.status.status).toBe("awaiting_input");
    expect(await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8")).toBe(beforeQuestion);
    expect(await readFile(join(fixture.root, paths.control_plane_path), "utf8")).toBe(beforeState);
    expect(await readFile(join(fixture.root, paths.events_path), "utf8")).toBe(beforeEvents);
  });

  test("does not infer consumption when the bound interaction disappears", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-disappeared";
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const before = {
      state: await readFile(join(fixture.root, paths.control_plane_path), "utf8"),
      question: await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8"),
      session: await readFile(join(fixture.root, paths.run_dir, "runner.session.json"), "utf8"),
      status: await readFile(join(fixture.root, paths.status_path), "utf8"),
      events: await readFile(join(fixture.root, paths.events_path), "utf8")
    };
    await first.close();
    await fixture.setScenario("projection-pending-empty");

    const restarted = await restartConsumer(fixture);
    await expect(restarted.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "question_projection", reason: "projection_binding_missing" }
    });
    expect({
      state: await readFile(join(fixture.root, paths.control_plane_path), "utf8"),
      question: await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8"),
      session: await readFile(join(fixture.root, paths.run_dir, "runner.session.json"), "utf8"),
      status: await readFile(join(fixture.root, paths.status_path), "utf8"),
      events: await readFile(join(fixture.root, paths.events_path), "utf8")
    }).toEqual(before);
  });

  test("does not replace the unresolved projection when a different interaction appears", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-changed";
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const beforeQuestion = await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8");
    await first.close();
    await fixture.setScenario("projection-different-interaction");

    const restarted = await restartConsumer(fixture);
    await expect(restarted.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "question_projection", reason: "projection_binding_missing" }
    });
    expect(await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8")).toBe(beforeQuestion);
    expect(await readOptional(join(fixture.root, paths.run_dir, "interactions", "turn-0002.question.json"))).toBeUndefined();
  });

  test("maps authoritative upstream resumption without consuming the local reply", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-resumed";
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const firstQuestion = await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8");
    await first.close();
    await fixture.setScenario("operation-status-running");

    const restarted = await restartConsumer(fixture);
    const recovered = await restarted.reconcileSubmission({ repoId: "fixture", runId });

    expect(recovered.status.status).toBe("running");
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "thread_resumed")).toHaveLength(1);
    expect(await new DelegationInteractionStore(fixture.root).readReply("fixture", runId, 1)).toBeUndefined();
    // Simulate a crash after durable running/thread_resumed evidence was written
    // but before the observation cache persisted the resumed upstream status.
    await new ControlPlaneStateStore(fixture.root).update({
      repo_id: "fixture",
      run_id: runId,
      last_external_status: "waiting_for_user_input"
    });
    expect((await readControlPlaneState(fixture.root, runId))?.last_external_status).toBe("waiting_for_user_input");

    await fixture.setScenario("projection-different-interaction");
    const next = await restarted.reconcileSubmission({ repoId: "fixture", runId });

    expect(next.status.status).toBe("awaiting_input");
    expect(JSON.parse(await readFile(join(fixture.root, paths.control_plane_path), "utf8"))).toMatchObject({
      projection: { interaction_id: "interaction-c", turn_index: 2 }
    });
    expect(await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8")).toBe(firstQuestion);
    expect(await readOptional(join(fixture.root, paths.run_dir, "interactions", "turn-0002.question.json"))).toBeDefined();
  });

  test.each([
    "queued",
    "starting_app_server",
    "starting_thread",
    "starting_review",
    "starting_turn",
    "accepted"
  ] as const)("fails closed when awaiting_input observes regressed operation status %s", async (status) => {
    const fixture = await createFixture("projection-valid");
    const runId = `2026-09-05T100001Z-projection-regression-${status.replaceAll("_", "-")}`;
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    await first.close();
    await fixture.setScenario(`operation-status-${status}`);

    const restarted = await restartConsumer(fixture);
    await expect(restarted.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: {
        category: "awaiting_input_recovery",
        reason: "operation_status_regression"
      }
    });

    expect(JSON.parse(await readFile(join(fixture.root, paths.status_path), "utf8"))).toMatchObject({
      status: "awaiting_input"
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "thread_resumed")).toHaveLength(0);
  });

  test.each([
    "auto_declined",
    "expired",
    "failed",
    "orphaned_after_app_server_exit"
  ] as const)("classifies resolved projected interaction status %s without consuming or advancing", async (resolvedStatus) => {
    const fixture = await createFixture("projection-valid");
    const runId = `2026-09-05T100001Z-projection-resolved-${resolvedStatus.replaceAll("_", "-")}`;
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    await first.close();
    await fixture.setScenario(`projection-resolved-${resolvedStatus}`);

    const restarted = await restartConsumer(fixture);
    await expect(restarted.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: {
        category: "question_projection",
        reason: `interaction_${resolvedStatus}`
      }
    });

    expect(await readOptional(join(fixture.root, paths.run_dir, "interactions", "turn-0002.question.json"))).toBeUndefined();
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      turn_index: 1,
      last_consumed_reply_turn_index: null
    });
  });

  test("preserves durable waiting artifacts when observation is temporarily unavailable", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-unavailable";
    const first = await submit(fixture, runId);
    await first.observeAndMapSubmitted({ repoId: "fixture", runId });
    const paths = runPaths(runId);
    const state = (await readControlPlaneState(fixture.root, runId))!;
    const before = {
      question: await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8"),
      session: await readFile(join(fixture.root, paths.run_dir, "runner.session.json"), "utf8"),
      status: await readFile(join(fixture.root, paths.status_path), "utf8"),
      events: await readFile(join(fixture.root, paths.events_path), "utf8")
    };
    await first.close();
    await fixture.setScenario("broken-health");

    const restarted = await restartConsumer(fixture);
    await expect(restarted.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED"
    });
    expect(await readControlPlaneState(fixture.root, runId)).toEqual({
      ...state,
      observation: { ...state.observation, communicationFailureAt: expect.any(String) },
      observation_revision: state.observation_revision! + 1,
      updated_at: expect.any(String)
    });
    expect({
      question: await readFile(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json"), "utf8"),
      session: await readFile(join(fixture.root, paths.run_dir, "runner.session.json"), "utf8"),
      status: await readFile(join(fixture.root, paths.status_path), "utf8"),
      events: await readFile(join(fixture.root, paths.events_path), "utf8")
    }).toEqual(before);
  });

  test("exposes the projected question without private control-plane metadata", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100001Z-projection-public";
    const consumer = await submit(fixture, runId);

    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root)).read({
      repo_id: "fixture",
      run_id: runId
    });

    expect(result.run?.interaction).toMatchObject({
      status: "awaiting_input",
      turn_index: 1,
      questions: [{ question_id: "q-1", prompt: "Proceed?", options: ["yes", "no"] }]
    });
    expect(result.run?.operation_id).toBe("operation-1");
    expect(JSON.stringify(result).replace('"operation_id":"operation-1"', "")).not.toContain("operation-1");
    expect(JSON.stringify(result)).not.toContain("thread-1");
    expect(JSON.stringify(result)).not.toContain("turn-1");
    expect(JSON.stringify(result)).not.toContain("upstream");
    await new CancelIntentStore(fixture.root).requestCancel({ repoId: "fixture", runId, reason: "cancel_requested" });
    const stopping = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root)).read({
      repo_id: "fixture", run_id: runId
    });
    expect(stopping.run?.cancel?.state).toBe("requested");
    expect(stopping.run?.interaction).toBeUndefined();
    expect(stopping.next_tool_payloads.repo_write_agent_reply).toBeUndefined();
  });

  test("projects a user question while leaving the concurrent permission request to the Plane operator", async () => {
    const fixture = await createFixture("projection-with-permission");
    const runId = "2026-09-05T100002Z-projection-permission";
    const consumer = await submit(fixture, runId);
    await expect(consumer.observeAndMapSubmitted({ repoId: "fixture", runId })).resolves.toMatchObject({
      status: { status: "awaiting_input" }
    });
    expect((await readControlPlaneState(fixture.root, runId))?.projection?.interaction_id).toBe("interaction-input");
  });

  test("selects one stable interaction and does not advance from a local reply", async () => {
    const fixture = await createFixture("projection-two-interactions");
    const runId = "2026-09-05T100002Z-projection-two";
    const consumer = await submit(fixture, runId);
    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    const interactionStore = new DelegationInteractionStore(fixture.root);
    const first = await interactionStore.readQuestion("fixture", runId, 1);
    if (!first) throw new Error("Expected first projected question.");
    await interactionStore.writeReply({
      repo_id: "fixture",
      run_id: runId,
      turn_index: 1,
      question_sha256: first.sha256,
      answers: [{ question_id: "q-1", answer: "a" }]
    });

    await expect(consumer.projectPendingInteractions({ repoId: "fixture", runId })).resolves.toMatchObject({
      status: { status: "awaiting_input" }
    });

    const second = await interactionStore.readQuestion("fixture", runId, 2);
    const state = await readControlPlaneState(fixture.root, runId);
    expect(first.question.questions[0]?.prompt).toBe("First?");
    expect(second).toBeUndefined();
    expect(state?.projection).toMatchObject({ interaction_id: "interaction-a", turn_id: "turn-1", turn_index: 1 });
    expect(await readOptional(join(fixture.root, runPaths(runId).run_dir, "interactions", "turn-0002.question.json"))).toBeUndefined();
  });

  test.each([
    ["projection-secret", "secret_question"],
    ["projection-too-many-questions", "question_limit_exceeded"],
    ["projection-too-many-options", "option_limit_exceeded"],
    ["projection-long-question", "invalid_question"],
    ["projection-missing-id", "missing_upstream_question_id"],
    ["projection-approval", "unsupported_type"]
  ] as const)("rejects %s before creating public artifacts", async (scenario, reason) => {
    const fixture = await createFixture(scenario);
    const runId = `2026-09-05T10000${3 + [
      "projection-secret",
      "projection-too-many-questions",
      "projection-too-many-options",
      "projection-long-question",
      "projection-missing-id",
      "projection-approval"
    ].indexOf(scenario)}Z-projection-rejected`;
    const consumer = await submit(fixture, runId);
    const beforeStatus = await readOptional(join(fixture.root, runPaths(runId).status_path));
    const beforeEvents = await readOptional(join(fixture.root, runPaths(runId).events_path));
    const beforeState = await readControlPlaneState(fixture.root, runId);
    expect(beforeState?.observation).toEqual({ queueState: { queueStatus: "queued", queuedReason: "waiting_for_worker" } });

    const method = scenario === "projection-approval" ? "projectPendingInteractions" : "observeAndMapSubmitted";
    await expect(consumer[method]({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "question_projection", reason }
    });

    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBe(beforeStatus);
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBe(beforeEvents);
    expect(await readControlPlaneState(fixture.root, runId)).toEqual({
      ...beforeState,
      observation: {},
      observation_revision: beforeState!.observation_revision! + 1,
      last_external_status: scenario === "projection-approval" ? "waiting_for_approval" : "waiting_for_user_input",
      updated_at: expect.any(String)
    });
    expect(await readOptional(join(fixture.root, runPaths(runId).run_dir, "interactions", "turn-0001.question.json"))).toBeUndefined();
  });

  test("does not replace an unresolved question when the pending order changes", async () => {
    const fixture = await createFixture("projection-two-interactions");
    const runId = "2026-09-05T100010Z-projection-unresolved";
    const consumer = await submit(fixture, runId);
    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    await expect(consumer.projectPendingInteractions({ repoId: "fixture", runId })).resolves.toMatchObject({
      status: { status: "awaiting_input" }
    });
    expect(await new DelegationInteractionStore(fixture.root).readQuestion("fixture", runId, 2)).toBeUndefined();
  });

  test("does not advance past a reply bound to a stale question hash", async () => {
    const fixture = await createFixture("projection-two-interactions");
    const runId = "2026-09-05T100014Z-projection-stale-reply";
    const consumer = await submit(fixture, runId);
    const interactions = new DelegationInteractionStore(fixture.root);
    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    await interactions.writeReply({
      repo_id: "fixture",
      run_id: runId,
      turn_index: 1,
      question_sha256: "0".repeat(64),
      answers: [{ question_id: "q-1", answer: "a" }]
    });

    await expect(consumer.projectPendingInteractions({ repoId: "fixture", runId })).resolves.toMatchObject({
      status: { status: "awaiting_input" }
    });
    expect(await interactions.readQuestion("fixture", runId, 2)).toBeUndefined();
    const detail = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root)).read({
      repo_id: "fixture",
      run_id: runId
    });
    expect(detail.run?.interaction).toBeUndefined();
  });

  test("fails closed instead of advancing from a historical round-limit session", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100015Z-projection-round-limit";
    const consumer = await submit(fixture, runId);
    const stateStore = new ControlPlaneStateStore(fixture.root);
    const interactions = new DelegationInteractionStore(fixture.root);
    const state = await stateStore.read("fixture", runId);
    if (!state || state.operation_id === null) throw new Error("Expected a bound operation.");
    const createdAt = "2026-09-05T10:00:15.000Z";
    const oldProjection = {
      operation_id: state.operation_id,
      thread_id: "thread-1",
      turn_id: "turn-1",
      interaction_id: "interaction-old",
      interaction_type: "user_input" as const,
      turn_index: 32,
      created_at: createdAt,
      questions: [{
        question_id: "q-1",
        upstream_question_id: "upstream-old",
        prompt: "Old?",
        options: ["old"]
      }]
    };
    await interactions.writeQuestion({
      repo_id: "fixture",
      run_id: runId,
      turn_index: 32,
      questions: [{ question_id: "q-1", prompt: "Old?", options: ["old"] }],
      created_at: createdAt
    });
    const oldQuestion = await interactions.readQuestion("fixture", runId, 32);
    if (!oldQuestion) throw new Error("Expected the exhausted question artifact.");
    await interactions.writeReply({
      repo_id: "fixture",
      run_id: runId,
      turn_index: 32,
      question_sha256: oldQuestion.sha256,
      answers: [{ question_id: "q-1", answer: "old" }],
      created_at: createdAt
    });
    await interactions.writeSession({
      repo_id: "fixture",
      run_id: runId,
      provider: "codex_app_server",
      thread_id: "thread-1",
      turn_index: 32,
      active_runtime_ms: 0,
      last_consumed_reply_turn_index: null,
      created_at: createdAt
    });
    await stateStore.update({ repo_id: "fixture", run_id: runId, projection: oldProjection });

    const beforeState = await readControlPlaneState(fixture.root, runId);
    const beforeEvents = await readFile(join(fixture.root, runPaths(runId).events_path), "utf8");
    const beforeStatus = await readFile(join(fixture.root, runPaths(runId).status_path), "utf8");

    await expect(consumer.projectPendingInteractions({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "question_projection", reason: "projection_binding_missing" }
    });
    expect(await readControlPlaneState(fixture.root, runId)).toEqual({
      ...beforeState,
      observation: {},
      observation_revision: beforeState!.observation_revision! + 1,
      last_external_status: "waiting_for_user_input",
      updated_at: expect.any(String)
    });
    expect(await readFile(join(fixture.root, runPaths(runId).events_path), "utf8")).toBe(beforeEvents);
    expect(await readFile(join(fixture.root, runPaths(runId).status_path), "utf8")).toBe(beforeStatus);
    expect(await readOptional(join(fixture.root, runPaths(runId).run_dir, "interactions", "turn-0033.question.json"))).toBeUndefined();
  });

  test("recovers from each projection write boundary without changing question content", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100011Z-projection-boundaries";
    let consumer = await submit(fixture, runId);
    const paths = runPaths(runId);
    const questionPath = join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json");
    const sessionPath = join(fixture.root, paths.run_dir, "runner.session.json");
    const statusPath = join(fixture.root, paths.status_path);
    const eventsPath = join(fixture.root, paths.events_path);
    const statePath = join(fixture.root, paths.control_plane_path);
    const runningStatus = await readFile(statusPath, "utf8");
    const runningEvents = await readFile(eventsPath, "utf8");

    await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    const projected = {
      state: await readFile(statePath, "utf8"),
      question: await readFile(questionPath, "utf8"),
      session: await readFile(sessionPath, "utf8"),
      status: await readFile(statusPath, "utf8"),
      events: await readFile(eventsPath, "utf8")
    };

    for (const boundary of ["binding", "question", "session", "event"] as const) {
      await writeFile(statePath, projected.state, "utf8");
      await writeFile(statusPath, boundary === "event" ? projected.status : runningStatus, "utf8");
      await writeFile(eventsPath, runningEvents, "utf8");
      await writeArtifact(questionPath, boundary === "binding" ? undefined : projected.question);
      await writeArtifact(sessionPath, boundary === "binding" || boundary === "question" ? undefined : projected.session);

      await consumer.close();
      consumer = await restartConsumer(fixture);
      await consumer.reconcileSubmission({ repoId: "fixture", runId });

      expect(await readFile(questionPath, "utf8")).toBe(projected.question);
      expect(JSON.parse(await readFile(statePath, "utf8"))).toMatchObject({
        projection: { turn_index: 1, interaction_id: "interaction-input" }
      });
      expect(JSON.parse(await readFile(statusPath, "utf8"))).toMatchObject({ status: "awaiting_input" });
      expect((await readFile(eventsPath, "utf8")).split(/\r?\n/).filter(Boolean)).toHaveLength(3);
    }
  });

  test.each([
    ["reconcile", false], ["reconcile", true], ["poll", false], ["poll", true]
  ] as const)("a crash after session publication cannot double charge or interrupt a parked run (%s, reset=%s)", async (entry, reset) => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100012Z-projection-clock";
    const input = { repoId: "fixture", runId };
    let clock = Date.now();
    const now = () => new Date(clock);
    await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server", max_runtime_ms: 60_000 });
    const consumer = await restartConsumer(fixture, now);
    await consumer.claim(input);
    const running = await consumer.submitClaimed(input);
    const attempts = new DelegationAttemptStore(fixture.root);
    clock += 40_000;
    const projected = await consumer.observeAndMapSubmitted(input);
    expect(projected.status.status).toBe("awaiting_input");
    await consumer.close();
    // Recreate the two durable write boundaries: session is published, but
    // the attempt reset and the lifecycle transition are separate writes.
    await new DelegationRunStore(fixture.root).writeStatus(running.status);
    if (!reset) await attempts.write({ ...(await attempts.read("fixture", runId))!, runtime_active_ms: 40_000 });
    clock += 3_600_000;
    const runs = new AgentRunsService(fixture.root, new PathSandbox(fixture.root), { now });
    const budget = async () => (await runs.read({ repo_id: "fixture", run_id: runId })).run?.runtime;
    expect(await budget()).toMatchObject({ active_runtime_ms: 40_000, remaining_runtime_ms: 20_000 });
    const restarted = await restartConsumer(fixture, now);
    if (entry === "poll") {
      await restarted.acquireLease(input);
      expect((await restarted.observeSubmitted(input)).status.status).toBe("running");
      expect((await restarted.pollSubmitted(input)).status.status).toBe("awaiting_input");
    } else {
      expect((await restarted.reconcileSubmission(input)).status.status).toBe("awaiting_input");
    }
    expect(await new CancelIntentStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect((await attempts.read("fixture", runId))?.runtime_active_ms).toBe(0);
    expect(await budget()).toMatchObject({ active_runtime_ms: 40_000, remaining_runtime_ms: 20_000 });
  });

  test("does not write projection artifacts after the run lease is lost", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100012Z-projection-lease-loss";
    const consumer = await submit(fixture, runId);
    const paths = runPaths(runId);
    const lockPath = join(fixture.root, paths.lock_path);
    const before = {
      state: await readOptional(join(fixture.root, paths.control_plane_path)),
      status: await readOptional(join(fixture.root, paths.status_path)),
      events: await readOptional(join(fixture.root, paths.events_path)),
      question: await readOptional(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json")),
      session: await readOptional(join(fixture.root, paths.run_dir, "runner.session.json"))
    };
    const foreignLock = JSON.parse(await readFile(lockPath, "utf8")) as Record<string, unknown>;
    foreignLock.owner_id = "foreign-consumer";
    foreignLock.lease_token = randomUUID();
    foreignLock.updated_at = new Date().toISOString();
    await writeFile(lockPath, `${JSON.stringify(foreignLock)}\n`, "utf8");

    await expect(consumer.projectPendingInteractions({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_LOST"
    });

    expect({
      state: await readOptional(join(fixture.root, paths.control_plane_path)),
      status: await readOptional(join(fixture.root, paths.status_path)),
      events: await readOptional(join(fixture.root, paths.events_path)),
      question: await readOptional(join(fixture.root, paths.run_dir, "interactions", "turn-0001.question.json")),
      session: await readOptional(join(fixture.root, paths.run_dir, "runner.session.json"))
    }).toEqual(before);
  });

  test("carries settled start runtime into the first projected session", async () => {
    const fixture = await createFixture("projection-valid");
    const runId = "2026-09-05T100013Z-projection-runtime";
    const consumer = await submit(fixture, runId);
    await new DelegationAttemptStore(fixture.root).write({
      repo_id: "fixture",
      run_id: runId,
      provider: "codex_app_server",
      operation: "start",
      turn_index: 0,
      state: "settled",
      started_at: new Date(Date.now() - 1_800_000).toISOString(),
      updated_at: new Date().toISOString()
    });

    await consumer.projectPendingInteractions({ repoId: "fixture", runId });

    const session = await new DelegationInteractionStore(fixture.root).readSession("fixture", runId);
    expect(session?.active_runtime_ms).toBeGreaterThanOrEqual(1_800_000);
    expect(session).not.toHaveProperty("max_runtime_ms");
  });
});

async function createFixture(scenario: string) {
  const tempRoot = await createTempDirectory("delegation-consumer-projection-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "fixture", display_name: "Projection fixture", root, writes: runnerWrites }] });
  const { executablePath, setScenario } = await createFakeControlPlane({ directory: tempRoot, scenario });
  return { root, registry, executablePath, setScenario };
}

async function submit(fixture: { root: string; registry: RootRegistry; executablePath: string }, runId: string): Promise<DelegationConsumer> {
  await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: { executablePath: fixture.executablePath, callTimeoutMs: 5_000 }
  });
  consumers.push(consumer);
  await consumer.claim({ repoId: "fixture", runId });
  await consumer.submitClaimed({ repoId: "fixture", runId });
  return consumer;
}

async function restartConsumer(fixture: { registry: RootRegistry; executablePath: string }, now?: () => Date): Promise<DelegationConsumer> {
  const consumer = new DelegationConsumer({
    now,
    registry: fixture.registry,
    controlPlane: { executablePath: fixture.executablePath, callTimeoutMs: 5_000 }
  });
  consumers.push(consumer);
  return consumer;
}

async function readEvents(root: string, runId: string): Promise<Array<{ event_type: string }>> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  return raw === undefined
    ? []
    : raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as { event_type: string });
}

async function readControlPlaneState(root: string, runId: string) {
  return new ControlPlaneStateStore(root).read("fixture", runId);
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function writeArtifact(path: string, content: string | undefined): Promise<void> {
  await rm(path, { force: true });
  if (content !== undefined) await writeFile(path, content, "utf8");
}
