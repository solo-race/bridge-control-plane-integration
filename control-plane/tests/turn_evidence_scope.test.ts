import { expect, it } from "vitest";
import { future_iso, now_iso } from "../src/common.js";
import { service_fixture } from "./service_fixture.js";

const thread_id = "owned-thread", turn_id = "shared-turn-id", operation_id = "operation";
const privateText = "foreign evidence";

function setup() {
  const f = service_fixture({ execution_mode: "client" });
  const { config, storage, project, project_id } = f;
  config.bind_projects({ [project_id]: project });
  const started_at = future_iso(-60);
  storage.upsert_tracked_turn({
    turn_id, thread_id, project_id, project_path: project, status: "running", started_at, updated_at: started_at,
  });
  storage.create_operation({
    operation_id, client_request_id: operation_id, operation_type: "send_message", project_id, cwd: project,
    chat_id: thread_id, thread_id, turn_id, status: "running", phase: "running", request_json: "{}",
    created_at: started_at, updated_at: started_at,
  });
  return f;
}

it.each(["stored", "live"])("scopes %s turn and operation evidence before paging and summarizing", async source => {
  const { service, storage } = setup();
  const client = source === "live" ? await service.app() : null;
  const time = future_iso(-20);
  if (client) client.tracker.register_turn({ turn_id, thread_id });
  for (const [thread, text, created_at] of [[thread_id, "ours", time], ["foreign-thread", privateText, now_iso()]]) {
    const row = { turn_id, thread_id: thread, text, created_at };
    storage.record_tracked_turn_message({ ...row, role: "assistant", event_hash: thread });
    storage.upsert_tracked_plan_item({ ...row, item_id: thread, status: "completed", updated_at: created_at });
    for (const category of ["model_reroute", "token_usage", "warning"]) {
      storage.record_tracked_turn_progress_event({
        ...row, category, event_type: "event", event_hash: thread + category, metadata_json: JSON.stringify({ reason: text }),
      });
    }
  }
  const limits = { last_messages: 1, progress_events: 1 };
  const status = await service.call("codex_get_turn_status", { turn_id, ...limits });
  const operation = await service.call("codex_get_operation_status", { operation_id, ...limits });
  expect(JSON.stringify([status, operation])).not.toContain(privateText);
  for (const turn of [status, operation.turnStatus]) {
    expect(turn).toMatchObject({
      latestMessages: [{ text: "ours" }], hasMore: false, plans: [{ text: "ours" }], latestPlan: { text: "ours" },
      progressEventCount: 3, progressEvents: [{ text: "ours", category: "warning" }], latestProgressAt: time,
      warnings: [{ text: "ours" }], modelReroutes: [{ reason: "ours" }],
    });
  }
  if (client) expect(client.tracker.get_turn_status(turn_id, { ...limits, message_max_chars: 8000 })?.latestMessages)
    .toMatchObject([{ text: "ours" }]);
});

it.each(["stored", "live"])("uses the checked %s receipt for message paging and terminal evidence", async source => {
  const { service, storage } = setup();
  if (source === "live") await service.app();
  for (const [i, text] of ["earlier", "   preview   ", " ".repeat(600)].entries()) {
    storage.record_tracked_turn_message({ turn_id, thread_id, text, role: "assistant", created_at: now_iso(), event_hash: String(i) });
  }
  storage.update_tracked_turn_status(turn_id, {
    status: "completed", updated_at: now_iso(), completed_at: "invalid", final_message: "not trusted",
  });
  const status = await service.call("codex_get_turn_status", { turn_id, last_messages: 2, message_max_chars: 500 });
  expect(status).toMatchObject({
    latestMessages: [{ text: "preview" }], last_messages: [{ text: "preview" }], hasMore: true,
    status: "running", terminalEvidence: { trusted: false }, finalMessage: null, final_message: null,
  });
});

it("selects the latest plan for the original receipt, not a newer plan with only a matching turn ID", () => {
  const { storage } = setup();
  for (const thread of [thread_id, "foreign-thread"]) {
    storage.upsert_tracked_plan_item({
      turn_id, thread_id: thread, item_id: thread, text: thread, status: "completed", updated_at: now_iso(),
    });
  }
  expect(storage.get_latest_plan_for_turn(turn_id)?.text).toBe(thread_id);
  expect(storage.get_tracked_turn_plans(turn_id, thread_id)).toMatchObject([{ thread_id }]);
  expect(storage.get_tracked_turn_plans(turn_id, "foreign-thread")).toEqual([]);
  storage.run("UPDATE tracked_turns SET thread_id = 'foreign-thread' WHERE turn_id = ?", [turn_id]);
  expect(storage.get_tracked_turn_plans(turn_id, thread_id)).toEqual([]);
});

it("does not merge deltas or replace a plan with the same item ID on a different thread", () => {
  const { storage } = setup();
  const item = { turn_id, item_id: "plan", created_at: now_iso(), event_type: "plan" };
  storage.append_tracked_plan_delta({ ...item, thread_id, event_hash: "own", delta: "ours" });
  storage.append_tracked_plan_delta({ ...item, thread_id: "foreign", event_hash: "other", delta: privateText });
  storage.upsert_tracked_plan_item({ ...item, thread_id: "foreign", status: "completed", text: privateText, updated_at: now_iso() });
  expect(storage.get_latest_plan_for_turn(turn_id)).toMatchObject({ thread_id, text: "ours", status: "in_progress" });
});

it("filters chat history and plan items to the grant before applying page limits", async () => {
  const { storage, service } = setup();
  const timestamp = future_iso(-120);
  storage.upsert_tracked_plan_item({ turn_id, thread_id, item_id: "ours", text: "ours", status: "completed", updated_at: now_iso() });
  storage.record_tracked_turn_message({ turn_id, thread_id, event_hash: "user", role: "user", text: "ours", created_at: now_iso() });
  storage.transaction(() => {
    for (let i = 0; i < 1000; i++) {
      const id = "old-" + i;
      storage.upsert_tracked_turn({
        turn_id: id, thread_id, project_id: "old", project_path: "/old", status: "completed", started_at: timestamp, updated_at: timestamp,
      });
      if (i < 50) storage.upsert_tracked_plan_item({
        turn_id: id, thread_id, item_id: id, text: privateText, status: "completed", updated_at: timestamp,
      });
    }
  });
  const chat = await service.call("codex_get_chat", { chat_id: thread_id });
  expect(chat).toMatchObject({ messages: [{ text: "ours" }], plans: [{ text: "ours" }] });
});

it("checks each event's receipt when a queued send has a thread but no accepted turn", async () => {
  const { service, storage, config } = setup();
  storage.update_operation(operation_id, { turn_id: null, status: "queued", phase: "queued" });
  storage.run("UPDATE tracked_turns SET process_generation = 7 WHERE turn_id = ?", [turn_id]);
  const now = now_iso();
  storage.upsert_tracked_turn({
    turn_id: "revoked", thread_id, project_id: "revoked-project", project_path: "/old", status: "completed",
    started_at: now, updated_at: now,
  });
  const event = (turnId: string | null, process_generation = 7) => storage.record_app_server_event(
    "inbound", { method: "event", params: { threadId: thread_id, turnId } }, now, { process_generation },
  );
  event(turn_id);
  for (let i = 0; i < 50; i++) event("revoked");
  event("untracked");
  event(null);
  event(turn_id, 8);
  const read = () => service.call("codex_get_operation_status", { operation_id, include_events: true });
  expect(await read()).toMatchObject({
    status: "queued", events: [{ threadId: thread_id, turnId: turn_id, processGeneration: 7 }],
  });
  config.bound_projects = null;
  expect((await read()).events).toHaveLength(50);
});
