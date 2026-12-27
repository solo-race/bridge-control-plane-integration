import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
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
