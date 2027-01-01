import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerControlPlaneState,
  type AgentRunnerEvent,
  type AgentRunnerLock,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { AnswerDeliveryStore } from "../src/delegation/answer-delivery-store.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationFailureStore } from "../src/delegation/failure-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { AgentRunRuntimeReader } from "../src/services/agent-run-runtime-reader.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map(async (consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer answer consumption", () => {
  test("neither a failed post-answer read nor stale running resumes a parked run", async () => {
    const fixture = await createFixture("answer-poll-busy");
    const runId = "2026-09-05T150000Z-answer-stale-progress";
    const input = { repoId: "fixture", runId };
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({ retryable: true });
    expect((await readState(fixture.root, runId))?.observation?.communicationFailureAt).toBeDefined();
    const delivery = new AnswerDeliveryStore(fixture.root);
    expect((await delivery.read("fixture", runId))?.state).toBe("acknowledged");

    await setScenario(fixture, "answer-poll-stale");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("awaiting_input");
    expect((await delivery.read("fixture", runId))?.state).toBe("consumed");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("awaiting_input");
    expect((await readEvents(fixture.root, runId)).some((event) => event.event_type === "thread_resumed")).toBe(false);

    await setScenario(fixture, "answer-poll-fresh");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("running");
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
  }, 30_000);

  test("excludes time parked for a reply from resumed and terminal runtime", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150000Z-answer-runtime";
    const input = { repoId: "fixture", runId };
    let clock = Date.now() + 60_000;
    const now = () => new Date(clock);
    const consumer = await prepareWaiting(fixture, runId, now);
    const checkpoint = (await new DelegationInteractionStore(fixture.root).readSession("fixture", runId))!;
    expect(checkpoint.created_at).toBe(now().toISOString());
    expect((await readStatus(fixture.root, runId)).updated_at).toBe(now().toISOString());
    const runtime = new AgentRunRuntimeReader(fixture.root, { now });
    clock += 2 * 60 * 60_000;
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const resumed = await consumer.consumePendingReply(input);
    expect(resumed.status.status).toBe("running");
    expect(resumed.status.updated_at).toBe(now().toISOString());
    expect((await readEvents(fixture.root, runId)).slice(-2).map((event) => event.timestamp))
      .toEqual([now().toISOString(), now().toISOString()]);
    clock += 7_000;
    expect((await runtime.read(resumed.run, resumed.status, [])).active_runtime_ms)
      .toBe(checkpoint.active_runtime_ms + 7_000);
    await setScenario(fixture, "operation-status-failed");
    const terminal = await consumer.pollSubmitted(input);
    expect(terminal.status.status).toBe("failed");
    expect(terminal.status.completed_at).toBe(now().toISOString());
    clock += 24 * 60 * 60_000;
    expect((await runtime.read(terminal.run, terminal.status, [])).active_runtime_ms)
      .toBe(checkpoint.active_runtime_ms + 7_000);
  }, 30_000);

  test("maps local answers to upstream question ids and consumes only after an exact acknowledgement", async () => {
    const fixture = await createFixture("answer-multi");
    const runId = "2026-09-05T150000Z-answer-map";
    const consumer = await prepareWaiting(fixture, runId);
    const question = await writeReply(fixture, runId, [
      { question_id: "q-1", answer: "confirm-choice" },
      { question_id: "q-2", answer: "branch-choice" }
    ]);

    const consumed = await consumer.consumePendingReply({ repoId: "fixture", runId });
    if (consumed === undefined) throw new Error("Expected answer consumption to return the observed run.");
    const answerCalls = (await readCalls(fixture.callLogPath))
      .filter(({ name }) => name === "codex_answer_pending_interaction");
    const delivery = await new AnswerDeliveryStore(fixture.root).read("fixture", runId);
    const session = await new DelegationInteractionStore(fixture.root).readSession("fixture", runId);
    const state = await readState(fixture.root, runId);
    const metadata = JSON.stringify({
      delivery,
      session,
      state,
      status: await readStatus(fixture.root, runId),
      events: await readEvents(fixture.root, runId)
    });

    expect(question.question.questions.map(({ question_id }) => question_id)).toEqual(["q-1", "q-2"]);
    expect(consumed.status.status).toBe("running");
    expect(answerCalls).toHaveLength(1);
    expect(answerCalls[0]?.args).toEqual({
      interaction_id: "interaction-input",
      answers: {
        "upstream-q-1": "confirm-choice",
        "upstream-q-2": "branch-choice"
      }
    });
    expect(answerCalls[0]?.args).not.toHaveProperty("client_request_id");
    expect(delivery).toMatchObject({
      state: "consumed",
      turn_index: 1,
      question_sha256: question.sha256,
      operation_id: "operation-1",
      thread_id: "thread-1",
      turn_id: "turn-1",
      interaction_id: "interaction-input"
    });
    expect(session).toMatchObject({ turn_index: 1, last_consumed_reply_turn_index: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(
      expect.arrayContaining(["thread_resumed", "input_received"])
    );
    expect(metadata).not.toContain("confirm-choice");
    expect(metadata).not.toContain("branch-choice");
  });

  test("a pending reply uses bounded recovery when the control plane is busy", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150000Z-answer-busy";
    const input = { repoId: "fixture", runId };
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const attempts = new DelegationAttemptStore(fixture.root);
    await setScenario(fixture, "health-tool-error");
    await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED"
    });
    expect(await attempts.read("fixture", runId)).toMatchObject({
      recovery_attempts: 1,
      recovery_next_attempt_at: expect.any(String),
      recovery_deadline_at: expect.any(String)
    });

    await setScenario(fixture, "answer-valid");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("running");
    expect((await attempts.read("fixture", runId))?.recovery_attempts).toBe(0);
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
  }, 15_000);

  test("polls a queued answer across restarts without sending it again", async () => {
    const fixture = await createFixture("answer-worker-pending");
    const runId = "2026-09-05T150000Z-answer-queued";
    const consumer = await prepareWaiting(fixture, runId);
    const question = await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    expect(question.question.questions[0]).toMatchObject({ prompt: "Proceed?" });
    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      retryable: true, diagnostics: { category: "answer_command_pending" }
    });
    const store = new AnswerDeliveryStore(fixture.root);
    const intent = await store.read("fixture", runId);
    const commandId = "cmd-codex_answer_pending_interaction";
    expect(intent).toMatchObject({ state: "intent", worker_command_id: commandId });
    expect(JSON.stringify(intent)).not.toContain("yes");
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId))
      .toMatchObject({ last_consumed_reply_turn_index: null });
    await expect(store.recordCommand(intent!, "different-command")).rejects.toThrow();
    const before = await readCalls(fixture.callLogPath);
    expect(before.filter(({ name }) => name === "codex_get_worker_command_status")).toHaveLength(6);

    await setScenario(fixture, "answer-worker-delivered");
    await restartAndReconcile(fixture, runId);
    expect(await store.read("fixture", runId)).toMatchObject({ state: "consumed", worker_command_id: commandId });
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
    expect(calls.slice(before.length).filter(({ name }) => name === "codex_get_worker_command_status"))
      .toEqual([{ name: "codex_get_worker_command_status", args: { command_id: commandId } }]);
  });

  test("surfaces a failed command checkpoint without submitting the reply twice", async () => {
    const fixture = await createFixture("answer-worker-pending");
    const runId = "2026-09-05T150000Z-answer-no-receipt";
    const input = { repoId: "fixture", runId };
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const failure = new TypeError("receipt write failed");
    const checkpoint = vi.spyOn(AnswerDeliveryStore.prototype, "recordCommand").mockRejectedValueOnce(failure);
    try {
      await expect(consumer.consumePendingReply(input)).rejects.toBe(failure);
    } finally {
      checkpoint.mockRestore();
    }
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain", diagnostic: "answer_dispatch_failed"
    });
    await expect(consumer.consumePendingReply(input)).rejects.toMatchObject({ retryable: false });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
  });

  test.each([["truncated", "schema"], ["unknown-delivered", "answer_command_unknown"]])(
    "reconciles a %s worker result using the exact answered interaction", async (scenario, category) => {
      const fixture = await createFixture(`answer-worker-${scenario}`);
      const runId = "2026-09-05T150000Z-answer-truncated";
      const consumer = await prepareWaiting(fixture, runId);
      await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
      const consumed = await consumer.consumePendingReply({ repoId: "fixture", runId });
      expect(consumed.status.status).toBe("running");
      expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
      expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure)
        .toMatchObject({ tool: "codex_get_worker_command_status", category, upstream_code: null });
      const calls = await readCalls(fixture.callLogPath);
      expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
      expect(calls.slice(calls.findIndex(({ name }) => name === "codex_get_worker_command_status")))
        .toContainEqual({ name: "codex_list_pending_interactions", args: { operation_id: "operation-1", status: "answered" } });
    }
  );

  test.each(["wrong-receipt", "wrong-id", "wrong-type", "failed", "unknown", "timed_out", "foreign", "conflict", "redacted"])(
    "never consumes a worker answer on %s evidence",
    async (scenario) => {
      const fixture = await createFixture(`answer-worker-${scenario}`);
      const runId = "2026-09-05T150000Z-answer-invalid-worker";
      const consumer = await prepareWaiting(fixture, runId);
      await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
      await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
        retryable: false, diagnostics: { category: "answer_delivery_unresolved" }
      });
      expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "uncertain" });
      expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId))
        .toMatchObject({ last_consumed_reply_turn_index: null });
      const calls = await readCalls(fixture.callLogPath);
      expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
      expect(calls.filter(({ name }) => name === "codex_get_worker_command_status"))
        .toHaveLength(scenario === "wrong-receipt" ? 0 : 1);
      const failure = (await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure;
      expect(failure?.tool).toBe(scenario === "wrong-receipt" ? "codex_answer_pending_interaction" : "codex_get_worker_command_status");
      if (["failed", "unknown", "timed_out"].includes(scenario)) expect(failure?.category).toBe(`answer_command_${scenario}`);
    }
  );

  test("does not deliver a prior round's reply to an identical later projection", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150001Z-answer-round-mismatch";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const state = await readState(fixture.root, runId);
    if (!state?.projection) throw new Error("Missing projection.");
    await new ControlPlaneStateStore(fixture.root).update("fixture", runId, {
      projection: { ...state.projection, turn_index: 2, interaction_id: "different" }
    });

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "answer_delivery", reason: "session_binding_conflict" }
    });
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
  });

  test("rejects a stale reply before creating delivery intent or calling upstream", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150001Z-answer-stale";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }], "0".repeat(64));
    const before = await readLifecycleSnapshot(fixture, runId);

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_REPLY_STALE"
    });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect(await readLifecycleSnapshot(fixture, runId)).toEqual(before);
  });

  test("rejects an approval interaction without answering it", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150002Z-answer-unsupported";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await setScenario(fixture, "answer-unsupported");

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: false,
      diagnostics: { category: "answer_delivery_unresolved", reason: "unsupported_type" }
    });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain",
      diagnostic: "unsupported_type"
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_received")).toHaveLength(0);
  });

  test("rejects duplicate exact-interaction scans without delivering an answer", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150003Z-answer-duplicate";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await setScenario(fixture, "answer-duplicate");

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "answer_delivery", reason: "duplicate_interaction" }
    });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    const delivery = await new AnswerDeliveryStore(fixture.root).read("fixture", runId);
    expect(delivery).toBeDefined();
    expect(delivery?.state).not.toBe("consumed");
  });

  test("waits for a delivered answer receipt without consuming or resending it", async () => {
    const fixture = await createFixture("answer-receipt-pending");
    const runId = "2026-09-05T150004Z-answer-receipt";
    const input = { repoId: "fixture", runId };
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const delivery = new AnswerDeliveryStore(fixture.root);
    for (let i = 0; i < 2; i++) {
      await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({
        retryable: true, diagnostics: { category: "answer_receipt_pending" }
      });
      expect((await delivery.read("fixture", runId))?.state).toBe("intent");
    }
    await setScenario(fixture, "answer-valid");
    expect((await consumer.reconcileSubmission(input)).status.status).toBe("running");
    expect((await delivery.read("fixture", runId))?.state).toBe("consumed");
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
  }, 30_000);

  test("reconciles an acknowledgement lost after upstream applies it without a replacement answer", async () => {
    const fixture = await createFixture("answer-lost-ack-after-upstream");
    const runId = "2026-09-05T150004Z-answer-lost-ack";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);

    const consumed = await consumer.consumePendingReply({ repoId: "fixture", runId });
    if (consumed === undefined) throw new Error("Expected reconciled answer consumption to return the observed run.");
    const calls = await readCalls(fixture.callLogPath);
    const durable = JSON.parse(await readFile(fixture.idempotencyStatePath, "utf8")) as {
      answers?: Array<Record<string, unknown>>;
    };

    expect(consumed.status.status).toBe("running");
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
    expect(calls.filter(({ name, args }) => name === "codex_list_pending_interactions" && args.status === "answered").length).toBeGreaterThan(0);
    expect(durable.answers).toHaveLength(1);
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure)
      .toMatchObject({ tool: "codex_answer_pending_interaction", upstream_code: null });
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: 1
    });
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
  });

  test("does not consume a local reply when the exact upstream interaction was answered with different content", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150004Z-answer-external-conflict";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await setScenario(fixture, "answer-preanswered-conflict");

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: false,
      diagnostics: {
        category: "answer_delivery_unresolved",
        reason: "answered_response_conflict"
      }
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain",
      diagnostic: "answered_response_conflict"
    });
    expect(await new DelegationFailureStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: null
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_received")).toHaveLength(0);
  });

  test("keeps an externally answered but redacted interaction unresolved", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150004Z-answer-external-redacted";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await setScenario(fixture, "answer-preanswered-redacted");

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: false,
      diagnostics: {
        category: "answer_delivery_unresolved",
        reason: "answered_response_unverifiable"
      }
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain",
      diagnostic: "answered_response_unverifiable"
    });
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: null
    });
  });

  test("rejects a direct answer acknowledgement whose response differs from the local reply", async () => {
    const fixture = await createFixture("answer-direct-mismatch");
    const runId = "2026-09-05T150004Z-answer-direct-conflict";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: false,
      diagnostics: {
        category: "answer_delivery_unresolved",
        reason: "answered_response_conflict"
      }
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain",
      diagnostic: "answered_response_conflict"
    });
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure)
      .toMatchObject({ tool: "codex_answer_pending_interaction", category: "answer_delivery" });
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: null
    });
  });

  test("keeps an uncertain answer delivery unresolved and never retries an upstream call without idempotency", async () => {
    const fixture = await createFixture("answer-uncertain");
    const runId = "2026-09-05T150005Z-answer-uncertain";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: false,
      diagnostics: { category: "answer_delivery_unresolved" }
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "uncertain"
    });
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: null
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_received")).toHaveLength(0);
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
  });

  test("reconciles exact answered evidence before projection recovery after restart", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150005Z-answer-restart-exact-next";
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await createDeliveryIntent(fixture, runId);
    await setScenario(fixture, "answer-preanswered-exact-next");
    await makeStaleLock(fixture.root, runId);

    const restarted = createConsumer(fixture);
    const recovered = await restarted.reconcileSubmission({ repoId: "fixture", runId });
    const interactionStore = new DelegationInteractionStore(fixture.root);

    expect(recovered.status.status).toBe("awaiting_input");
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "consumed",
      turn_index: 1
    });
    expect(await interactionStore.readSession("fixture", runId)).toMatchObject({
      turn_index: 2,
      last_consumed_reply_turn_index: 1
    });
    expect(await interactionStore.readQuestion("fixture", runId, 2)).toMatchObject({
      question: {
        turn_index: 2,
        questions: [{ question_id: "q-1", prompt: "Continue?", options: ["yes", "no"] }]
      }
    });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
  });

  test("prioritizes a completed upstream operation over answer recovery after restart", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150005Z-answer-restart-terminal-completed";
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await createDeliveryIntent(fixture, runId);
    await setScenario(fixture, "operation-status-completed");
    await makeStaleLock(fixture.root, runId);

    const restarted = createConsumer(fixture);
    const recovered = await restarted.reconcileSubmission({ repoId: "fixture", runId });
    if ("submissionStopReason" in recovered) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${recovered.submissionStopReason}).`);
    }

    expect(recovered.status.status).toBe("completed");
    expect(recovered.recoveryStopReason).toBe("completed_observed");
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "intent"
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type, summary }) =>
      event_type === "completed" && summary === "control_plane_status=completed"
    )).toHaveLength(1);
  });

  test.each(["failed", "interrupted"] as const)("prioritizes upstream terminal operation %s over answer recovery after restart", async (terminalStatus) => {
    const fixture = await createFixture("answer-valid");
    const runId = `2026-09-05T150005Z-answer-restart-terminal-${terminalStatus}`;
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await createDeliveryIntent(fixture, runId);
    await setScenario(fixture, `operation-status-${terminalStatus}`);
    await makeStaleLock(fixture.root, runId);

    const restarted = createConsumer(fixture);
    const recovered = await restarted.reconcileSubmission({ repoId: "fixture", runId });
    if ("submissionStopReason" in recovered) {
      throw new Error(`Expected a bound submission result, but the run was closed pre-submit (${recovered.submissionStopReason}).`);
    }

    expect(recovered.status.status).toBe(terminalStatus);
    expect(recovered.recoveryStopReason).toBe(terminalStatus);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({
      state: "intent"
    });
  });

  test("restarts from intent written before the upstream call and completes the exact delivery", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150006Z-answer-restart-intent";
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    await createDeliveryIntent(fixture, runId);

    const restarted = await restartAndReconcile(fixture, runId);
    const consumed = await restarted.consumePendingReply({ repoId: "fixture", runId });
    if (consumed === undefined) throw new Error("Expected restarted answer consumption to return the observed run.");

    expect(consumed.status.status).toBe("running");
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
  });

  test("restarts after durable acknowledgement without sending the answer again", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150007Z-answer-restart-ack";
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const deliveryStore = await createDeliveryIntent(fixture, runId);
    await deliveryStore.acknowledge("fixture", runId);

    const restarted = await restartAndReconcile(fixture, runId);
    await restarted.consumePendingReply({ repoId: "fixture", runId });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: 1
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_received")).toHaveLength(1);
  });

  test("repairs local session and input evidence after a crash following the consumed marker", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150008Z-answer-restart-consumed";
    await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const deliveryStore = await createDeliveryIntent(fixture, runId);
    await deliveryStore.acknowledge("fixture", runId);
    await deliveryStore.consume("fixture", runId);
    await removeEvents(fixture, runId, (event) => event.event_type !== "input_received");

    const restarted = await restartAndReconcile(fixture, runId);
    await restarted.consumePendingReply({ repoId: "fixture", runId });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new DelegationInteractionStore(fixture.root).readSession("fixture", runId)).toMatchObject({
      last_consumed_reply_turn_index: 1
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type }) => event_type === "input_received")).toHaveLength(1);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
  });

  test("projects the next user-input interaction after the first answer", async () => {
    const fixture = await createFixture("answer-next");
    const runId = "2026-09-05T150009Z-answer-next";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);

    const consumed = await consumer.consumePendingReply({ repoId: "fixture", runId });
    if (consumed === undefined) throw new Error("Expected next-question answer consumption to return the observed run.");
    const interactionStore = new DelegationInteractionStore(fixture.root);
    const nextQuestion = await interactionStore.readQuestion("fixture", runId, 2);
    const state = await readState(fixture.root, runId);

    expect(consumed.status.status).toBe("awaiting_input");
    expect(nextQuestion?.question).toMatchObject({
      turn_index: 2,
      questions: [{ question_id: "q-1" }]
    });
    expect(state?.projection).toMatchObject({
      interaction_id: "interaction-next",
      turn_index: 2,
      questions: [{ upstream_question_id: expect.any(String) }]
    });
    expect(await interactionStore.readSession("fixture", runId)).toMatchObject({
      turn_index: 2,
      last_consumed_reply_turn_index: 1
    });
    expect((await readEvents(fixture.root, runId)).filter(({ event_type, summary }) =>
      event_type === "input_requested" && summary === "awaiting_input turn 2"
    )).toHaveLength(1);
  });

  test("finalizes immediate completion after answer acknowledgement", async () => {
    const fixture = await createFixture("answer-completed");
    const runId = "2026-09-05T150010Z-answer-completed";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);

    const consumed = await consumer.consumePendingReply({ repoId: "fixture", runId });
    if (consumed === undefined) throw new Error("Expected completed answer consumption to return the observed run.");
    const events = await readEvents(fixture.root, runId);

    expect(consumed.status.status).toBe("completed");
    expect(consumed.recoveryStopReason).toBe("completed_observed");
    expect(events.filter(({ event_type, summary }) =>
      event_type === "completed" && summary === "control_plane_status=completed"
    )).toHaveLength(1);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toMatchObject({ state: "consumed" });
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(1);
  });

  test("does not create answer intent or write after lease loss", async () => {
    const fixture = await createFixture("answer-valid");
    const runId = "2026-09-05T150011Z-answer-lease-loss";
    const consumer = await prepareWaiting(fixture, runId);
    await writeReply(fixture, runId, [{ question_id: "q-1", answer: "yes" }]);
    const before = await readLifecycleSnapshot(fixture, runId);
    await makeStaleLock(fixture.root, runId);

    await expect(consumer.consumePendingReply({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_LOST"
    });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_answer_pending_interaction")).toHaveLength(0);
    expect(await new AnswerDeliveryStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect(await readLifecycleSnapshot(fixture, runId)).toEqual(before);
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  executablePath: string;
  scenarioPath: string;
  callLogPath: string;
  launchLogPath: string;
  idempotencyStatePath: string;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(scenario: string): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-answer-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Answer fixture", root, writes: runnerWrites }]
  });
  const executable = await createFakeExecutable(tempRoot, scenario);
  return { root, registry, ...executable };
}

function createConsumer(fixture: Fixture, now?: () => Date): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    now,
    controlPlane: {
      executablePath: fixture.executablePath,
      callTimeoutMs: 5_000
    }
  });
  consumers.push(consumer);
  return consumer;
}

async function prepareWaiting(fixture: Fixture, runId: string, now?: () => Date): Promise<DelegationConsumer> {
  await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
  const consumer = createConsumer(fixture, now);
  await consumer.claim({ repoId: "fixture", runId });
  await consumer.submitClaimed({ repoId: "fixture", runId });
  const waiting = await consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
  expect(waiting.status.status).toBe("awaiting_input");
  return consumer;
}

async function writeReply(
  fixture: Fixture,
  runId: string,
  answers: Array<{ question_id: string; answer: string }>,
  questionSha256?: string
): Promise<{ question: { questions: Array<{ question_id: string }> }; sha256: string }> {
  const interactionStore = new DelegationInteractionStore(fixture.root);
  const question = await interactionStore.readQuestion("fixture", runId, 1);
  if (question === undefined) throw new Error("Expected projected question.");
  await interactionStore.writeReply({
    repo_id: "fixture",
    run_id: runId,
    turn_index: 1,
    question_sha256: questionSha256 ?? question.sha256,
    answers
  });
  return question;
}

async function createDeliveryIntent(fixture: Fixture, runId: string): Promise<AnswerDeliveryStore> {
  const question = await new DelegationInteractionStore(fixture.root).readQuestion("fixture", runId, 1);
  const state = await readState(fixture.root, runId);
  const projection = state?.projection;
  if (question === undefined || projection === undefined) throw new Error("Expected exact projection artifacts.");
  const store = new AnswerDeliveryStore(fixture.root);
  await store.createIntent({
    repo_id: "fixture",
    run_id: runId,
    turn_index: 1,
    question_sha256: question.sha256,
    operation_id: projection.operation_id,
    thread_id: projection.thread_id,
    turn_id: projection.turn_id,
    interaction_id: projection.interaction_id
  });
  return store;
}

async function restartAndReconcile(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  await makeStaleLock(fixture.root, runId);
  const consumer = createConsumer(fixture);
  const recovered = await consumer.reconcileSubmission({ repoId: "fixture", runId });
  expect(["running", "awaiting_input"]).toContain(recovered.status.status);
  return consumer;
}

async function createFakeExecutable(
  directory: string,
  initialScenario: string
): Promise<Pick<Fixture, "executablePath" | "scenarioPath" | "launchLogPath" | "callLogPath" | "idempotencyStatePath">> {
  const scenarioPath = join(directory, "fake-control-plane.scenario");
  const launchLogPath = join(directory, "fake-control-plane.launches");
  const callLogPath = join(directory, "fake-control-plane.calls.jsonl");
  const idempotencyStatePath = join(directory, "fake-control-plane.idempotency.json");
  await writeFile(scenarioPath, `${initialScenario}\n`, "utf8");
  if (process.platform === "win32") {
    const executablePath = join(directory, "fake-control-plane.cmd");
    const script = [
      "@echo off",
      `set "FAKE_CONTROL_PLANE_SCENARIO_FILE=${scenarioPath}"`,
      `set "FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}"`,
      `set "FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}"`,
      `set "FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${idempotencyStatePath}"`,
      `set "CODEX_MCP_EXECUTION_MODE=client"`,
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, scenarioPath, launchLogPath, callLogPath, idempotencyStatePath };
  }

  const executablePath = join(directory, "fake-control-plane");
  const script = [
    "#!/bin/sh",
    `FAKE_CONTROL_PLANE_SCENARIO_FILE=${shellQuote(scenarioPath)} FAKE_CONTROL_PLANE_LAUNCH_LOG=${shellQuote(launchLogPath)} FAKE_CONTROL_PLANE_CALL_LOG=${shellQuote(callLogPath)} FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${shellQuote(idempotencyStatePath)} CODEX_MCP_EXECUTION_MODE=client exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, scenarioPath, launchLogPath, callLogPath, idempotencyStatePath };
}

async function setScenario(fixture: Fixture, scenario: string): Promise<void> {
  await writeFile(fixture.scenarioPath, `${scenario}\n`, "utf8");
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  return raw === undefined
    ? []
    : raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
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

async function readLifecycleSnapshot(fixture: Fixture, runId: string): Promise<{
  state: string | undefined;
  status: string;
  events: string;
}> {
  const paths = runPaths(runId);
  return {
    state: await readOptional(join(fixture.root, paths.control_plane_path)),
    status: await readFile(join(fixture.root, paths.status_path), "utf8"),
    events: await readFile(join(fixture.root, paths.events_path), "utf8")
  };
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
    owner_id: "crashed-answer-consumer",
    lease_token: existing.lease_token,
    acquired_at: "2020-01-01T00:00:00.000Z",
    updated_at: "2020-01-01T00:00:00.000Z"
  });
  await writeFile(join(root, runPaths(runId).lock_path), `${JSON.stringify(stale)}\n`, "utf8");
  return stale;
}

async function removeEvents(fixture: Fixture, runId: string, keep: (event: AgentRunnerEvent) => boolean): Promise<void> {
  const events = (await readEvents(fixture.root, runId)).filter(keep);
  await writeFile(
    join(fixture.root, runPaths(runId).events_path),
    events.length === 0 ? "" : `${events.map((event) => JSON.stringify(event)).join("\n")}\n`,
    "utf8"
  );
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `\\'"'\\'`)}'`;
}
