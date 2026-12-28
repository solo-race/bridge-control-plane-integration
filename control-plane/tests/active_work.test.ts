import { expect, it } from "vitest";
import { worker_active_turns_snapshot } from "../src/active_work.js";
import { McpStorage } from "../src/storage.js";

it("uses tracked status, deduplicates turns and excludes ancillary or terminal operations", () => {
  const db = new McpStorage(":memory:");
  try {
    const create = (operation_id: string, turn_id: string | null, operation_type = "start_chat", status = "running") => {
      db.create_operation({
        operation_id, operation_type, status, phase: status, turn_id, thread_id: "th", request_json: "{}",
        created_at: "a", updated_at: "b",
      });
    };
    create("one", "live");
    create("two", "live");
    create("no-turn", null);
    create("fork", "forked", "fork_thread");
    create("steer", "live", "steer_turn");
    create("stale", "live", "start_chat", "completed");
    create("ended", "done");
    db.upsert_tracked_turn({ thread_id: "th", turn_id: "live", status: "waiting_for_approval", started_at: "a", updated_at: "c", process_generation: 5 });
    db.upsert_tracked_turn({ thread_id: "th", turn_id: "done", status: "completed", started_at: "a", updated_at: "c" });
    const result = worker_active_turns_snapshot(db);
    expect(result).toMatchObject({
      activeTurnCount: 1, staleActiveRecordsExcluded: 5,
      activeTurns: [{ turnId: "live", threadId: "th", status: "waiting_for_approval", updatedAt: "c", processGeneration: 5 }],
    });
    expect(result.excludedRecords.map((item: { reason: string }) => item.reason).sort()).toEqual([
      "auxiliary_operation", "fork_only_operation", "no_turn_id", "non_active_turn_status:completed", "terminal_operation",
    ]);
    expect(worker_active_turns_snapshot(db, { limit: 0 }).activeTurns).toEqual([]);
  } finally { db.close(); }
});

it("discovers scheduled and running turns from the queue alone", () => {
  const db = new McpStorage(":memory:");
  try {
    for (const queue_status of ["queued", "scheduled", "running"]) {
      const operation_id = queue_status;
      db.create_operation({
        operation_id, operation_type: "start_chat", status: "unknown", phase: "unknown",
        turn_id: operation_id, thread_id: "th", request_json: "{}", created_at: "a", updated_at: "b",
      });
      db.upsert_operation_scheduling({
        operation_id, queue_status, agent_id: null, queued_reason: null, resource_keys: [],
        priority: "normal", estimated_cost_class: "normal", created_at: "a", updated_at: "b",
      });
    }
    const result = worker_active_turns_snapshot(db);
    expect(result.activeTurns.map(({ queueStatus }: { queueStatus: string }) => queueStatus).sort()).toEqual(["running", "scheduled"]);
    expect(result.excludedRecords).toEqual([]);
  } finally { db.close(); }
});
