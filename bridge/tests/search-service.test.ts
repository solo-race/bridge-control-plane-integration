import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { SearchResponseSchema } from "../src/contracts/search.contract.js";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import * as fileClassifier from "../src/services/file-classifier.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RepoTreeService } from "../src/services/repo-tree-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { SearchService } from "../src/services/search-service.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

describe("SearchService", () => {
  test("finds literal matches with context", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "/api/users",
      mode: "literal",
      context_lines: 1
    });

    expect(result.returned_count).toBe(1);
    expect(result.results[0]).toMatchObject({
      path: "src/app.ts",
      line: 2,
      text: "  return fetch('/api/users');",
      before: ["export function rawFetch() {"],
      after: ["}"]
    });
  });

  test("skips secret candidates, default excludes, binary files, and nested repo contents", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    for (const query of ["super-secret", "ignored", "nested"]) {
      expect((await service.search({ query, mode: "literal" })).returned_count).toBe(0);
    }
  });

  test("supports regex mode", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "fetch\\('/api/users'\\)",
      mode: "regex"
    });

    expect(result.returned_count).toBe(1);
    expect(result.results[0]?.path).toBe("src/app.ts");
  });

  test("supports include and exclude globs", async () => {
    const fixture = await createRepoFixture();
    const result = await new SearchService(new PathSandbox(fixture.root)).search({
      query: "true",
      mode: "literal",
      include_globs: ["src/**/*.controller.ts"],
      exclude_globs: ["src/admin.*"]
    });

    expect(result.results.map((match) => match.path)).toEqual(["src/users.controller.ts"]);
    expect(result.matched_count).toBe(1);
    expect(result.returned_count).toBe(1);
  });

  test("paginates deterministic results with cursor", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    const options = { query: "export", mode: "literal" as const, include_globs: ["src/**/*.ts"], max_results: 2 };
    const first = await service.search(options);

    expect(first.results.map((match) => match.path)).toEqual(["src/admin.controller.ts", "src/app.ts"]);
    expect(first.truncated).toBe(true);
    expect(first.next_cursor).toMatch(/^v3:/);
    await expect(service.search({ ...options, cursor: first.next_cursor, include_globs: ["tests/**"] }))
      .rejects.toMatchObject({ code: "VALIDATION_ERROR" });

    const second = await service.search({ ...options, cursor: first.next_cursor });

    expect(second.results.map((match) => match.path)).toEqual(["src/controllers.ts", "src/controllers.ts"]);
    expect(second.truncated).toBe(true);
    expect(second.next_cursor).toEqual(expect.any(String));
    expect(second.next_cursor).not.toBe(first.next_cursor);
  });

  const legacy = Buffer.from(JSON.stringify({ matchedCount: 2, pending: { path: "src/app.ts", line: 1 } })).toString("base64url");
  test.each(["2", "", "v2:not-json", `v2:${legacy}`])("repo_search rejects invalid cursor %j", async (cursor) => {
    const fixture = await createRepoFixture();
    const registry = await RootRegistry.fromConfig({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: fixture.root }]
    });

    const response = await invokeTool("repo_search", { repo_id: "fixture", query: "export", cursor }, { registry });

    expect(response).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "VALIDATION_ERROR", message: "Invalid search cursor." } }
    });
  });

  test("repo_search resumes an empty directory page and paginates later matches without rescanning earlier files", async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "repo-search-pagination-"));
    const classify = vi.spyOn(fileClassifier, "classifyPrefix");
    const tree = RepoTreeService.prototype.tree;
    const paginate = vi.spyOn(RepoTreeService.prototype, "tree").mockImplementation(function (this: RepoTreeService, options) {
      return tree.call(this, { ...options, page_size: 3 });
    });
    onTestFinished(async () => {
      paginate.mockRestore();
      classify.mockRestore();
      await rm(root, { recursive: true, force: true });
    });
    await Promise.all(["a-1.txt", "a-2.txt", "a-3.txt"].map((path) => writeFile(join(root, path), "unrelated\n")));
    await writeFile(join(root, "b.txt"), "needle one\ncontext\nneedle two\n");
    await writeFile(join(root, "c.txt"), "needle three\n");
    await writeFile(join(root, "d.txt"), "unrelated\n");
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "fixture", display_name: "Fixture", root }] });

    const search = async (cursor?: string) => {
      const response = await invokeTool("repo_search", {
        repo_id: "fixture", query: "needle", max_results: 1, context_lines: 1, cursor
      }, { registry });
      expect(response.isError).toBeUndefined();
      expect(response.structuredContent).toHaveProperty("warnings", []);
      return { page: SearchResponseSchema.parse(response.structuredContent), summary: response.content[0] };
    };

    const { page: first, summary } = await search();
    expect(first).toMatchObject({ results: [], returned_count: 0, truncated: true, next_cursor: expect.any(String) });
    expect(summary).toMatchObject({ text: expect.stringContaining("next_cursor") });
    expect(classify.mock.calls.map(([path]) => path)).toEqual(["a-1.txt", "a-2.txt", "a-3.txt"]);
    classify.mockClear();

    const { page: second } = await search(first.next_cursor);
    expect(second).toMatchObject({ results: [{ path: "b.txt", line: 1 }], truncated: true, next_cursor: expect.any(String) });
    const { page: third } = await search(second.next_cursor);
    expect(third).toMatchObject({ results: [{ path: "b.txt", line: 3, before: ["context"] }], truncated: true, next_cursor: expect.any(String) });
    expect(classify.mock.calls.map(([path]) => path)).toEqual(["b.txt", "b.txt", "c.txt"]);
    classify.mockClear();

    const { page: last } = await search(third.next_cursor);
    expect(last).toMatchObject({ results: [{ path: "c.txt", line: 1 }], matched_count: 3, truncated: false });
    expect(last.next_cursor).toBeUndefined();
    expect(classify.mock.calls.map(([path]) => path)).toEqual(["c.txt", "d.txt"]);
  });

  test("rejects invalid regex with a stable policy error", async () => {
    const fixture = await createRepoFixture();
    const service = new SearchService(new PathSandbox(fixture.root));

    await expect(service.search({ query: "(", mode: "regex" })).rejects.toMatchObject({
      code: "VALIDATION_ERROR"
    });
  });
});
