import { appendFile, mkdir, open, rename, writeFile, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { SearchResponseSchema } from "../src/contracts/search.contract.js";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { SearchService } from "../src/services/search-service.js";
import { createTempDirectory, removeRepoFixture } from "./fixtures/repo-fixture.js";

const file_path = "events.log";
const fileOptions = { file_path, mode: "literal" as const };
const jsonl = { ...fileOptions, format: "jsonl" as const, select: ["id"] };
let root: string;
let path: string;
let search: SearchService;

beforeEach(async ({ onTestFinished }) => {
  root = await createTempDirectory("bridge-search-");
  onTestFinished(() => removeRepoFixture(root));
  path = join(root, file_path);
  search = new SearchService(new PathSandbox(root));
});

describe("streaming repo_search", () => {
  test("limits context to the range, replays it across pages, and preserves CRLF and split UTF-8", async () => {
    // The first CR ends one read; the character 雪 spans the next boundary.
    const before = "x".repeat(65_535);
    const prefix = "y".repeat(65_534);
    await writeFile(path, [before, prefix + "雪 one", "context", "雪 two", "excluded"].join("\r\n"));
    const query = { file_path, start_line: 2, end_line: 4, mode: "regex" as const, query: "雪 (one|two)$", context_lines: 1, max_results: 1 };
    const first = await search.search(query);
    expect(first).toMatchObject({ truncated: true, results: [
      { line: 2, column: prefix.length + 1, text: prefix + "雪 one", before: [], after: ["context"] }
    ] });
    const second = await search.search({ ...query, cursor: first.next_cursor });
    expect(second).toMatchObject({ matched_count: 2, truncated: false, results: [
      { line: 4, before: ["context"], text: "雪 two", after: [] }
    ] });
    expect(second.next_cursor).toBeUndefined();
    await expect(search.search({ ...query, cursor: first.next_cursor, query: "new" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  test("pages by serialized UTF-8 bytes and retains a late match in a long line without splitting characters", async () => {
    await writeFile(path, '雪"\\\t'.repeat(50_000) + "needle\nneedle 2\nneedle 3\n");
    const query = { ...fileOptions, query: "Needle", max_bytes: 180 };
    const pages = [];
    let cursor: string | undefined;
    do {
      const page = await search.search({ ...query, cursor });
      expect(Buffer.byteLength(JSON.stringify(page.results))).toBeLessThanOrEqual(query.max_bytes);
      expect(JSON.stringify(page.results)).not.toContain("�");
      pages.push(...page.results);
      cursor = page.truncated ? page.next_cursor : undefined;
    } while (cursor && pages.length < 4);
    expect(pages).toMatchObject([
      { line: 1, text_truncated: true, text: expect.stringContaining("needle") }, { line: 2 }, { line: 3 }
    ]);
    await expect(search.search({ ...query, max_bytes: 10 })).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
  });

  test("seeks past previously scanned bytes and stops at end_line rather than reading the whole file", async ({ onTestFinished }) => {
    const chunk = "ordinary log row\n".repeat(40_000);
    await writeFile(path, chunk + "hit one\nhit two\n" + chunk);
    const handle = await open(path, "r");
    const prototype = Object.getPrototypeOf(handle) as FileHandle;
    await handle.close();
    const read = vi.spyOn(prototype, "read");
    onTestFinished(() => read.mockRestore());
    const query = { ...fileOptions, query: "hit", max_results: 1, end_line: 40_002 };
    const first = await search.search(query);
    expect(first).toMatchObject({ truncated: true, results: [{ line: 40_001 }] });
    read.mockClear();
    const last = await search.search({ ...query, cursor: first.next_cursor });
    expect(last).toMatchObject({ truncated: false, results: [{ line: 40_002 }] });
    const reads = await Promise.all(read.mock.results.map(result => result.value));
    expect(reads.reduce((sum, chunk) => sum + chunk.bytesRead, 0)).toBeLessThan(100_000);
  });

  test("filters and projects only selected decoded scalars from multi-block session records via MCP", async () => {
    const record = (time: string, exit: number) => JSON.stringify({
      time, type: "result", payload: { exit, output: "large".repeat(200_000), calls: [{ id: "call-7" }] }
    });
    await writeFile(path, [record("10:12", 1), record("11:12", 0), record("11:52", 1), record("12:01", 1)].join("\n"));
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "repo", display_name: "Repo", root }] });
    const response = await invokeTool("repo_search", {
      repo_id: "repo", ...jsonl, filters: [
        { field: "time", op: "gte", value: "11:00" }, { field: "time", op: "lt", value: "12:00" },
        { field: "type", op: "eq", value: "result" }, { field: "payload.exit", op: "gt", value: 0 }
      ], select: ["time", "payload.exit", "payload.calls.0.id", "missing"], max_bytes: 256
    }, { registry });
    const page = SearchResponseSchema.parse(response.structuredContent);
    expect(page.results).toEqual([{ path: file_path, line: 3, fields: { time: "11:52", "payload.exit": 1, "payload.calls.0.id": "call-7" } }]);
    expect(JSON.stringify(response)).not.toContain("large");
    await expect(search.search({ ...jsonl, select: ["payload.output"] })).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
  });

  test("retries a partial final JSONL record, polls through EOF, and distinguishes invalid data from no matches", async () => {
    await writeFile(path, '{"id":1}\n{"id":');
    const first = await search.search(jsonl);
    expect(first).toMatchObject({ results: [{ fields: { id: 1 } }], warnings: [expect.stringContaining("Incomplete")] });
    await appendFile(path, "2}\n");
    const next = await search.search({ ...jsonl, cursor: first.next_cursor });
    expect(next).toMatchObject({ matched_count: 2, results: [{ line: 2, fields: { id: 2 } }], warnings: [], truncated: false });
    const empty = await search.search({ ...jsonl, cursor: next.next_cursor });
    expect(empty).toMatchObject({ returned_count: 0, truncated: false, next_cursor: expect.any(String), warnings: [] });
    await appendFile(path, '{"id":3}');
    const last = await search.search({ ...jsonl, cursor: empty.next_cursor });
    expect(last).toMatchObject({ results: [{ line: 3, fields: { id: 3 } }] });
    await appendFile(path, '\n{"id":4}\n');
    const more = await search.search({ ...jsonl, cursor: last.next_cursor });
    expect(more).toMatchObject({ results: [{ line: 4, fields: { id: 4 } }] });
    await appendFile(path, "bad JSON\n");
    await expect(search.search({ ...jsonl, cursor: more.next_cursor })).rejects.toMatchObject({
      code: "VALIDATION_ERROR", message: "Invalid JSON at line 5."
    });
  });

  test("paginates large structured records by serialized projection bytes without dropping a row", async () => {
    const ids = ["first-雪", "second-雪", "third-雪"];
    await writeFile(path, ids.map(id => JSON.stringify({ id, large: "a".repeat(265_000) })).join("\n"));
    const max_bytes = 80;
    let cursor: string | undefined;
    for (const [i, id] of ids.entries()) {
      const page = await search.search({ ...jsonl, cursor, max_bytes });
      expect(page.results).toEqual([{ path: file_path, line: i + 1, fields: { id } }]);
      expect(Buffer.byteLength(JSON.stringify(page.results))).toBeLessThanOrEqual(max_bytes);
      expect(page.truncated).toBe(i < ids.length - 1);
      cursor = page.next_cursor;
    }
  });

  test("rechecks an extended text line, including split UTF-8, without duplicating newline-only appends", async () => {
    const word = Buffer.from("雪");
    await writeFile(path, Buffer.concat([Buffer.from("previous\nmatch "), word.subarray(0, 1)]));
    const query = { ...fileOptions, query: "match 雪", context_lines: 1 };
    const first = await search.search(query);
    expect(first.results).toEqual([]);
    await appendFile(path, word.subarray(1));
    const next = await search.search({ ...query, cursor: first.next_cursor });
    expect(next).toMatchObject({ results: [{ line: 2, text: "match 雪", before: ["previous"] }] });
    await appendFile(path, "\r\nmatch 雪 again\n");
    expect(await search.search({ ...query, cursor: next.next_cursor })).toMatchObject({
      results: [{ line: 3, text: "match 雪 again", before: ["match 雪"] }]
    });
  });

  test.each(["shrink", "replace", "regrow"])("rejects an old checkpoint after %s with restart diagnostics", async (change) => {
    await writeFile(path, "first\nsecond\n");
    const { next_cursor } = await search.search(fileOptions);
    if (change === "replace") await rename(path, path + ".old");
    await writeFile(path, change === "replace" ? "first\nsecond\n" : change === "shrink" ? "" : "new content replacing the prefix\n");
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "repo", display_name: "Repo", root }] });
    const response = await invokeTool("repo_search", { repo_id: "repo", file_path, cursor: next_cursor }, { registry });
    expect(response).toMatchObject({
      isError: true, structuredContent: { error: { diagnostics: { reason: "FILE_CHANGED" }, message: expect.stringContaining("Restart") } }
    });
  });

  test("protects credentials in text, context and decoded fields, including across cursor and key boundaries", async () => {
    const value = "confidential-value";
    await writeFile(path, ["before", "-----BEGIN PRIVATE KEY-----", value, "-----END PRIVATE KEY-----", "hit", "token=" + value].join("\n"));
    const first = await search.search({ ...fileOptions, max_results: 2 });
    const second = await search.search({ ...fileOptions, max_results: 2, cursor: first.next_cursor });
    expect(second).toMatchObject({ results: [{ line: 3, text: "[REDACTED_SECRET]" }, { line: 4 }] });
    const context = await search.search({ ...fileOptions, query: "hit", context_lines: 3 });
    expect(JSON.stringify([first, second, context])).not.toContain(value);
    await writeFile(path, '{"tok\\u0065n":"' + value + '","nested":{"password":"' + value + '"},"id":1}\n');
    const fields = await search.search({ ...jsonl, select: ["token", "nested.password"] });
    expect(fields).toMatchObject({ results: [{ fields: { token: "[REDACTED_SECRET]", "nested.password": "[REDACTED_SECRET]" } }] });
    expect((await search.search({ ...jsonl, filters: [{ field: "token", op: "eq", value }] })).returned_count).toBe(0);
  });

  test("rebuilds redaction state when a v3 seek point cannot be authenticated", async () => {
    await writeFile(path, "-----BEGIN PRIVATE KEY-----\nconfidential-value\n-----END PRIVATE KEY-----\n");
    const options = { ...fileOptions, max_results: 1 };
    const { next_cursor } = await search.search(options);
    const [version, body, mac] = next_cursor!.split(":");
    const checkpoint = JSON.parse(Buffer.from(body, "base64url").toString());
    checkpoint.pending.position.point.insideKey = false;
    const cursor = [version, Buffer.from(JSON.stringify(checkpoint)).toString("base64url"), mac].join(":");
    expect(await search.search({ ...options, cursor })).toMatchObject({
      results: [{ line: 2, text: "[REDACTED_SECRET]" }]
    });
  });

  test("honors repository and whole-template policy even outside the selected lines", async () => {
    await mkdir(join(root, "vendor", ".git"), { recursive: true });
    await mkdir(join(root, "dist"));
    for (const file of [".env", ".env.example", "vendor/data", "dist/data", "binary.bin"]) {
      await writeFile(join(root, file), file.endsWith(".bin") ? "ok\0" : "public\ntoken=confidential-value\n");
    }
    for (const [file, code] of [
      [".env", "SECRET_CANDIDATE_BLOCKED"], [".env.example", "SECRET_CANDIDATE_BLOCKED"],
      ["vendor/data", "UNSUPPORTED_FILE_TYPE"], ["dist/data", "DEFAULT_EXCLUDE_BLOCKED"], ["binary.bin", "BINARY_FILE_REJECTED"]
    ]) {
      await expect(search.search({ file_path: file, mode: "literal", end_line: 1 })).rejects.toMatchObject({ code });
    }
  });

  test("uses the same projection for a bounded JSON document and line-oriented CSV, never auto-parses text", async () => {
    await writeFile(path, '{\n "calls": [{"id":"A"}]\n}');
    expect(await search.search({ ...fileOptions, format: "json", select: ["calls.0.id"] })).toMatchObject({
      results: [{ fields: { "calls.0.id": "A" } }]
    });
    await writeFile(path, 'id,operation,token\r\n1,"say ""hi"", now",sensitive\r\n2,ignored,another\r\n');
    const csv = { ...fileOptions, format: "csv" as const, select: ["id", "operation", "token"] };
    expect(await search.search({ ...csv, filters: [{ field: "operation", op: "contains", value: "now" }] })).toMatchObject({
      results: [{ line: 2, fields: { id: "1", operation: 'say "hi", now', token: "[REDACTED_SECRET]" } }]
    });
    await writeFile(path, 'id,operation\n1,"missing quote\n');
    await expect(search.search(csv)).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect((await search.search({ ...fileOptions, query: "quote" })).returned_count).toBe(1);
  });

  test("repo_search rejects unsafe paths and incompatible structured inputs at the handler boundary", async () => {
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "repo", display_name: "Repo", root }] });
    for (const input of [{ file_path: "../a" }, { ...jsonl, query: "x" }]) {
      const response = await invokeTool("repo_search", { repo_id: "repo", ...input }, { registry });
      expect(response).toMatchObject({ isError: true, structuredContent: { error: { code: "VALIDATION_ERROR" } } });
    }
  });

  test("fails explicitly on oversized records and rejects invalid regex or unreadable targets", async () => {
    await writeFile(path, "x".repeat(4 * 1024 * 1024 + 1));
    await expect(search.search(fileOptions)).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
    await expect(search.search({ query: "x", mode: "literal" })).resolves.toMatchObject({ warnings: [expect.stringContaining("oversized")] });
    await expect(search.search({ file_path, mode: "regex", query: "x(?=y)" })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(search.search({ file_path: "missing", mode: "literal" })).rejects.toMatchObject({ code: "ENOENT" });
  });
});
