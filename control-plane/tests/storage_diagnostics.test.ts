import { afterEach, beforeEach, expect, it } from "vitest";
import { McpStorage } from "../src/storage.js";

let store: McpStorage;
beforeEach(() => { store = new McpStorage(":memory:"); });
afterEach(() => { store.close(); });

it("records direct and nested app-server IDs, returning the newest events chronologically", () => {
  for (let i = 0; i < 5; i++) {
    const params = i % 2 ? { threadId: "th", turnId: "tu" } : { thread: { id: "th" }, turn: { id: "tu" } };
    store.record_app_server_event("in", { id: i, method: "test", [i % 2 ? "params" : "result"]: params }, "t" + i,
      { process_generation: i === 4 ? 1 : 0 });
  }
  expect(store.list_app_server_events({ thread_id: "th", turn_id: "tu", process_generation: 0, limit: 2 })
    .map(row => row.jsonrpc_id)).toEqual(["2", "3"]);
  expect(store.list_app_server_events({ since: "t3" }).map(row => row.jsonrpc_id)).toEqual(["3", "4"]);
  expect(store.list_app_server_events({ turn_id: "different" })).toEqual([]);
});

const pending = {
  interaction_id: "a", app_server_request_id: "1", method: "confirm", status: "pending", params_json: "{}",
  created_at: "t1", expires_at: "t9", process_generation: 2, thread_id: "th", turn_id: "tu",
};

it("updates interactions and their audit trail as a unit, retaining earlier risk metadata", () => {
  store.upsert_pending_interaction({ ...pending, recommended_action: "deny" });
  store.upsert_pending_interaction(pending);
  store.record_pending_interaction_event("a", { event_type: "opened", status: "pending", created_at: "t1" });
  expect(store.list_pending_interactions({ status: "pending", thread_id: "th", turn_id: "tu" })).toHaveLength(1);
  store.connection.exec(`CREATE TRIGGER reject_answer BEFORE INSERT ON pending_interaction_events
    BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END;`);
  const answer = {
    status: "answered", resolved_at: "t2", response: { answer: "[redacted]" }, response_redacted: true,
    auto_resolved: false, event_type: "answered", event_details: { approved: false },
  };
  expect(() => store.update_pending_interaction("a", answer)).toThrow("audit unavailable");
  expect(store.count_pending_interactions()).toBe(1);
  store.connection.exec("DROP TRIGGER reject_answer");
  store.update_pending_interaction("a", answer);
  expect(store.get_pending_interaction("a")).toMatchObject({
    recommended_action: "deny", status: "answered", resolved_at: "t2", response_redacted: 1, auto_resolved: 0,
    response_json: JSON.stringify(answer.response),
  });
  expect(store.list_pending_interaction_events("a").map(row => row.event_type)).toEqual(["answered", "opened"]);
  expect(store.count_pending_interactions({ status: "answered" })).toBe(1);
});

it("expires and orphans only pending interactions in the selected process generation, once", () => {
  store.upsert_pending_interaction(pending);
  store.upsert_pending_interaction({ ...pending, interaction_id: "b", expires_at: "t2" });
  store.upsert_pending_interaction({ ...pending, interaction_id: "c", process_generation: 3 });
  store.upsert_pending_interaction({ ...pending, interaction_id: "d", process_generation: null });
  expect(store.expire_pending_interactions({ expires_before: "t2", resolved_at: "t3", reason: "time" })).toBe(1);
  const orphan = { process_generation: 2, reason: "exit", resolved_at: "t4" };
  expect(store.mark_pending_interactions_orphaned(orphan)).toBe(1);
  expect(store.mark_pending_interactions_orphaned(orphan)).toBe(0);
  expect(store.get_pending_interaction("b")).toMatchObject({ status: "expired", last_error: "time" });
  expect(store.list_pending_interaction_events("a")).toHaveLength(1);
  expect(store.list_pending_interaction_events("d")).toEqual([]);
  expect(store.list_pending_interactions({ status: "pending" }).map(row => row.interaction_id).sort()).toEqual(["c", "d"]);
  expect(store.mark_pending_interactions_orphaned({ ...orphan, process_generation: null })).toBe(2);
  expect(store.list_pending_interaction_events("d")[0]).toMatchObject({ event_type: "orphaned" });
});

it("persists diagnostic evidence, repair effects and counted versus observation-only guidance", () => {
  const run = { diagnosis_id: "d", created_at: "t1" };
  store.record_diagnostic_run({ ...run, problem_text: "late", context: { id: "id" }, summary: {} });
  store.record_diagnostic_finding({ ...run, severity: "warning", category: "stale", title: "old", evidence: ["last seen"],
    recommended_actions: [{ action: "refresh" }] });
  store.record_repair_run({ ...run, repair_run_id: "r", action: "refresh", dry_run: true, force: false,
    changed: false, before: {}, after: {}, result: { changed: false } });
  expect(store.get("SELECT * FROM diagnostic_runs")).toMatchObject({ context_json: '{"id":"id"}' });
  expect(store.get("SELECT * FROM diagnostic_findings")).toMatchObject({ evidence_json: '["last seen"]' });
  expect(store.get("SELECT * FROM repair_runs")).toMatchObject({ dry_run: 1, force: 0, changed: 0 });
  const attempt = { guard_key: "g", scope_type: "chat", scope_id: "ch", action: "retry", status: "started",
    created_at: "t1", cooldown_until: "t6", result: null };
  expect(store.record_agent_guidance_attempt({ ...attempt, count_attempt: false }))
    .toMatchObject({ attempt_count: 0, last_attempt_at: null });
  store.record_agent_guidance_attempt({ ...attempt, created_at: "t2" });
  store.record_agent_guidance_attempt({ ...attempt, created_at: "t3" });
  store.record_agent_guidance_attempt({ ...attempt, created_at: "t4", cooldown_until: null, count_attempt: false });
  expect(store.get_agent_guidance_attempt("g")).toMatchObject({
    attempt_count: 2, first_seen_at: "t1", last_attempt_at: "t3", cooldown_until: null,
  });
  expect(store.list_agent_guidance_attempts({ scope_id: "ch", scope_type: "chat", action: "retry" })).toHaveLength(1);
  expect(store.list_agent_guidance_attempts({ scope_id: "other" })).toEqual([]);
});
