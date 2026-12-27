import { describe, expect, test } from "vitest";
import { ControlPlaneOperationResponseSchema, controlPlaneObservation } from "../src/runner/control-plane-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const runId = "2026-12-20T120000Z-observation";
const at = "2026-12-20T12:01:03.123000+00:00";
const metadata = {
  ok: true, operationId: "private-op", clientRequestId: `gpt-repo:fixture:${runId}`, operationType: "start_chat",
  status: "unknown_after_app_server_exit", phase: "unknown_after_app_server_exit", projectId: "private-project",
  chatId: "private-chat", threadId: "private-thread", turnId: "private-turn", workflowId: null,
  nextRecommendedAction: "inspect_diagnostics", recommendedPollAfterSeconds: 0, pollRecommended: false
};
const facts = {
  executionObservation: {
    state: "unknown", recordedStatus: metadata.status, currentStatus: null, lastObservedAt: at,
    lastProgressAt: at, method: "item/commandExecution/outputDelta", stage: "executing_tool",
    process: { state: "exited", exitCode: null, signal: "SIGKILL", exitedAt: at },
    connection: "disconnected", reason: "app_server_exit", reasonAt: at, recoveryAction: "inspect_diagnostics"
  },
  reconciliationState: {
    trustedTerminal: false, terminalEvidenceSource: null, terminalEvidenceRecovered: false,
    terminalEventAt: null, statusCorrected: true
  },
  interruptState: { requestedAt: at, unconfirmedAt: at }
};

describe("Plane operation status observations", () => {
  test.each(["codex_app_server", "pi_rpc"] as const)("round-trips only the bounded %s fields through durable state", async (runner) => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, runId, {
      runner,
      baseline: { head_sha: "a".repeat(40), worktree_fingerprint: "clean", initial_changed_paths: [], initial_path_states: [] }
    });
    const operation = ControlPlaneOperationResponseSchema.parse({
      ...metadata, runner, ...facts,
      executionObservation: { ...facts.executionObservation, output: "private tool output" },
      interruptState: { ...facts.interruptState, raw_request: "private request" },
      reconciliationState: { ...facts.reconciliationState, threadId: "private-thread" }
    });
    expect(controlPlaneObservation(operation)).toEqual(facts);
    const store = new ControlPlaneStateStore(root);
    await store.create({ repo_id: "fixture", run_id: runId, provider: runner });
    await store.bindSubmission("fixture", runId, {
      operation_id: operation.operationId, project_id: metadata.projectId,
      last_external_status: operation.status, observation: controlPlaneObservation(operation)
    });
    expect((await new ControlPlaneStateStore(root).read("fixture", runId))?.observation).toEqual(facts);
  });

  test("accepts older Plane replies but rejects invalid timestamps and arbitrary diagnostic text", () => {
    expect(controlPlaneObservation(ControlPlaneOperationResponseSchema.parse(metadata))).toEqual({});
    for (const field of [{ lastObservedAt: "yesterday" }, { method: "cat /tmp/private" }, { reason: "sk-secret" }]) {
      expect(ControlPlaneOperationResponseSchema.safeParse({
        ...metadata, executionObservation: { ...facts.executionObservation, ...field }
      }).success).toBe(false);
    }
  });
});
