import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import { RootRegistry } from "../src/services/root-registry.js";
import type { ReadManyResult } from "../src/services/read-many-service.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

async function createContext() {
  const fixture = await createRepoFixture();
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: fixture.root }],
    limits: { max_files: 3, max_bytes_per_file: 128_000, max_total_bytes: 750_000 }
  });
  return { fixture, context: { registry } };
}

describe("repo_read_many", () => {
  test("rejects calls without paths or include globs", async () => {
    const { context } = await createContext();

    const result = await invokeTool("repo_read_many", { repo_id: "fixture" }, context);

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      ok: false,
      error: {
        code: "VALIDATION_ERROR",
        message: "repo_read_many requires paths or include_globs.",
        retryable: false
      }
    });
  });

  test("reads explicit files and reports policy-blocked files as skipped", async () => {
    const { context } = await createContext();

    const result = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", ".env", "binary.bin"]
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["src/app.ts"]);
    expect(result.skipped).toEqual([
      { path: ".env", reason: "SECRET_CANDIDATE_BLOCKED" },
      { path: "binary.bin", reason: "BINARY_FILE_REJECTED" }
    ]);
    expect(result.matched_count).toBe(3);
    expect(result.returned_count).toBe(1);
  });

  test("supports include and exclude globs", async () => {
    const { context } = await createContext();

    const result = await callReadMany({
      repo_id: "fixture",
      include_globs: ["src/**/*.controller.ts"],
      exclude_globs: ["src/admin.*"]
    }, context);

    expect(result.files.map((file) => file.path)).toEqual(["src/users.controller.ts"]);
    expect(result.skipped).toEqual([]);
  });

  test("paginates explicit paths first, then sorted glob matches without duplicates", async () => {
    const { context } = await createContext();
    const input = {
      repo_id: "fixture",
      paths: ["src/users.controller.ts", "src/app.ts"],
      include_globs: ["src/controllers.ts", "src/*.ts"],
      max_files: 2
    };
    const first = await callReadMany(input, context);
    expect(first.files.map((file) => file.path)).toEqual(input.paths);
    expect(first).toMatchObject({ matched_count: 4, next_cursor: "2" });
    const second = await callReadMany({ ...input, cursor: first.next_cursor }, context);
    expect(second.files.map((file) => file.path)).toEqual(["src/admin.controller.ts", "src/controllers.ts"]);
    expect(second.truncated).toBe(false);
  });

  test("enforces max_files with a resumable cursor", async () => {
    const { context } = await createContext();

    const first = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", "src/controllers.ts", "src/admin.controller.ts"],
      max_files: 2
    }, context);

    expect(first.files.map((file) => file.path)).toEqual(["src/app.ts", "src/controllers.ts"]);
    expect(first.truncated).toBe(true);
    expect(first.next_cursor).toBe("2");

    const second = await callReadMany({
      repo_id: "fixture",
      paths: ["src/app.ts", "src/controllers.ts", "src/admin.controller.ts"],
      max_files: 2,
      cursor: first.next_cursor
    }, context);

    expect(second.files.map((file) => file.path)).toEqual(["src/admin.controller.ts"]);
    expect(second.truncated).toBe(false);
    expect(second.next_cursor).toBeUndefined();
  });

  test("resumes at the first file that fits an empty page but not the current page", async () => {
    const { fixture, context } = await createContext();
    await Promise.all([
      writeFile(join(fixture.root, "first.txt"), "abcd"),
      writeFile(join(fixture.root, "second.txt"), "1234"),
      writeFile(join(fixture.root, "after.txt"), "!")
    ]);
    const input = {
      repo_id: "fixture",
      paths: ["first.txt", "second.txt", "after.txt"],
      max_total_bytes: 5
    };

    const first = await callReadMany(input, context);
    expect(first.files.map((file) => file.path)).toEqual(["first.txt"]);
    expect(first.skipped).toEqual([]);
    expect(first).toMatchObject({ truncated: true, next_cursor: "1" });

    const second = await callReadMany({ ...input, cursor: first.next_cursor }, context);
    expect(second.files.map((file) => file.path)).toEqual(["second.txt", "after.txt"]);
    expect(second.skipped).toEqual([]);
    expect(second.truncated).toBe(false);
    expect(second.next_cursor).toBeUndefined();
  });

  test("skips a file too large for an empty page and advances past it", async () => {
    const { fixture, context } = await createContext();
    await Promise.all([
      writeFile(join(fixture.root, "large.txt"), "123456"),
      writeFile(join(fixture.root, "small.txt"), "!")
    ]);
    const input = {
      repo_id: "fixture",
      paths: ["large.txt", "small.txt"],
      max_total_bytes: 5,
      max_files: 1
    };

    const first = await callReadMany(input, context);
    expect(first.files).toEqual([]);
    expect(first.skipped).toEqual([{ path: "large.txt", reason: "MAX_TOTAL_BYTES_EXCEEDED" }]);
    expect(first).toMatchObject({ truncated: true, next_cursor: "1" });

    const second = await callReadMany({ ...input, cursor: first.next_cursor }, context);
    expect(second.files.map((file) => file.path)).toEqual(["small.txt"]);
    expect(second.skipped).toEqual([]);
    expect(second.truncated).toBe(false);
    expect(second.next_cursor).toBeUndefined();
  });
});

async function callReadMany(
  input: unknown,
  context: Awaited<ReturnType<typeof createContext>>["context"]
): Promise<ReadManyResult> {
  const result = await invokeTool("repo_read_many", input, context);
  expect(result.isError).not.toBe(true);
  return result.structuredContent as ReadManyResult;
}
