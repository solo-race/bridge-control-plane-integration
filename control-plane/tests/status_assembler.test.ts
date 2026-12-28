import { expect, it } from "vitest";
import { sha256 } from "../src/common.js";
import { normalize_public_status_payload } from "../src/status_assembler.js";

const surface = "operation_status";

it("keeps reference and policy metadata without echoing raw prompts, targets or titles", () => {
  const input = {
    operationId: "op", title: "sensitive", prompt: "  sensitive ",
    threadState: { title: "sensitive" },
    target: { type: "custom", instructions: "sensitive", rawDiff: "sensitive", description: "🦊".repeat(241) },
    request: {
      thread_id: "t", workflow_id: "w", project_id: "p", source_thread_id: "s",
      operation_type: "fork_thread", message: "sensitive", commit_title: "sensitive",
      _runtime_policy: { requestedSandbox: "read-only", effectiveSandbox: "read-only", runtimePolicyAdjusted: false, private: "sensitive" },
      input_items: [{ type: "image", data: "sensitive" }],
      resource_keys: Array.from({ length: 22 }, () => "x".repeat(180)),
      _output_schema_state: { schema_hash: "abc", schema: "sensitive" },
    },
  };
  const result = normalize_public_status_payload(input, { surface });
  const summary = { chars: 9, sha256: sha256("sensitive").slice(0, 16), truncated: false };
  expect(result).toMatchObject({
    statusContract: { version: "status-v2", surface }, titleSummary: summary, promptSummary: summary,
    target: { instructionsSummary: summary, rawDiffSummary: summary, descriptionSummary: { chars: 241, truncated: true } },
    threadState: { titleSummary: summary },
    requestSummary: {
      operationType: "fork_thread", threadRef: "t", sourceThreadRef: "s", projectRef: "p", workflowRef: "w",
      allowHistoricalContinuation: false, messageSummary: summary, commitTitleSummary: summary, inputItemState: { count: 1 },
      outputSchemaHash: "abc", runtimePolicy: { runtimePolicyAdjusted: false, effectiveSandbox: "read-only" },
    },
  });
  expect(result.requestSummary.resourceKeys).toEqual(Array(20).fill("x".repeat(120)));
  expect(JSON.stringify(result)).not.toContain("sensitive");
  expect(input.request.message).toBe("sensitive");
});

it("does not expose nested raw requests from runtime or worker results", () => {
  const raw = { message: "private", input_items: [{ url: "private" }] };
  const result = normalize_public_status_payload({
    events: [{ details: { requestPayload: raw, request_json: raw, requestJson: raw } }],
  }, { surface });
  expect(JSON.stringify(result)).not.toContain("private");
});

it("repairs pre-2020 timestamps, bounds historical debt, and deduplicates near-identical messages only in the same turn", () => {
  const first = { turnId: "t", role: "assistant", text: "hello", createdAt: "2026-06-01T12:00:00.013Z" };
  const result = normalize_public_status_payload({
    observedAt: "2020-01-01T00:00:00+01:00", updated_at: "not a timestamp",
    historicalDebt: { staleOperations: Array.from({ length: 8 }, (_, operationId) => ({ operationId, unwelcome: "info" })) },
    status: { messages: [first, { ...first, text: " hello ", createdAt: "2026-06-01T12:00:00.4Z" }, { ...first, turnId: "t2" }, { ...first, text: " " }] },
  }, { surface });
  expect(result).toMatchObject({
    observedAt: null, updated_at: "not a timestamp", timestampCorrected: true,
    historicalDebt: { staleOperations: [], staleOperationsCount: 8, detailsTruncated: true },
  });
  expect(result.historicalDebt.staleOperationsRefs).toEqual(Array.from({ length: 5 }, (_, operationId) => ({ operationId })));
  expect(result.status.messages).toEqual([first, { ...first, turnId: "t2" }]);
});

it("keeps plan artifacts separate from execution reports", () => {
  const response = normalize_public_status_payload({
    latestPlan: { quality: "good", hash: "plan" },
    planOperation: { finalReport: "wrong", nextRecommendedAction: "read_final_report", turnStatus: { final_report: "wrong" } },
    planTurn: { final_message: "wrong" }, finalReport: { text: "right" },
  }, { surface: "workflow_status" });
  expect(response).toMatchObject({
    planArtifactSummary: { available: true, planQuality: "good", planHash: "plan", status: null },
    planOperation: { finalMessage: null, nextRecommendedAction: "read_plan_artifact", turnStatus: { final_message: null } },
    planTurn: { final_message: null }, finalReport: { text: "right" },
  });
  expect(JSON.stringify(response)).not.toContain("wrong");
});
