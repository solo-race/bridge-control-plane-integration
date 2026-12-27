import { mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp } from "node:fs/promises";
import { describe, expect, test } from "vitest";
import { PathSandbox } from "../src/services/path-sandbox.js";

describe("PathSandbox", () => {
  test("rejects absolute model-supplied paths", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("/etc/passwd")).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
  });

  test("rejects path traversal", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("../outside.txt")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
  });

  test("treats names beginning with two dots as ordinary in-repository entries", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    const repoPath = "..notes.txt";
    await writeFile(join(root, repoPath), "notes");
    await expect(new PathSandbox(root).resolve(repoPath)).resolves.toMatchObject({ repoPath });
  });

  test("rejects symlink escapes", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    const outside = await mkdtemp(join(tmpdir(), "repo-reader-outside-"));
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "linked-secret.txt"));

    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("linked-secret.txt")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("detects nested repositories without treating them as normal files", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });

    const sandbox = new PathSandbox(root);
    const result = await sandbox.classifyBoundary("vendor/lib");

    expect(result).toEqual({ kind: "nested_repo", path: "vendor/lib" });
  });

  test("does not mistake filesystem errors for an absent .git marker", async () => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
    await writeFile(join(root, "file.txt"), "");
    await symlink("loop", join(root, "loop"), "dir");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.classifyBoundary("file.txt")).resolves.toEqual({ kind: "normal", path: "file.txt" });
    await expect(sandbox.classifyBoundary("loop")).rejects.toMatchObject({ code: "ELOOP" });
  });
});
