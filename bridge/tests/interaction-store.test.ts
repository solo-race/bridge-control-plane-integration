import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { AnswerDeliveryStore } from "../src/delegation/answer-delivery-store.js";
import { DelegationInteractionStore, interactionPaths } from "../src/delegation/interaction-store.js";

const runId = "2026-08-28T120000Z-interactions";
const question = {
  repo_id: "fixture",
  run_id: runId,
  turn_index: 1,
  questions: [{ question_id: "q-1", prompt: "Ready?" }],
  created_at: "2026-08-28T12:00:00.000Z"
};
const invalid = { code: "RUNNER_INTERACTION_INVALID" };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "delegation-interactions-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const path = join(root, interactionPaths(runId, 1).question_path);
  await mkdir(dirname(dirname(path)), { recursive: true });
  return { root, store: new DelegationInteractionStore(root), path };
}

test("only absent interactions are missing; empty, oversized and dangling artifacts are invalid", async () => {
  const { store, path } = await fixture();
  const read = () => store.readQuestion("fixture", runId, 1);
  expect(await read()).toBeUndefined();
  await mkdir(dirname(path));
  await writeFile(path, "");
  await expect(read()).rejects.toMatchObject(invalid);
  await writeFile(path, JSON.stringify({ schema_version: 1, ...question }) + " ".repeat(128 * 1024));
  await expect(read()).rejects.toMatchObject(invalid);
  await rm(path);
  await symlink("missing", path);
  await expect(read()).rejects.toMatchObject(invalid);
});

test("interaction artifacts reject control characters even when the supplied identity matches", async () => {
  const { store, path } = await fixture();
  await mkdir(dirname(path));
  const repo_id = "fixture\nsecond";
  await writeFile(path, JSON.stringify({ schema_version: 1, ...question, repo_id }));
  await expect(store.readQuestion(repo_id, runId, 1)).rejects.toMatchObject(invalid);
});

test("interaction reads and writes reject a redirected directory even inside the repository", async () => {
  const { root, store, path } = await fixture();
  await symlink(root, dirname(path), "dir");
  await expect(store.readQuestion("fixture", runId, 1)).rejects.toMatchObject(invalid);
  await expect(store.readReply("fixture", runId, 1)).rejects.toMatchObject(invalid);
  await expect(store.writeQuestion(question)).rejects.toMatchObject(invalid);
});

test("same question replays are idempotent, but existing questions and replies cannot be overwritten", async () => {
  const { store } = await fixture();
  const first = await store.writeQuestion(question);
  expect(await store.writeQuestion(question)).toEqual(first);
  await expect(store.writeQuestion({ ...question, questions: [{ question_id: "q-1", prompt: "Changed" }] }))
    .rejects.toMatchObject(invalid);
  const reply = {
    repo_id: question.repo_id, run_id: runId, turn_index: 1, question_sha256: first.sha256,
    answers: [{ question_id: "q-1", answer: "Yes" }]
  };
  const saved = await store.writeReply(reply);
  await expect(store.writeReply(reply)).rejects.toMatchObject({ code: "RUNNER_REPLY_ALREADY_EXISTS" });
  expect(await store.readReply("fixture", runId, 1)).toEqual(saved);
});

test("invalid interaction clocks fail before creating any artifacts", async () => {
  const { root, store: reader } = await fixture();
  const store = new DelegationInteractionStore(root, () => new Date(NaN));
  await expect(store.writeQuestion({ ...question, created_at: undefined })).rejects.toMatchObject(invalid);
  await expect(store.writeReply({
    repo_id: question.repo_id, run_id: runId, turn_index: 1, question_sha256: "a".repeat(64),
    answers: [{ question_id: "q-1", answer: "Yes" }]
  })).rejects.toMatchObject(invalid);
  await expect(store.writeSession({
    repo_id: question.repo_id, run_id: runId, provider: "codex_app_server", thread_id: "thread",
    turn_index: 1, last_consumed_reply_turn_index: null, created_at: question.created_at
  })).rejects.toMatchObject(invalid);
  expect(await reader.readQuestion("fixture", runId, 1)).toBeUndefined();
  expect(await reader.readReply("fixture", runId, 1)).toBeUndefined();
  expect(await reader.readSession("fixture", runId)).toBeUndefined();
});

test("answer delivery validates its full bounded on-disk payload and uses first-writer-wins publication", async () => {
  const { root, path } = await fixture();
  const store = new AnswerDeliveryStore(root);
  const intent = {
    repo_id: question.repo_id, run_id: runId, turn_index: 1, question_sha256: "a".repeat(64),
    operation_id: "op", thread_id: "thread", turn_id: "turn", interaction_id: "interaction",
    created_at: question.created_at
  };
  const oversized = "\u0001".repeat(1024);
  await expect(store.createIntent({
    ...intent, thread_id: oversized, operation_id: oversized, interaction_id: oversized
  })).rejects.toMatchObject(invalid);
  expect(await store.read("fixture", runId)).toBeUndefined();
  const [first, second] = await Promise.all([store.createIntent(intent), store.createIntent(intent)]);
  expect(second).toEqual(first);
  await expect(store.createIntent({ ...intent, interaction_id: "different" })).rejects.toMatchObject(invalid);
  expect(await store.read("fixture", runId)).toEqual(first);
  const file = join(dirname(dirname(path)), "runner.answer-delivery.json");
  for (const patch of [
    { extraneous: true }, { repo_id: "other" }, { turn_index: 33 }, { interaction_id: "bad\nid" },
    { worker_command_id: "" }, { state: "unknown" }, { diagnostic: "bad\rvalue" },
    { updated_at: "2025-01-01T00:00:00.000Z" }, { created_at: "bad" }
  ]) {
    await writeFile(file, JSON.stringify({ ...first, ...patch }));
    await expect(store.read("fixture", runId)).rejects.toMatchObject(invalid);
  }
});
