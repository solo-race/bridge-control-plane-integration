import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { McpStorage } from "../src/storage.js";
import { sqlite_busy_details } from "../src/storage_database.js";

let root: string;
let db: McpStorage;
const old = "2026-05-01T00:00:00+00:00";
const now = "2026-05-25T00:00:00+00:00";
const later = "2026-05-25T01:00:00+00:00";
const after = "2026-05-25T02:00:00+00:00";
const op = (operation_id: string, status = "queued") => ({
  operation_id, operation_type: "start_chat", status, phase: status, request_json: "{}",
  created_at: old, updated_at: old,
});
const prompt = (operation_id: string, status = "queued") => ({
  prompt_submission_id: "ps-" + operation_id, project_path_key: "p", operation_id,
  prompt_hash: "hash", prompt_normalized: "normalized", operation_type: "start_chat",
  status, created_at: old, updated_at: old,
});
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "mcp-ops-"));
  db = new McpStorage(join(root, "db"));
});
afterEach(() => {
  db.close();
  rmSync(root, { recursive: true });
});

it("keeps lifecycle actions idempotent and restricts mutable fields", () => {
  const row = {
    action_id: "action", action_type: "compact", thread_id: "thread", status: "running",
    request_json: "{}", created_at: now, updated_at: now,
  };
  expect(db.create_thread_lifecycle_action(row)).toBe(true);
  expect(db.create_thread_lifecycle_action(row)).toBe(false);
  db.update_thread_lifecycle_action("action", {
    thread_id: "not-allowed", status: "completed", observed_event_id: 17, target_turn_id: "turn", completed_at: later,
  });
  const action = db.get_thread_lifecycle_action("action");
  expect(action).toMatchObject({ thread_id: "thread", status: "completed", observed_event_id: 17, target_turn_id: "turn" });
  expect(db.all("SELECT * FROM codex_thread_lifecycle_actions")).toEqual([action]);
});

it("guards lease claims, heartbeats and releases across processes sharing a database", () => {
  db.create_operation({ ...op("one"), submitter_config_fingerprint: "A", client_request_id: "id" });
  expect(db.create_operation({ ...op("duplicate"), client_request_id: "id" })).toBe(false);
  const peer = new McpStorage(db.path);
  try {
    const claim = { lease_owner: "worker-1", worker_config_fingerprint: "A", now, lease_expires_at: later };
    const other = { ...claim, lease_owner: "worker-2", worker_config_fingerprint: "B" };
    expect(peer.acquire_operation_lease("one", other)).toBeNull();
    expect(peer.list_startable_operations(other)).toEqual([]);
    expect(peer.get_operation_by_client_request_id("id")).toMatchObject({ worker_config_fingerprint: null, last_error: null });
    expect(db.acquire_operation_lease("one", claim)).toMatchObject({ lease_owner: "worker-1" });
    expect(peer.acquire_operation_lease("one", { ...other, allow_cross_config_recovery: true })).toBeNull();
    expect(peer.heartbeat_operation_lease("one", other)).toBe(false);
    expect(peer.release_operation_lease("one", { lease_owner: "worker-2", updated_at: now })).toBe(false);
    expect(peer.cancel_queued_operation("one", { now })).toBe(false);
    expect(peer.connection.isTransaction).toBe(false);
    expect(db.heartbeat_operation_lease("one", { ...claim, lease_expires_at: after })).toBe(true);
    expect(peer.list_startable_operations({ now: later })).toEqual([]);
    expect(peer.list_startable_operations({ now: after })).toHaveLength(1);
    expect(peer.acquire_operation_lease("one", { ...other, now: after, allow_cross_config_recovery: true }))
      .toMatchObject({ worker_config_fingerprint: "B", lease_owner: "worker-2" });
    expect(peer.release_operation_lease("one", { lease_owner: "worker-2", updated_at: after })).toBe(true);
    expect(db.get_operation("one")).toMatchObject({ lease_owner: null, lease_expires_at: null, last_heartbeat_at: null });
  } finally {
    peer.close();
  }
});

it("uses one fingerprint rule for listing, claiming and expiring legacy operations", () => {
  const options = { worker_config_fingerprint: "A", now, lease_owner: "worker", lease_expires_at: later };
  for (const [id, fingerprint] of [["legacy", ""], ["other", "B"]]) {
    db.create_operation({ ...op(id), submitter_config_fingerprint: fingerprint });
    db.create_operation({ ...op(id + "-spent"), submitter_config_fingerprint: fingerprint, attempt_count: 3 });
  }
  expect(db.list_startable_operations(options).map(row => row.operation_id)).toEqual(["legacy"]);
  expect(db.acquire_operation_lease("legacy", options)).toMatchObject({ worker_config_fingerprint: "A" });
  expect(db.acquire_operation_lease("other", options)).toBeNull();
  expect(db.get_operation("legacy-spent")?.status).toBe("failed");
  expect(db.get_operation("other-spent")?.status).toBe("queued");
  expect(db.mark_operation_failed_if_attempts_exhausted("other-spent", { ...options, updated_at: now, message: "failed" })).toBe(false);
});

it("enforces attempt limits, delayed eligibility, cancellation and prompt status atomically", () => {
  db.create_operation({ ...op("one"), max_attempts: 1, next_attempt_at: later, thread_id: "th", workflow_id: "wf" });
  db.create_prompt_submission(prompt("one"));
  expect(db.list_startable_operations({ now })).toEqual([]);
  expect(db.acquire_operation_lease("one", { now, lease_owner: "worker", lease_expires_at: after })).toBeNull();
  expect(db.list_startable_operations({ now: later })).toHaveLength(1);
  expect(db.mark_operation_failed_if_attempts_exhausted("one", { message: "failed", updated_at: now })).toBe(false);
  expect(db.acquire_operation_lease("one", { now: later, lease_owner: "worker", lease_expires_at: after })).toBeTruthy();
  const attempt = { now: later, lease_owner: "worker", attempt_count: 0 };
  expect(db.increment_operation_attempt("one", { ...attempt, lease_owner: "another" })).toBe(false);
  expect(db.increment_operation_attempt("one", attempt)).toBe(true);
  expect(db.increment_operation_attempt("one", attempt)).toBe(false);
  db.release_operation_lease("one", { lease_owner: "worker", updated_at: later });
  expect(db.list_startable_operations({ now: later })).toEqual([]);
  expect(db.mark_operation_failed_if_attempts_exhausted("one", { message: "failed", updated_at: later })).toBe(true);
  expect(db.get_latest_operation_for_thread("th")).toMatchObject({ status: "failed", next_attempt_at: null, attempt_count: 1 });
  expect(db.list_operations_for_workflow("wf")).toEqual(db.list_operations({ status: "failed" }));
  expect(db.get_prompt_submission_by_operation("one")).toMatchObject({ status: "failed", updated_at: later });
  db.create_operation(op("two"));
  db.create_prompt_submission(prompt("two"));
  db.connection.exec(`CREATE TRIGGER fail_prompt BEFORE UPDATE ON codex_prompt_submissions BEGIN SELECT RAISE(ABORT, 'failure'); END;`);
  expect(() => db.cancel_queued_operation("two", { now })).toThrow("failure");
  expect(db.get_operation("two")?.status).toBe("queued");
  db.connection.exec("DROP TRIGGER fail_prompt");
  expect(db.cancel_queued_operation("two", { now })).toBe(true);
  expect(db.get_prompt_submission("ps-two")?.status).toBe("interrupted");
});

it("waits for rollback readers before entering startup recovery, not at COMMIT", () => {
  db.create_operation(op("queued"));
  db.connection.exec("PRAGMA journal_mode=DELETE");
  const reader = new DatabaseSync(db.path);
  const recover = vi.spyOn(db, "recover_expired_pi_operations");
  try {
    reader.exec("BEGIN; SELECT * FROM codex_operations");
    let error;
    try { db.recover_startup_operations({ now }); } catch (cause) { error = cause; }
    expect(error).toMatchObject({ errcode: 5 });
    expect(recover).not.toHaveBeenCalled();
    expect(sqlite_busy_details(error)).toMatchObject({ lockWaitMs: expect.any(Number), retryCount: expect.any(Number) });
    expect(db.connection.isTransaction).toBe(false);
    reader.exec("ROLLBACK");
    expect(db.recover_startup_operations({ now })).toMatchObject({ resetOperationIds: ["queued"] });
    expect(recover).toHaveBeenCalledTimes(1);
    expect(db.get_operation("queued")).toMatchObject({ status: "queued", attempt_count: 0 });
  } finally { reader.close(); }
});

it("restores only startable, unleased work after restart and never replays uncertain reviews or forks", () => {
  db.create_operation({ ...op("reset", "starting_thread"), lease_owner: "old", lease_expires_at: old, next_attempt_at: later });
  db.create_operation({ ...op("run", "starting_turn"), thread_id: "thread", turn_id: "turn" });
  db.create_operation({ ...op("fork"), operation_type: "fork_thread", thread_id: "forked" });
  db.create_operation({ ...op("review"), operation_type: "review_start", request_json: '{"_review_start_attempted":true}' });
  db.create_operation({ ...op("uncertain"), operation_type: "fork_thread", request_json: '{"_fork_start_attempted":true}' });
  db.create_operation({ ...op("live"), lease_owner: "worker", lease_expires_at: later });
  db.create_prompt_submission(prompt("run"));
  const recovery = db.recover_startup_operations({ now });
  expect(recovery).toMatchObject({ resetOperationIds: ["reset"], completedOperationIds: ["fork"] });
  expect(recovery.runningOperationIds.sort()).toEqual(["review", "run"]);
  expect(recovery.unknownOperationIds).toEqual(["uncertain"]);
  expect(db.get_operation("review")).toMatchObject({ status: "running", phase: "recovery_pending", completed_at: null });
  expect(db.get_operation("reset")).toMatchObject({ status: "queued", lease_owner: null, next_attempt_at: later });
  expect(db.get_operation("fork")).toMatchObject({ status: "completed", last_error: null });
  expect(db.get_operation("run")).toMatchObject({ status: "running", turn_id: "turn" });
  expect(db.get_prompt_submission("ps-run")?.status).toBe("running");
  expect(db.get_operation("live")?.lease_owner).toBe("worker");
});

it("holds every attempted Pi operation with an expired lease regardless of queue page size", () => {
  const pi = { request_json: '{"runner":"pi_rpc"}', max_attempts: 1 };
  for (let i = 0; i < 51; i++) {
    db.create_operation({
      ...op(String(i), ["queued", "starting_turn", "running"][i % 3]), ...pi,
      attempt_count: 1, lease_owner: "worker", lease_expires_at: old,
    });
  }
  db.create_prompt_submission(prompt("1"));
  db.create_operation({ ...op("fresh"), ...pi });
  db.create_operation({ ...op("live", "starting_turn"), ...pi, attempt_count: 1, lease_owner: "worker", lease_expires_at: later });
  expect(db.recover_startup_operations({ now })).toMatchObject({ resetOperationIds: ["fresh"], runningOperationIds: [] });
  const held = db.list_operations({ status: "running", limit: 100 });
  expect(held).toHaveLength(51);
  for (const row of held) {
    expect(row).toMatchObject({ phase: "recovery_pending", completed_at: null, lease_owner: null });
    expect(JSON.parse(row.execution_json).reason).toBe("worker_lease_expired");
  }
  expect(db.get_operation("live")?.status).toBe("starting_turn");
  db.recover_startup_operations({ now: later });
  expect(db.get_operation("1")).toMatchObject({ updated_at: now, attempt_count: 1 });
  expect(db.get_operation("live")?.phase).toBe("recovery_pending");
  expect(db.get_prompt_submission("ps-1")?.status).toBe("running");
  expect(db.list_startable_operations({ now }).map(row => row.operation_id)).toEqual(["fresh"]);
  expect(db.list_startable_operations({ now, pi_enabled: false })).toEqual([]);
});

it("supports stale operation dry runs, targeted recovery and restoring tracked turns", () => {
  db.create_operation({ ...op("stale", "starting_turn"), next_attempt_at: later });
  db.create_operation({ ...op("started", "starting_thread"), turn_id: "turn" });
  db.create_operation({ ...op("live"), lease_owner: "worker", lease_expires_at: later });
  db.create_operation(op("completed", "completed"));
  db.create_prompt_submission(prompt("started"));
  expect(db.list_stale_operations({ stale_before: now })).toHaveLength(3);
  const opts = { now, stale_before: now };
  expect(db.recover_stale_operations(opts)).toMatchObject({ dryRun: true, matchedOperationCount: 2, resetOperationIds: [] });
  expect(db.get_operation("stale")?.status).toBe("starting_turn");
  expect(db.recover_stale_operations({ ...opts, operation_id: "stale", dry_run: false }))
    .toMatchObject({ resetOperationIds: ["stale"], matchedOperationCount: 1 });
  expect(db.get_operation("stale")).toMatchObject({ status: "queued", next_attempt_at: null });
  expect(db.recover_stale_operations({ ...opts, dry_run: false })).toMatchObject({ runningOperationIds: ["started"] });
  expect(db.get_prompt_submission("ps-started")?.status).toBe("running");
});

it("only removes old terminal prompts and excludes normalized text when listing prompt history", () => {
  db.create_prompt_submission(prompt("done", "completed"));
  db.create_prompt_submission(prompt("active"));
  db.create_prompt_submission({ ...prompt("fresh", "completed"), updated_at: now });
  db.update_prompt_submission("ps-done", { thread_id: "th", workflow_id: "wf", prompt_hash: "invalid" });
  const listed = db.list_prompt_submissions({ operation_id: "done", thread_id: "th", workflow_id: "wf" });
  expect(listed).toHaveLength(1);
  expect(listed[0]).not.toHaveProperty("prompt_normalized");
  expect(db.find_prompt_submissions_by_hash("p", "hash")).toHaveLength(3);
  expect(db.cleanup_prompt_submissions({ older_than: now, dry_run: true }))
    .toMatchObject({ matchedPromptSubmissions: 1, deletedPromptSubmissions: 0 });
  expect(db.cleanup_prompt_submissions({ older_than: now, dry_run: false }))
    .toMatchObject({ matchedPromptSubmissions: 1, deletedPromptSubmissions: 1 });
  expect(db.list_prompt_submissions_for_project("p").map(row => row.operation_id)).toEqual(["fresh", "active"]);
});
