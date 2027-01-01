import { describe, expect, test } from "vitest";
import { type Payload } from "../src/common.js";
import { permission_denied, send_failed } from "../src/errors.js";
import {
  extract_review_thread_id, extract_review_turn_id, fallback_terminal_should_replace_live,
  mark_recovered_terminal_evidence, merge_turn_messages, normalize_turn_status,
  operation_client_request_id,
  operation_next_action, operation_poll_after, operation_reconciliation_state, operation_request_from_row,
  operation_request_payload, operation_review_start_attempted, operation_row_to_tool, operation_tool_args,
  plans_to_tool, pre_turn_rejection, review_target_from_args, review_target_label,
  review_turn_initial_status, stable_mtime_ns, terminal_evidence_from_status,
  turn_status_has_trusted_terminal_evidence,
} from "../src/operation_payloads.js";

describe("operation and turn reconciliation", () => {
  const observed = { source: "storage", observed_at: "t", method: "turn/completed" };
  const complete = { status: "completed", terminalEvidence: terminal_evidence_from_status("completed", observed) };
  const failure = { ...complete, status: "failed" };

  test("final text and unobserved terminal labels cannot settle an operation", () => {
    expect(normalize_turn_status(" Running ")).toBe("running");
    expect(normalize_turn_status(null)).toBe("unknown");
    expect(turn_status_has_trusted_terminal_evidence({ status: "running", finalMessage: "final output" })).toBe(false);
    expect(terminal_evidence_from_status("completed", { ...observed, observed_at: null }))
      .toEqual({ trusted: false, source: null, method: null, observedAt: null });
    expect(turn_status_has_trusted_terminal_evidence({ status: "completed", completed_at: "t" })).toBe(false);
    const legacy = { status: "failed", completed_at: "t", completionObserved: true };
    expect(turn_status_has_trusted_terminal_evidence(legacy)).toBe(true);
    expect(turn_status_has_trusted_terminal_evidence({ ...legacy, terminalEvidence: { trusted: false } })).toBe(false);
  });

  test("only a recorded pre-turn refusal can settle a failed dispatch without a turn", () => {
    const failed = {
      status: "failed", phase: "failed", completed_at: "2026-12-21T12:00:00Z", last_error: "CODEX_PERMISSION_DENIED",
    };
    const receipt = pre_turn_rejection(permission_denied("private", { field: "sandbox", allowed: ["private"] }));
    const row = { ...failed, ...receipt };
    expect(operation_reconciliation_state(row, null)).toEqual({
      trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEventAt: failed.completed_at,
      terminalEvidenceRecovered: false, statusCorrected: false, preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox" },
    });
    for (const invalid of [
      failed, { ...row, completed_at: null }, { ...row, turn_id: "existing-turn" }, { ...row, phase: "recovery_pending" },
      { ...row, status: "completed" }, { ...row, execution_json: JSON.stringify({ preTurnRejection: { code: "CODEX_TIMEOUT" } }) },
      { ...failed, ...pre_turn_rejection(send_failed("permission denied", { method: "thread/start" })) },
      { ...failed, ...pre_turn_rejection(send_failed("permission denied", { rpcRejected: true, method: "turn/start" })) },
    ]) {
      expect(operation_reconciliation_state(invalid, null)).toMatchObject({ trustedTerminal: false, terminalEventAt: null });
    }
    expect(operation_reconciliation_state(row, { status: "running" }).trustedTerminal).toBe(false);
  });

  test("trusts failure corrections, never reverses them, and protects pending actions", () => {
    expect(fallback_terminal_should_replace_live(complete, failure)).toBe(true);
    expect(fallback_terminal_should_replace_live(failure, complete)).toBe(false);
    expect(fallback_terminal_should_replace_live(complete, { status: "failed" })).toBe(false);
    for (const status of ["waiting_for_approval", "waiting_for_user_input", "running", "accepted", null, ""]) {
      expect(fallback_terminal_should_replace_live({ source: "live", status }, complete)).toBe(false);
    }
    expect(fallback_terminal_should_replace_live({ source: "storage", pendingInteractions: [{}] }, complete)).toBe(false);
    expect(fallback_terminal_should_replace_live({ source: "live", status: "unknown", pendingInteractions: [] }, complete)).toBe(true);
    expect(fallback_terminal_should_replace_live({ source: "storage", status: "running" }, complete)).toBe(true);
    expect(fallback_terminal_should_replace_live({ source: "live", status: "unknown_after_app_server_exit" }, complete)).toBe(true);
  });

  test("marks recovered evidence and merges messages without changing live status", () => {
    const status = structuredClone(complete);
    mark_recovered_terminal_evidence(status);
    expect(status).toMatchObject({ completionObserved: true, completion_observed: true });
    expect(operation_reconciliation_state({ _status_corrected: true }, status)).toEqual({
      trustedTerminal: true, terminalEvidenceSource: "storage", terminalEvidenceRecovered: true,
      terminalEventAt: "t", statusCorrected: true,
    });
    const fallback = { latestMessages: [], last_messages: ["text"], status: "failed", hasMore: false };
    expect(merge_turn_messages({ status: "running", hasMore: true }, fallback, { source: "mixed" })).toEqual({
      latestMessages: ["text"], last_messages: ["text"], source: "mixed", status: "running", hasMore: false,
    });
  });
});

describe("durable request projections", () => {
  test("auto IDs match the existing UTF-8 contract and ignore private state", () => {
    const request = operation_request_payload({
      project_id: "x🌳", runner: "pi_rpc", ephemeral: false, timeout_seconds: 0, force: false,
      fork_config: { m: "foo", 3: "b", 12: "a" }, cwd: null, title: "", _private: "secret", unrelated: true,
    }, { operation_type: "start_chat", message: "Привет" });
    expect(request).toEqual({
      operation_type: "start_chat", message: "Привет", ephemeral: false, force: false,
      fork_config: { m: "foo", 3: "b", 12: "a" }, project_id: "x🌳", runner: "pi_rpc", timeout_seconds: 0,
    });
    expect(operation_client_request_id(request)).toBe("auto:ad682944e6cd12bf5425b12509507bc1");
    expect(operation_client_request_id({ ...request, _attempt: 42 })).toBe(operation_client_request_id(request));
    expect(operation_client_request_id({ ...request, force: true })).not.toBe(operation_client_request_id(request));
    expect(operation_tool_args({ client_request_id: "id", operation_type: "type", _private: 1 }))
      .toEqual({ _private: 1 });
    expect(operation_tool_args({ first_message_timeout_seconds: 7 })).toEqual({ first_message_timeout_seconds: 7 });
    for (const request_json of ["[1]", "[]", "null", "{", "{bad", "42"]) expect(operation_request_from_row({ request_json })).toEqual({});
  });

  test("projects only public request values and safe state while retaining aliases and nulls", () => {
    const request = {
      project_id: "p", output_schema_hash: "hash", _input_items: [{ url: "private" }],
      _input_item_state: { itemCount: 1 }, _dedup_metadata: { similarity: 0.03125, originalOperationType: "start_chat" },
      _runtime_policy: { effectiveSandbox: "workspace-write" }, _output_schema: { secret: true },
    };
    const result = operation_row_to_tool({ operation_id: "op", attempt_count: 0, request_json: JSON.stringify(request) });
    expect(result).toMatchObject({
      ok: true, operation_id: "op", operationId: "op", attemptCount: 0, attempt_count: 0, threadId: null, thread_id: null,
      request: { project_id: "p", output_schema_hash: "hash" }, inputItemState: { itemCount: 1 },
      outputSchemaState: { schemaHash: "hash", parseStatus: "pending" }, effectiveSandbox: "workspace-write",
      deduplicated: true, similarity: 0.0312, originalOperationType: "start_chat",
    });
    expect(JSON.stringify(result)).not.toMatch(/private|secret|_input_items|_output_schema/);
  });

  test("reports ambiguous forks, steering IDs, and review source/target separately", () => {
    const fork = operation_row_to_tool({
      operation_type: "fork_thread", status: "unknown_after_app_server_exit",
      request_json: JSON.stringify({ source_thread_id: "src", _fork_start_attempted: true, message: "  " }),
    });
    expect(fork.forkState).toMatchObject({
      accepted: false, sourceThreadId: "src", ambiguous: true, startAttempted: true, hasInitialMessage: false,
    });
    const steer = operation_row_to_tool({
      operation_type: "steer_turn", thread_id: "thread", result_json: "{}",
      request_json: JSON.stringify({ expected_turn_id: "turn", _client_user_message_id: "msg" }),
    });
    expect(steer.steerState).toEqual({
      accepted: true, targetThreadId: "thread", targetTurnId: "turn", clientUserMessageId: "msg",
      dispatchingAt: null, sentAt: null, acknowledgedAt: null, rejectedAt: null,
    });
    const row = {
      operation_type: "review_start", thread_id: "review", turn_id: "turn",
      request_json: JSON.stringify({ _review_source_thread_id: "src", _review_start_attempted: true, _review_target: { type: "custom" } }),
      result_json: JSON.stringify({ reviewState: { delivery: "detached", reviewThreadId: "stale" } }),
    };
    expect(operation_review_start_attempted(row)).toBe(true);
    expect(operation_row_to_tool(row).reviewState).toEqual({
      accepted: true, sourceThreadId: "src", reviewThreadId: "review", reviewTurnId: "turn", startAttempted: true,
      target: { type: "custom" }, delivery: "detached",
    });
  });

  test("recommends the right polling surface for active and terminal requests", () => {
    const examples: Array<[Payload, string, number]> = [
      [{ status: "queued" }, "wait_for_background_worker", 2],
      [{ status: "starting_review" }, "poll_operation_status", 2],
      [{ status: "running", runner: "pi_rpc" }, "poll_operation_status", 15],
      [{ status: "running" }, "poll_turn_status", 15],
      [{ status: "waiting_for_user_input" }, "answer_pending_interaction", 10],
      [{ status: "completed", finalReport: {} }, "none", 0],
      [{ status: "completed", sessionResult: { source: "plan" } }, "read_plan_artifact", 0],
      [{ status: "completed", sessionResult: { produced: false } }, "inspect_session_result", 0],
      [{ status: "completed", operationType: "fork_thread" }, "read_forked_thread", 0],
      [{ status: "orphaned", threadId: "t" }, "poll_history", 0],
      [{ status: "interrupted" }, "inspect_diagnostics", 0],
    ];
    for (const [payload, action, poll] of examples) {
      expect(operation_next_action(payload)).toBe(action);
      expect(operation_poll_after(payload)).toBe(poll);
    }
  });
});

test("review compatibility handles both nested and legacy IDs, target labels and receipt statuses", () => {
  expect(extract_review_thread_id({ review_thread_id: "new", threadId: "source" })).toBe("new");
  for (const result of [
    { reviewTurnId: "id" }, { review_turn_id: "id" }, { reviewTurn: { turnId: "id" } },
    { review_turn: { id: "id" } }, { review: { turn: { id: "id" } } }, { review: { turnId: "id" } },
  ]) expect(extract_review_turn_id({ ...result, turnId: "old" })).toBe("id");
  expect(review_turn_initial_status({ status: " DONE " })).toBe("completed");
  expect(review_turn_initial_status({ status: "error" })).toBe("failed");
  expect(review_turn_initial_status(null)).toBe("running");
  expect(review_target_label(review_target_from_args({ target_type: "commit", commit_sha: "a1b2", commit_title: " test " })))
    .toBe("Code review for commit a1b2: test");
  expect(review_target_from_args({ target_type: "base_branch", base_branch: "main" })).toEqual({ type: "baseBranch", branch: "main" });
  expect(() => review_target_from_args({ target_type: "custom", instructions: " " })).toThrow("instructions");
  expect(() => review_target_from_args({ target_type: "invalid" })).toThrow("Unsupported review");
  expect(review_turn_initial_status({ status: { type: "interrupted" } })).toBe("interrupted");
});

test("plans are classified before display truncation and cache mtimes retain submillisecond precision", () => {
  const text = "🌳 build <proposed_plan>steps</proposed_plan>";
  expect(plans_to_tool([{ item_id: "id", turn_id: "t", text, created_at: 1704067200, is_latest: 1 }], 1).latestPlan).toMatchObject({
    itemId: "id", markdown: "🌳...", text: "🌳...", originalChars: Array.from(text).length, planQuality: "valid_plan",
    truncated: true, timestampCorrected: true, createdAt: "2024-01-01T00:00:00+00:00",
  });
  expect(stable_mtime_ns(null)).toBe(0n);
  expect(stable_mtime_ns("2026-03-14T13:31:48.123456Z")).toBe(1773495108123456000n);
  expect(stable_mtime_ns("2026-03-14T15:31:48.123456+02:00")).toBe(1773495108123456000n);
});
