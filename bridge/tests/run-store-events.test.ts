import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";

const input = {
  repo_id: "fixture",
  run_id: "2026-08-28T120000Z-events",
  event_type: "queued",
  timestamp: "2026-08-28T12:00:00.000Z",
  summary: "Résumé"
} as const;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "delegation-events-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const paths = runPaths(input.run_id);
  await mkdir(join(root, paths.run_dir), { recursive: true });
  return { store: new DelegationRunStore(root), path: join(root, paths.events_path) };
}

test("event append charges the encoded line against the current file size", async () => {
  const { store, path } = await fixture();
  const event = await store.appendEvent(input);
  await expect(store.readEvents(input.run_id)).resolves.toEqual([event]);
  const limit = 4 * 1024 * 1024;
  const lineSize = (await stat(path)).size;
  await writeFile(path, Buffer.alloc(limit - lineSize, 10));

  await store.appendEvent(input);
  expect((await stat(path)).size).toBe(limit);
  await expect(store.appendEvent(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  expect((await stat(path)).size).toBe(limit);
});

test("event append refuses nonregular entries before opening them for writing", async () => {
  const { store, path } = await fixture();
  await mkdir(path);
  await expect(store.appendEvent(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  expect((await stat(path)).isDirectory()).toBe(true);
});

test("idempotent appends reject foreign or duplicate event evidence", async () => {
  const { store, path } = await fixture();
  const event = await store.appendEventIfAbsent(input);
  await expect(store.appendEventIfAbsent(input)).resolves.toEqual(event);
  for (const events of [[{ ...event, repo_id: "other" }], [{ ...event, run_id: input.run_id + "-other" }], [event, event]]) {
    await writeFile(path, events.map((item) => JSON.stringify(item)).join("\n") + "\n");
    await expect(store.appendEventIfAbsent(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  }
});
