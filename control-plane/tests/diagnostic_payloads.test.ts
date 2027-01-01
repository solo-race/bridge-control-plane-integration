import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { ServerConfig } from "../src/config.js";
import {
  canonical_repair_action, config_fingerprint, config_fingerprint_summary, diagnosis_confidence,
  filter_operations_for_context, health_next_action, operation_summary_to_tool,
  prompt_submission_summary_to_tool, recent_error_events, recommended_actions_from_checks,
  since_iso, timeline_entry, tracked_turn_summary_to_tool, unique_strings, workflow_summary_to_tool,
} from "../src/diagnostic_payloads.js";
import { read_log_files } from "../src/diagnostics.js";
import { configure_logging, diagnostic_log_path, get_logger, rotated_log_paths, SafeRotatingFileHandler, worker_event } from "../src/logging_utils.js";

afterEach(() => { vi.unstubAllEnvs(); vi.useRealTimers(); });

test("versioned queue fingerprints preserve spaced UTF-8, optional grants and permission mode", () => {
  const config = new ServerConfig({
    inherit_permissions: false, codex_home: "/home/猫", sessions_dir: "/home/猫/sessions", codex_state_db: "/home/猫/state",
    state_db_path: "/var/db", allowed_roots: ["/a", "/β"],
  });
  const fingerprint = config_fingerprint(config);
  expect(fingerprint).toBe(process.platform === "win32"
    ? "d3dd8973c44fc2f2b58164aae563ad893b1e798c85fa3b07ac35c8fbcd566876"
    : "c276941d757ebaf33639fb40cf4910483e83331b2143b7152cf167522b07e448");
  config.codex_binary_path = "elsewhere";
  config.execution_mode = "client";
  expect(config_fingerprint_summary(config).codexBinaryPath).toBe("elsewhere");
  expect(config_fingerprint(config)).toBe(fingerprint);
  config.inherit_permissions = true;
  config.bridge_project_ids = { other: "β", repo: "alice" };
  config.bound_projects = { β: "/β", alice: "/a" };
  expect(config_fingerprint(config)).toBe(process.platform === "win32"
    ? "5a8915b0b4edc02ea383ecbdfda18892ea1c5547dad373722d80135fa73cd631"
    : "ade35beade8e6268d87abfd34f56a6f8ba73821f801db6bbad5d087b09c71c88");
  config.bridge_project_ids = {};
  expect(config_fingerprint(config)).not.toBe(fingerprint);
  expect(config_fingerprint_summary(config)).toMatchObject({ bridgeProjectIds: {} });
});

test("only effective sandbox and approval overrides change queue identity", () => {
  const config = new ServerConfig({ inherit_permissions: false });
  const stock = config_fingerprint(config);
  config.default_approval_policy = "never";
  const approval = config_fingerprint(config);
  config.default_sandbox_policy = { type: "dangerFullAccess" };
  const both = config_fingerprint(config);
  config.default_approval_policy = "on-request";
  expect(new Set([stock, approval, both, config_fingerprint(config)]).size).toBe(4);
  config.inherit_permissions = true;
  expect(config_fingerprint(config)).toBe(config_fingerprint(new ServerConfig({ inherit_permissions: true })));
});

test("summaries expose only public fields, normalize stale waits and preserve nulls", () => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-05-01T01:30:00.000Z"));
  const row = {
    operation_id: "op", thread_id: "thread", turn_id: "turn", attempt_count: 0, process_generation: 123,
    status: "completed", last_error: "Waiting for OpenClaw response.", updated_at: since_iso(1),
    request_json: "private", prompt: "private", last_assistant_message: "private",
  };
  expect(operation_summary_to_tool(null)).toBeNull();
  expect(operation_summary_to_tool(row)).toMatchObject({ operationId: "op", attemptCount: 0, stalenessSeconds: 60 });
  expect(workflow_summary_to_tool(row)).toMatchObject({ workflowId: null, threadId: "thread", appServerGeneration: null });
  expect(prompt_submission_summary_to_tool(row)).toMatchObject({ promptSubmissionId: null, promptHash: null, operationId: "op" });
  expect(tracked_turn_summary_to_tool(row)).toMatchObject({ lastError: null, processGeneration: 123, stalenessSeconds: 60 });
  for (const summarize of [operation_summary_to_tool, workflow_summary_to_tool, prompt_submission_summary_to_tool, tracked_turn_summary_to_tool]) {
    expect(JSON.stringify(summarize(row))).not.toContain("private");
  }
  expect(timeline_entry("now", "source", "event", { thread_id: "abc" })).toEqual({
    time: "now", source: "source", event: "event", threadId: "abc", turnId: null, operationId: null, workflowId: null, details: {},
  });
});

test("diagnostics select context by any matching id and retain actionable evidence", () => {
  const rows = [{ operation_id: "o", workflow_id: "a" }, { turn_id: "t" }, { thread_id: "other" }];
  expect(filter_operations_for_context({}, rows)).toBe(rows);
  expect(filter_operations_for_context({ operationId: "o", turnId: "t", workflowId: "a" }, rows)).toEqual(rows.slice(0, 2));
  expect(recent_error_events([{ method: "launch/Failed" }, { method: "turn/ERROR" }, { method: "done" }])).toHaveLength(2);
  const checks = [{ status: "warning", suggestedAction: "refresh_catalog" }, { status: "ok", suggestedAction: "ignore" }];
  expect(unique_strings([...recommended_actions_from_checks(checks), "", "refresh_catalog"])).toEqual(["refresh_catalog"]);
  expect(canonical_repair_action("refresh_catalog")).toBe("refresh_catalog_and_history");
  expect(canonical_repair_action("unknown")).toBe("unknown");
  expect(diagnosis_confidence({ checks: [], correlation: { operation: {} }, timeline: [{}] })).toBe("low");
  expect(diagnosis_confidence({ checks, correlation: {}, timeline: [] })).toBe("medium");
  expect(diagnosis_confidence({ checks, correlation: { operation: rows[0] }, timeline: [{}] })).toBe("high");
  const health = { checks, app_status: { running: false }, pending_interactions: [], stale_operations: [], recent_errors: [] };
  expect(health_next_action({ ...health, stale_operations: rows, pending_interactions: [{}] })).toBe("answer_pending_interaction");
  expect(health_next_action({ ...health, stale_operations: rows })).toBe("recover_stale_operations");
  expect(health_next_action(health)).toBe("restart_app_server_idle");
  health.app_status.running = true;
  expect(health_next_action(health)).toBe("inspect_diagnostics");
  expect(health_next_action({ ...health, checks: [] })).toBe("none");
});

test("file-only logging interoperates with severity filtering and rotates without stdio", () => {
  const root = mkdtempSync(join(tmpdir(), "plane-logs-"));
  try {
    const path = join(root, "logs", "server.log");
    vi.stubEnv("CODEX_CONTROL_PLANE_MCP_LOG", path);
    const log = get_logger("test");
    expect(configure_logging(root)).toBe(path);
    expect(diagnostic_log_path()).toBe(path);
    log.warning("task %d failed %s", 11, 'token="secret-value"');
    expect(readFileSync(path, "utf8")).not.toContain("secret-value");
    expect(read_log_files(path, { limit: 2, severity: "warning" })).toEqual([
      expect.objectContaining({ message: expect.stringContaining("codex_control_plane_mcp.test: task 11 failed") }),
    ]);
    const file = new SafeRotatingFileHandler(path, 5);
    for (let i = 0; i <= 8; i++) file.write("row" + i + "\n");
    expect(rotated_log_paths(path).map(item => readFileSync(item, "utf8").trim())).toEqual([
      "row8", "row7", "row6", "row5", "row4", "row3",
    ]);
    // Simulate a rollover destination that cannot be replaced.
    rmSync(path + ".5");
    mkdirSync(path + ".5");
    file.write("fallback\n");
    expect(readFileSync(join(root, "logs", "server-" + process.pid + ".log"), "utf8")).toBe("fallback\n");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("worker exception diagnostics redact credentials and private paths before writing", () => {
  const root = mkdtempSync(join(tmpdir(), "worker-log-"));
  try {
    const path = join(root, "worker.log");
    vi.stubEnv("CODEX_CONTROL_PLANE_MCP_LOG", path);
    configure_logging(root, { worker: true });
    worker_event("rpc_failed", { operation_id: "op-A" }, new Error("socket closed: Bearer test-header\nprivate trace"));
    worker_event("failed_operation", {}, new Error("not found /home/private directory/file"));
    worker_event("failed_operation", {}, new Error("rejected cookie=private-value"));
    const text = readFileSync(path, "utf8");
    expect(text).toContain("socket closed");
    expect(text).toContain("op-A");
    expect(text).not.toMatch(/test-header|private trace|private directory|private-value/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
