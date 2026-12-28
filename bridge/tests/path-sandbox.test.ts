import { lstat, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, test, vi } from "vitest";
import { PathSandbox, validateRepoPath } from "../src/services/path-sandbox.js";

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

  test("does not mistake filesystem errors for an absent .git marker", async ({ onTestFinished }) => {
    const root = await mkdtemp(join(tmpdir(), "repo-reader-"));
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
