import { expect, it, onTestFinished } from "vitest";
import type { Payload } from "../src/common.js";
import { ServerConfig } from "../src/config.js";
import {
  COMMAND_APPROVAL_METHOD, LEGACY_TOOL_USER_INPUT_METHOD, MCP_ELICITATION_METHOD,
  PendingInteractionManager, PERMISSIONS_APPROVAL_METHOD, TOOL_USER_INPUT_METHOD,
} from "../src/pending_interactions.js";
import { ToolService } from "../src/tools.js";
import { CentralWorker } from "../src/worker.js";
import { service_fixture } from "./service_fixture.js";
import { interaction_events } from "./storage_fixture.js";

const tool = "codex_answer_pending_interaction";
const marker = "private answer not for persistence";
const request = { app_server_request_id: 1, process_generation: 1, timeout_seconds: 10 };

it.each([
  [TOOL_USER_INPUT_METHOD, "isSecret"],
  [LEGACY_TOOL_USER_INPUT_METHOD, "is_secret"],
])("refuses durable %s secret answers in both normal and raw form", async (method, flag) => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const manager = new PendingInteractionManager(storage);
  const { interaction_id } = manager.create({
    ...request, method, params: { questions: [{ id: "q", [flag]: true }] },
  });
  for (const args of [
    { answers: { q: [marker] } }, { raw_response: { answers: { q: { answers: [marker] } } } },
    { raw_response: { unexpected: marker } }, { raw_response: {}, answers: { q: marker } },
  ]) {
    const result = await service.call(tool, { interaction_id, ...args });
    expect(result.error).toMatchObject({ code: "INVALID_ARGUMENT", message: expect.stringMatching(/sensitive.*queue/i) });
    expect(JSON.stringify(result)).not.toContain(marker);
  }
  expect(storage.list_worker_commands()).toEqual([]);
  expect(storage.get_pending_interaction(interaction_id)).toMatchObject({ status: "pending", response_json: null });
});

it.each([
  [MCP_ELICITATION_METHOD, { action: "accept", content: { data: [{ api_key: marker }] } }],
  [MCP_ELICITATION_METHOD, { raw_response: { action: "accept", content: { nested: { authorization: marker } } } }],
  [PERMISSIONS_APPROVAL_METHOD, { permissions: { nested: { password: marker } } }],
  [COMMAND_APPROVAL_METHOD, { decision_payload: { accept: { inner: { token: marker } } } }],
  [TOOL_USER_INPUT_METHOD, { answers: { q: { secret: marker } } }],
] as [string, Payload][])("never stores nested sensitive fields from %s", async (method, args) => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const { interaction_id } = new PendingInteractionManager(storage).create({
    ...request, method, params: { questions: [{ id: "q" }] },
  });
  const result = await service.call(tool, { interaction_id, ...args });
  expect(result.error?.code).toBe("INVALID_ARGUMENT");
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(storage.list_worker_commands()).toEqual([]);
});

it("does not queue answers it cannot classify, but delegates a missing ID-only lookup to the worker", async () => {
  const { service, storage } = service_fixture({ execution_mode: "client" });
  const interaction_id = "unknown";
  const result = await service.call(tool, { interaction_id, answers: { q: marker } });
  expect(result.error?.code).toBe("CODEX_PENDING_INTERACTION_NOT_FOUND");
  expect(JSON.stringify(result)).not.toContain(marker);
  expect(storage.list_worker_commands()).toHaveLength(0);
  expect(await service.call(tool, { interaction_id })).toMatchObject({ status: "queued" });
});

it("queues only the validated reply and still delivers ordinary input, approvals, permissions and elicitation", async () => {
  const { service, config, storage } = service_fixture({ execution_mode: "client" });
  const runtime = new ToolService(new ServerConfig({ ...config, execution_mode: "worker" }));
  onTestFinished(() => runtime.close());
  const app = await runtime.app();
  const worker = new CentralWorker(runtime);
  const replies: [string, Payload, Payload][] = [
    [TOOL_USER_INPUT_METHOD, { answers: { q: "yes" } }, { answers: { q: { answers: ["yes"] } } }],
    [TOOL_USER_INPUT_METHOD, { raw_response: { answers: { q: { answers: ["a", "b"] } }, ignored: marker } },
      { answers: { q: { answers: ["a", "b"] } } }],
    [COMMAND_APPROVAL_METHOD, { decision: "decline", answers: { unrelated: marker } }, { decision: "decline" }],
    [PERMISSIONS_APPROVAL_METHOD, { permissions: {}, strict_auto_review: true }, { permissions: {}, strictAutoReview: true, scope: "turn" }],
    [MCP_ELICITATION_METHOD, { action: "accept", content: { q: "yes" } }, { action: "accept", content: { q: "yes" }, _meta: null }],
  ];
  for (const [method, args, expected] of replies) {
    const { interaction_id } = app.interactions.create({
      ...request, method, params: { questions: [{ id: "q" }] }, process_generation: app.process_generation,
    });
    const { commandId } = await service.call(tool, { interaction_id, ...args, ignored: marker });
    expect(storage.get_worker_command(commandId)!.request_json).not.toContain(marker);
    await worker.process_worker_commands();
    expect(storage.get_worker_command(commandId)).toMatchObject({ status: "completed" });
    expect(await app.interactions.wait_for_response(interaction_id, request)).toEqual(expected);
  }
});

it("keeps a secret answer in memory only when the owning runtime handles it directly", async () => {
  const { service, storage } = service_fixture({ execution_mode: "inline" });
  const app = await service.app();
  const { interaction_id } = app.interactions.create({
    ...request, method: TOOL_USER_INPUT_METHOD, process_generation: app.process_generation,
    params: { questions: [{ id: "q", isSecret: true }] },
  });
  const raw_response = { answers: { q: { answers: [marker] } } };
  const result = await service.call(tool, { interaction_id, raw_response });
  expect(result).toMatchObject({ answered: true, responseRedacted: true });
  expect(await app.interactions.wait_for_response(interaction_id, request)).toEqual(raw_response);
  expect(storage.list_worker_commands()).toEqual([]);
  expect(JSON.stringify([result, storage.get_pending_interaction(interaction_id),
    interaction_events(storage, interaction_id)])).not.toContain(marker);
});
