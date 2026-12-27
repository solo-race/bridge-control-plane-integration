import { describe, expect, test } from "vitest";
import {
  advanceRecoveryEpisode,
  describeGuidance,
  isRecoveryDeferred,
  isRecoveryExpired,
  isRejectedGuidanceAction,
  isTransientRecoveryCode,
  nextAttemptDelayMs,
  observationEndsRecoveryEpisode,
  OBSERVATION_GUIDANCE_ACTION_SET,
  RECOVERY_BACKOFF_BASE_MS,
  RECOVERY_BACKOFF_CAP_MS,
  RECOVERY_WINDOW_MS,
  transientRecoveryCode,
  type RecoveryFailureEvidence
} from "../src/delegation/recovery-policy.js";

const T0 = Date.parse("2026-09-16T10:00:00.000Z");

describe("bounded recovery policy", () => {
  test("doubles the retry delay from two seconds up to a one minute cap", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 40].map(nextAttemptDelayMs))
      .toEqual([2_000, 4_000, 8_000, 16_000, 32_000, 60_000, 60_000, 60_000]);
    expect(RECOVERY_BACKOFF_BASE_MS).toBe(2_000);
    expect(RECOVERY_BACKOFF_CAP_MS).toBe(60_000);
    // Zero recorded failures is the first step, and a count that is not a
    // number backs off maximally instead of scheduling an eager retry.
    expect(nextAttemptDelayMs(0)).toBe(2_000);
    expect(nextAttemptDelayMs(Number.NaN)).toBe(60_000);
    expect(nextAttemptDelayMs(Number.POSITIVE_INFINITY)).toBe(60_000);
  });

  test("sets the deadline at the first failure and keeps it absolute", () => {
    const first = advanceRecoveryEpisode(
      { recovery_attempts: 0 },
      { now: new Date(T0), code: "RUNNER_CONTROL_PLANE_CALL_FAILED" }
    );

    expect(RECOVERY_WINDOW_MS).toBe(15 * 60_000);
    expect(first).toEqual({
      recovery_attempts: 1,
      recovery_deadline_at: new Date(T0 + RECOVERY_WINDOW_MS).toISOString(),
      recovery_next_attempt_at: new Date(T0 + 2_000).toISOString(),
      recovery_last_code: "RUNNER_CONTROL_PLANE_CALL_FAILED"
    });

    // Ten minutes into the window, a further failure records a longer backoff
    // and the very same deadline: only the first failure can set the window, so
    // no sequence of failures can extend it.
    const second = advanceRecoveryEpisode(first, {
      now: new Date(T0 + 600_000),
      code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED"
    });
    expect(second.recovery_attempts).toBe(2);
    expect(second.recovery_deadline_at).toBe(first.recovery_deadline_at);
    expect(second.recovery_next_attempt_at).toBe(new Date(T0 + 600_000 + 4_000).toISOString());
    expect(second.recovery_last_code).toBe("RUNNER_CONTROL_PLANE_PROCESS_EXITED");
  });

  test("detects an expired window and a deferred next attempt", () => {
    const episode = advanceRecoveryEpisode(
      { recovery_attempts: 1 },
      { now: new Date(T0), code: "RUNNER_CONTROL_PLANE_CALL_FAILED" }
    );

    expect(isRecoveryExpired(episode, T0 + RECOVERY_WINDOW_MS - 1)).toBe(false);
    expect(isRecoveryExpired(episode, T0 + RECOVERY_WINDOW_MS)).toBe(true);
    expect(isRecoveryExpired(episode, new Date(T0 + RECOVERY_WINDOW_MS + 1))).toBe(true);
    // An episode without a deadline, or with an unreadable one, never expires.
    expect(isRecoveryExpired({ recovery_attempts: 0 }, T0 + RECOVERY_WINDOW_MS * 10)).toBe(false);
    expect(isRecoveryExpired(
      { recovery_attempts: 1, recovery_deadline_at: "not-a-timestamp" },
      T0 + RECOVERY_WINDOW_MS * 10
    )).toBe(false);

    expect(isRecoveryDeferred(episode, T0)).toBe(true);
    expect(isRecoveryDeferred(episode, T0 + 1_999)).toBe(true);
    expect(isRecoveryDeferred(episode, Date.parse(episode.recovery_next_attempt_at))).toBe(false);
    expect(isRecoveryDeferred({ recovery_attempts: 0 }, T0)).toBe(false);
  });

  test("classifies exactly the retryable transport shapes as transient", () => {
    const table: Array<{ evidence: RecoveryFailureEvidence; expected: string | undefined }> = [
      {
        evidence: { code: "RUNNER_CONTROL_PLANE_CALL_FAILED", retryable: true, diagnostics: { category: "mcp_call" } },
        expected: "RUNNER_CONTROL_PLANE_CALL_FAILED"
      },
      {
        evidence: { code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED", retryable: true, diagnostics: { category: "startup" } },
        expected: "RUNNER_CONTROL_PLANE_STARTUP_FAILED"
      },
      {
        evidence: { code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED", retryable: true, diagnostics: { category: "process_exit" } },
        expected: "RUNNER_CONTROL_PLANE_PROCESS_EXITED"
      },
      {
        evidence: {
          code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
          retryable: true,
          diagnostics: { category: "upstream_error", upstream_code: "CODEX_STATE_BUSY" }
        },
        expected: "RUNNER_CONTROL_PLANE_CALL_FAILED"
      },
      // A bounded busy request is transient even without the retryable flag...
      {
        evidence: {
          code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
          retryable: false,
          diagnostics: { category: "invalid_request", upstream_code: "CODEX_BUSY" }
        },
        expected: "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
      },
      // ...while a malformed request never is: the same bounded request would
      // earn the same rejection.
      {
        evidence: {
          code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
          retryable: false,
          diagnostics: { category: "invalid_request", upstream_code: "INVALID_ARGUMENT" }
        },
        expected: undefined
      },
      {
        evidence: { code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST", retryable: true },
        expected: "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
      },
      {
        evidence: { code: "RUNNER_CONTROL_PLANE_NOT_FOUND", retryable: false, diagnostics: { category: "not_found" } },
        expected: undefined
      },
      {
        evidence: {
          code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
          retryable: false,
          diagnostics: { category: "operation_identity" }
        },
        expected: undefined
      },
      { evidence: { code: "RUNNER_POLICY_BLOCKED", retryable: false }, expected: undefined }
    ];

    for (const { evidence, expected } of table) {
      expect(transientRecoveryCode(evidence), JSON.stringify(evidence)).toBe(expected);
    }

    // Code-only classification, which is what the daemon can see, never
    // promotes a rejected request: without its upstream reason it cannot be
    // told apart from a malformed one.
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_CALL_FAILED")).toBe(true);
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_STARTUP_FAILED")).toBe(true);
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_PROCESS_EXITED")).toBe(true);
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_INVALID_REQUEST")).toBe(false);
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_NOT_FOUND")).toBe(false);
    expect(isTransientRecoveryCode("RUNNER_CONTROL_PLANE_RESPONSE_INVALID")).toBe(false);
  });

  test("accepts observation guidance and flags every repair-shaped action", () => {
    expect([...OBSERVATION_GUIDANCE_ACTION_SET]).toEqual([
      "observe_operation",
      "poll_operation_status",
      "poll_turn_status",
      "wait_for_background_worker",
      "wait_for_resource_lock",
      "wait_for_worker_slot",
      "read_final_report",
      "inspect_diagnostics"
    ]);
    for (const action of OBSERVATION_GUIDANCE_ACTION_SET) {
      expect(describeGuidance(action)).toEqual({ action, recognized: true });
      expect(isRejectedGuidanceAction(action)).toBe(false);
    }

    for (const action of [
      "repair_health",
      "repair_repository",
      "repair_operation",
      "restart_app_server",
      "restart_worker",
      "mark_orphaned_after_exit",
      "cleanup_prompt_submissions",
      "start_workflow"
    ]) {
      expect(describeGuidance(action)).toEqual({ action, recognized: false });
      expect(isRejectedGuidanceAction(action)).toBe(true);
    }

    // Upstream's explicit "nothing recommended" answer is not an unknown action,
    // so it is recorded silently.
    expect(describeGuidance("none")).toEqual({ action: "none", recognized: false });
    expect(isRejectedGuidanceAction("none")).toBe(false);
    expect(isRejectedGuidanceAction(undefined)).toBe(false);
  });

  test("keeps the recovery episode when the app-server itself died", () => {
    expect(observationEndsRecoveryEpisode("running")).toBe(true);
    expect(observationEndsRecoveryEpisode("queued")).toBe(true);
    expect(observationEndsRecoveryEpisode("completed")).toBe(true);
    expect(observationEndsRecoveryEpisode("failed")).toBe(true);
    expect(observationEndsRecoveryEpisode("interrupted")).toBe(true);
    expect(observationEndsRecoveryEpisode("orphaned")).toBe(false);
    expect(observationEndsRecoveryEpisode("unknown_after_app_server_exit")).toBe(false);
  });
});
