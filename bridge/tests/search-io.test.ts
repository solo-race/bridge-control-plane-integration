import { appendFile, open, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import * as hashes from "../src/runtime/sha256.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { SearchService } from "../src/services/search-service.js";
import { createTempDirectory, removeRepoFixture } from "./fixtures/repo-fixture.js";

const file_path = "events.log";
const options = { file_path, mode: "literal" as const };

async function setup(text: string) {
  const root = await createTempDirectory("bridge-search-io-");
  onTestFinished(() => removeRepoFixture(root));
  const path = join(root, file_path);
  await writeFile(path, text);
  const handle = await open(path, "r");
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const read = vi.spyOn(prototype, "read");
  onTestFinished(() => read.mockRestore());
  const bytesRead = async () => (await Promise.all(read.mock.results.map(result => result.value)))
    .reduce((sum, chunk) => sum + chunk.bytesRead, 0);
  return { path, read, bytesRead, service: new SearchService(new PathSandbox(root)) };
}

test("repository search classifies and scans through one handle without rereading the prefix", async () => {
  const text = "a".repeat(4095) + "雪 needle\n" + "b".repeat(70_000);
  const { service, read, bytesRead } = await setup(text);
  const page = await service.search({ query: "雪 needle", mode: "literal" });
  expect(page.results).toMatchObject([{ line: 1, column: 4096 }]);
  expect(new Set(read.mock.contexts).size).toBe(1);
  expect(await bytesRead()).toBe(Buffer.byteLength(text));
});

test.each([100, 4094, 8190, 65_600])("verifies each anchor once per poll and reuses the prefix on growth (%i bytes)", async size => {
  const { path, service, read, bytesRead } = await setup("x".repeat(size - 1) + "\n");
  const query = { ...options, query: "match" };
  const first = await service.search(query);
  expect(await bytesRead()).toBe(size);
  read.mockClear();
  const hash = vi.spyOn(hashes, "sha256");
  onTestFinished(() => hash.mockRestore());
  const empty = await service.search({ ...query, cursor: first.next_cursor });
  expect(empty.results).toEqual([]);
  expect(await bytesRead()).toBe(Math.min(8192, size));
  expect(hash.mock.calls.filter(([bytes]) => Buffer.isBuffer(bytes))).toHaveLength(1);

  const append = "match\n";
  await appendFile(path, append);
  read.mockClear();
  const next = await service.search({ ...query, cursor: empty.next_cursor });
  expect(next.results).toMatchObject([{ line: 2, text: "match" }]);
  expect(await bytesRead()).toBe(Math.min(8192, size) + append.length);
  const poll = await service.search({ ...query, cursor: next.next_cursor });
  expect(poll.results).toEqual([]);
});

test("growth with a changed old tail fails even when the prefix is identical", async () => {
  const prefix = "x".repeat(10_000);
  const { path, service } = await setup(prefix + "old\n");
  const first = await service.search(options);
  await writeFile(path, prefix + "new\nmore\n");
  await expect(service.search({ ...options, cursor: first.next_cursor })).rejects.toMatchObject({
    diagnostics: { reason: "FILE_CHANGED" }
  });
});

const csv = { ...options, format: "csv" as const, select: ["id"], max_results: 1 };

test("reads a 4 MiB CSV header once and consumes buffered rows before seeking on the next page", async () => {
  const text = "id," + "x".repeat(4 * 1024 * 1024 - 4) + "\r\n1,a\r\n2,b\r\n";
  const { service, bytesRead } = await setup(text);
  const first = await service.search(csv);
  expect(first).toMatchObject({ truncated: true, results: [{ line: 2, fields: { id: "1" } }] });
  expect(await bytesRead()).toBe(Buffer.byteLength(text));
  const second = await service.search({ ...csv, cursor: first.next_cursor });
  expect(second).toMatchObject({ truncated: false, matched_count: 2, results: [{ line: 3, fields: { id: "2" } }] });
});

test.each(["id", "id,name\r\n"])("can poll a header-only CSV after %j without treating the header as data", async header => {
  const { service, path } = await setup(header);
  const first = await service.search(csv);
  expect(first).toMatchObject({ results: [], next_cursor: expect.any(String) });
  await appendFile(path, (header === "id" ? ",name\r\n" : "") + "1,a\r\n");
  const next = await service.search({ ...csv, cursor: first.next_cursor });
  expect(next).toMatchObject({ matched_count: 1, results: [{ line: 2, fields: { id: "1" } }] });
  const limited = await service.search({ ...csv, end_line: 1 });
  expect(limited.results).toEqual([]);
  expect(limited.next_cursor).toBeUndefined();
});
