import { expect, it } from "vitest";
import {
  attempt_scope_from_args, build_guidance_for_error, build_guidance_for_payload, build_post_repair_guidance,
  cooldown_after_attempt, guard_key_for, guidance_text, loop_guard_state,
} from "../src/agent_guidance.js";

const scope = { scope_type: "operation", scope_id: "op-1", action: "interrupt_turn" };
const now = "2026-06-19T00:00:00+00:00";

it("uses stable persisted guard keys and includes only scoped target fields", () => {
  const target = { operationId: "op-1", approvalPolicy: "never", message: "private" };
  const hash = guard_key_for({ ...scope, category: "action:interrupt_turn", target });
  expect(hash).toBe("7ed1e9a765902f5a1bce1395bee15ceafaabe470612646f811f647beae023cfd");
  expect(guard_key_for({ ...scope, category: "ACTION:interrupt_turn", target: {
    operation_id: "op-1", approval_policy: "never",
  } })).toBe(hash);
  const args = { operationId: "op-1", workflow_id: "wf", thread_id: "th" };
  expect(attempt_scope_from_args("interrupt_turn", args)).toEqual(["operation", "op-1"]);
  expect(attempt_scope_from_args("retry_workflow_with_runtime_policy", args)).toEqual(["workflow", "wf"]);
});

it("guards against repair loops, prioritizes cooldown and excludes raw prompts", () => {
  const key = guard_key_for({ ...scope, action: "collect_diagnostics", category: "operation_failed" });
  const guidance = build_guidance_for_payload({
    operationId: "op-1", status: "failed", lastError: "token=secret-value failed", request: { message: "raw prompt" },
  }, {
    now, surface: "operation_status",
    attempt_lookup: candidate => candidate === key ? { attempt_count: 2, cooldown_until: "2099-01-01T00:00:00Z" } : null,
  });
  expect(guidance).toMatchObject({
    schemaVersion: "agent-guidance/v1", problemState: "blocked", requiresHuman: true,
    loopGuard: { allowed: false, blockedReason: "cooldown_active" },
  });
  expect(guidance?.instructions[0]).toMatchObject({
    kind: "stop_and_ask_human", arguments: { include_logs: false, operation_id: "op-1" },
  });
  expect(JSON.stringify(guidance)).not.toMatch(/raw prompt|secret-value/);
  expect(guidance_text(guidance!)).toContain("Do not retry this recovery automatically now");
});

it("applies attempt window boundaries and preserves UTC microseconds in cooldowns", () => {
  const opts = { ...scope, guard_key: "key", now };
  expect(loop_guard_state({ ...opts, attempt_row: { attempt_count: 1, last_attempt_at: "2026-06-18T22:00:00Z" } }))
    .toMatchObject({ allowed: false, blockedReason: "max_attempts_reached", maxAttempts: 1 });
  expect(loop_guard_state({ ...opts, attempt_row: { attempt_count: 1, last_attempt_at: "2026-06-18T21:59:59Z" } }))
    .toMatchObject({ allowed: true, attemptCount: 0 });
  expect(cooldown_after_attempt("interrupt_turn", 2, { now })).toBe("2026-06-19T00:15:00+00:00");
  expect(cooldown_after_attempt("force_restart_app_server", 1, { now: "2026-06-19T03:00:00.500123+03:00", failed_forced: true }))
    .toBe("2026-06-19T00:30:00.500123+00:00");
});

it("prioritizes pending input, config mismatch and safe dry runs over restarting", () => {
  const options = { surface: "operation_status" };
  const payload = { workflowId: "wf", status: "failed", lastError: "Windows sandbox: access is denied" };
  expect(build_guidance_for_payload({ ...payload, pendingInteractions: [{}] }, options)?.problemState).toBe("needs_input");
  expect(build_guidance_for_payload({ ...payload, configRecoveryState: { state: "mismatch" } }, options)?.problemState).toBe("blocked");
  expect(build_guidance_for_payload(payload, options)?.instructions[0]).toMatchObject({
    guideFlow: "diagnostics_recovery", dryRunFirst: true, toolName: "codex_repair_issue",
    arguments: { action: "retry_workflow_with_runtime_policy", dry_run: true, workflow_id: "wf" },
  });
  expect(build_guidance_for_payload({ status: "running", stalenessSeconds: 1800 }, options)).toBeNull();
  expect(build_guidance_for_payload({ status: "running", stalenessSeconds: 1801 }, options)?.loopGuard.action)
    .toBe("recover_stale_operations");
  expect(build_guidance_for_payload({ status: "plan_candidate_found" }, { surface: "workflow_status" })?.loopGuard.action)
    .toBe("adopt_workflow_plan");
});

it("does not advise creating another durable request after uncertain errors", () => {
  const details = { clientRequestId: "same", operation_id: "op" };
  const opts = { tool_name: "codex_send_message" };
  expect(build_guidance_for_error({ code: "CODEX_TIMEOUT", details }, opts)?.instructions[0]).toMatchObject({
    toolName: "codex_get_operation_status", arguments: { operation_id: "op" },
  });
  expect(build_guidance_for_error({ code: "CODEX_STATE_BUSY", details }, opts)?.instructions[0]).toMatchObject({
    kind: "retry_write_same_id", toolName: "codex_send_message", arguments: { client_request_id: "same" },
  });
  expect(build_guidance_for_error({ code: "INVALID_ARGUMENT" })?.instructions[0].requiresHuman).toBe(true);
  expect(build_guidance_for_error({ code: "unknown" })).toBeNull();
});

it("uses the health, analysis and post-repair surfaces without suggesting an active restart", () => {
  expect(build_guidance_for_payload({
    overallStatus: "broken", nextRecommendedAction: "force_restart_app_server", activeWork: { activeTurnCount: 1 },
  }, { surface: "health_summary" })?.loopGuard.action).toBe("collect_diagnostics");
  expect(build_guidance_for_payload({ findings: [{ category: "no_obvious_issue" }] }, { surface: "analyze_issue" })?.problemState)
    .toBe("no_action");
  const guard = { allowed: false };
  const result = build_post_repair_guidance({ newWorkflowId: "wf-new" }, { ...scope, loop_guard: guard });
  expect(result.instructions[0]).toMatchObject({ toolName: "codex_get_workflow_status", arguments: { workflow_id: "wf-new" } });
  expect(result.loopGuard).toEqual(guard);
});
