import { execFileSync } from "node:child_process";
import { lstat, mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { assertWorktreePaths } from "../src/services/git-operation-safety.js";
import { assertRealPathWithinRoot, checkParents, PathSandbox, validateRepoPath } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { createTempDirectory, removeRepoFixture } from "./fixtures/repo-fixture.js";

vi.mock("node:fs/promises", { spy: true });

describe("PathSandbox", () => {
  test("rejects absolute Windows paths before separator normalization", () => {
    for (const path of ["C:\\Windows\\file", "\\\\server\\share\\file", "\\rooted", "\\\\?\\C:\\file"]) {
      expect(() => validateRepoPath(path)).toThrow(expect.objectContaining({ code: "ABSOLUTE_PATH_REJECTED" }));
    }
    expect(validateRepoPath("docs\\nested\\file")).toBe("docs/nested/file");
  });

  test("blocks Windows aliases and streams without rejecting valid POSIX names", () => {
    const paths = ["docs/.env ", "docs/.git./config", "docs/note.md:stream", "docs/AUX.txt", "C:relative"];
    if (process.platform !== "win32") {
      for (const path of paths) expect(validateRepoPath(path)).toBe(path);
    }
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      for (const path of paths) {
        expect(() => validateRepoPath(path)).toThrow(expect.objectContaining({ code: "VALIDATION_ERROR" }));
      }
      expect(validateRepoPath("./docs/.env.example")).toBe("docs/.env.example");
      expect(validateRepoPath(".")).toBe(".");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  test.runIf(process.platform === "win32")("accepts a real 8.3 root but not a short alias inside a write path", async ({ onTestFinished }) => {
    const root = await createTempDirectory("repo-reader-long-name-");
    onTestFinished(() => removeRepoFixture(root));
    const shortPath = (cwd: string) => execFileSync("cmd.exe", ["/d", "/c", "for %I in (.) do @echo %~fsI"], {
      cwd, encoding: "utf8"
    }).trim();
    const shortRoot = shortPath(root);
    expect(shortRoot).toMatch(/~\d/);
    expect(shortRoot).not.toBe(root);
    expect(await realpath(shortRoot)).toBe(root);
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "one", display_name: "One", root: shortRoot }] });
    expect(registry.get("one").root).toBe(root);

    const parent = "long directory name";
    const path = `${parent}/note.txt`;
    await expect(checkParents(shortRoot, path, "create")).resolves.toBe(root);
    await writeFile(join(root, path), "notes");
    await expect(new PathSandbox(shortRoot).resolve(path)).resolves.toMatchObject({ absolutePath: join(root, path) });
    const shortParent = basename(shortPath(join(root, parent)));
    expect(shortParent).not.toBe(parent);
    await expect(checkParents(shortRoot, `${shortParent}/note.txt`, "existing"))
      .rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
  });

  test("rejects redirected parents and a replacement of the root or its ancestor", async ({ onTestFinished }) => {
    const dir = await createTempDirectory("repo-reader-");
    onTestFinished(() => removeRepoFixture(dir));
    const root = join(dir, "approved");
    const outside = join(dir, "outside");
    const type = process.platform === "win32" ? "junction" : "dir";
    const rejected = { code: "SYMLINK_ESCAPE_REJECTED" };
    await mkdir(root);
    await mkdir(join(outside, "repo"), { recursive: true });
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(outside, join(root, "redirect"), type);
    const sandbox = new PathSandbox(root);
    await expect(sandbox.resolve("redirect/secret.txt")).rejects.toMatchObject(rejected);
    await expect(checkParents(root, "redirect/new/file.txt", "create")).rejects.toMatchObject(rejected);
    await expect(lstat(join(outside, "new"))).rejects.toMatchObject({ code: "ENOENT" });

    await rename(root, join(dir, "original"));
    await symlink(outside, root, type);
    await expect(sandbox.resolve("secret.txt")).rejects.toMatchObject(rejected);
    await expect(assertRealPathWithinRoot(root, join(root, "secret.txt"))).rejects.toMatchObject(rejected);
    await expect(checkParents(root, "new.txt", "create")).rejects.toMatchObject(rejected);
    await expect(checkParents(join(root, "repo"), "new.txt", "create")).rejects.toMatchObject(rejected);
  });

  test("a batched check visits each shared ancestor once and a new check sees a replaced directory", async ({ onTestFinished }) => {
    const root = await createTempDirectory("repo-reader-batch-");
    onTestFinished(() => removeRepoFixture(root));
    const shared = "tree/a/b/c/d/e";
    const leaves = Array.from({ length: 24 }, (_, i) => `${shared}/leaf${i}`);
    for (const dir of leaves) await mkdir(join(root, dir), { recursive: true });
    const paths = leaves.flatMap(dir => Array.from({ length: 4 }, (_, i) => `${dir}/file${i}.txt`));
    vi.mocked(lstat).mockClear();
    vi.mocked(realpath).mockClear();

    await expect(assertWorktreePaths(root, paths)).resolves.toBe(root);
    const uniqueAncestors = shared.split("/").length + leaves.length;
    expect(lstat).toHaveBeenCalledTimes(2 * uniqueAncestors);
    expect(realpath).toHaveBeenCalledTimes(1 + uniqueAncestors);

    await rename(join(root, "tree"), join(root, "original"));
    await symlink(join(root, "original"), join(root, "tree"), process.platform === "win32" ? "junction" : "dir");
    await expect(assertWorktreePaths(root, paths)).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED", diagnostics: { opaque_parent: "tree" }
    });
  });

  test("rejects absolute model-supplied paths", async () => {
    const root = await createTempDirectory("repo-reader-");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("/etc/passwd")).rejects.toMatchObject({
      code: "ABSOLUTE_PATH_REJECTED"
    });
  });

  test("rejects path traversal", async () => {
    const root = await createTempDirectory("repo-reader-");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("../outside.txt")).rejects.toMatchObject({
      code: "PATH_TRAVERSAL_REJECTED"
    });
  });

  test("treats names beginning with two dots as ordinary in-repository entries", async () => {
    const root = await createTempDirectory("repo-reader-");
    const repoPath = "..notes.txt";
    await writeFile(join(root, repoPath), "notes");
    await expect(new PathSandbox(root).resolve(repoPath)).resolves.toMatchObject({ repoPath });
  });

  test("rejects symlink escapes", async () => {
    const root = await createTempDirectory("repo-reader-");
    const outside = await createTempDirectory("repo-reader-outside-");
    await writeFile(join(outside, "secret.txt"), "secret");
    await symlink(join(outside, "secret.txt"), join(root, "linked-secret.txt"));

    const sandbox = new PathSandbox(root);

    await expect(sandbox.resolve("linked-secret.txt")).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("detects nested repositories without treating them as normal files", async () => {
    const root = await createTempDirectory("repo-reader-");
    await mkdir(join(root, "vendor", "lib", ".git"), { recursive: true });

    const sandbox = new PathSandbox(root);
    const result = await sandbox.classifyBoundary("vendor/lib");

    expect(result).toEqual({ kind: "nested_repo", path: "vendor/lib" });
  });

  test("does not mistake filesystem errors for an absent .git marker", async ({ onTestFinished }) => {
    const root = await createTempDirectory("repo-reader-");
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    await writeFile(join(root, "file.txt"), "");
    const sandbox = new PathSandbox(root);

    await expect(sandbox.classifyBoundary("file.txt")).resolves.toEqual({ kind: "normal", path: "file.txt" });
    if (process.platform !== "win32") {
      await symlink("loop", join(root, "loop"), "dir");
      await expect(sandbox.classifyBoundary("loop")).rejects.toMatchObject({ code: "ELOOP" });
    } else {
      // Windows does not reliably expose a symlink loop as ELOOP. Inject the
      // filesystem error so the same error-propagation contract is tested.
      const error = Object.assign(new Error("symlink loop"), { code: "ELOOP" });
      vi.mocked(lstat).mockRejectedValueOnce(error);
      await expect(sandbox.classifyBoundary("loop")).rejects.toBe(error);
      expect(lstat).toHaveBeenCalledWith(join(root, "loop", ".git"));
    }
  });
});
