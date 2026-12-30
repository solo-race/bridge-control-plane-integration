import { execFile } from "node:child_process";
import { access, mkdir, readFile, rename, symlink, writeFile } from "node:fs/promises";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { CleanupService } from "../src/services/cleanup-service.js";
import { OperationsPolicy, type OperationsPolicyConfig } from "../src/services/operations-policy.js";

const execFileAsync = promisify(execFile);

describe("CleanupService", () => {
  test("dry_run cleanup reports allowed file and does not delete it", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests/result.txt"],
      dry_run: true
    });

    expect(result).toEqual({
      ok: true,
      dry_run: true,
      deleted: [{ path: ".chatgpt/tool-tests/result.txt", type: "file" }],
      skipped: [],
      warnings: []
    });
    await expect(readFile(join(fixture.root, ".chatgpt", "tool-tests", "result.txt"), "utf8")).resolves.toBe("temporary\n");
  });

  test.each([true, false])("rejects overlapping cleanup targets before deletion (dry_run: %s)", async dry_run => {
    const { root } = await createCleanupFixture();
    const service = createService(root);
    const dir = ".chatgpt/tool-tests";
    const file = dir + "/result.txt";
    const alias = process.platform === "win32" || process.platform === "darwin" ? dir + "/RESULT.TXT" : dir + "/./result.txt";
    for (const paths of [[file, alias], [dir, file], [file, dir + "/"]]) {
      await expect(service.cleanup({ paths, dry_run })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
      await expect(readFile(join(root, file), "utf8")).resolves.toBe("temporary\n");
    }
  });

  test("cleanup deletes allowed .chatgpt/tool-tests file", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests/result.txt"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests/result.txt", type: "file" }]);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests", "result.txt"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes allowed .chatgpt/tool-tests directory recursively", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/tool-tests"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/tool-tests", type: "directory" }]);
    await expect(access(join(fixture.root, ".chatgpt", "tool-tests"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes allowed .chatgpt/backups file", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/backups/repo_write_file/old.bak"]
    });

    expect(result.deleted).toEqual([{ path: ".chatgpt/backups/repo_write_file/old.bak", type: "file" }]);
    await expect(access(join(fixture.root, ".chatgpt", "backups", "repo_write_file", "old.bak"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes explicit untracked .chatgpt/audits artifact", async () => {
    const fixture = await createGitCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/audits/2026-06-02-write-handoff-runtime-smoke.md"]
    });

    expect(result.deleted).toEqual([
      { path: ".chatgpt/audits/2026-06-02-write-handoff-runtime-smoke.md", type: "file" }
    ]);
    await expect(access(join(fixture.root, ".chatgpt", "audits", "2026-06-02-write-handoff-runtime-smoke.md"))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup deletes explicit untracked Codex run artifact", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    const result = await service.cleanup({
      paths: [".chatgpt/codex-runs/2026-06-04T081500Z-fix-login-expiry/RESULT.md"]
    });

    expect(result.deleted).toEqual([
      { path: ".chatgpt/codex-runs/2026-06-04T081500Z-fix-login-expiry/RESULT.md", type: "file" }
    ]);
    await expect(access(join(
      fixture.root,
      ".chatgpt",
      "codex-runs",
      "2026-06-04T081500Z-fix-login-expiry",
      "RESULT.md"
    ))).rejects.toMatchObject({
      code: "ENOENT"
    });
  });

  test("cleanup refuses tracked files even when they match cleanup globs", async () => {
    const fixture = await createGitCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({
      paths: [".chatgpt/audits/tracked.md"]
    })).rejects.toMatchObject({ code: "CLEANUP_TRACKED_PATH" });
    await expect(readFile(join(fixture.root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("deletion checks honor Git's user configuration without inheriting Git overrides", async ({ onTestFinished }) => {
    const { root } = await createGitCleanupFixture();
    const home = await createTempDirectory("cleanup-git-home-");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", home);
    vi.stubEnv("GIT_INDEX_FILE", join(home, "empty-index"));
    const service = createService(root);
    const path = ".chatgpt/audits/tracked.md";
    await expect(service.cleanup({ paths: [path], dry_run: true })).rejects.toMatchObject({ code: "CLEANUP_TRACKED_PATH" });
    await writeFile(join(home, ".gitconfig"), "[invalid section\n");
    await expect(service.cleanup({ paths: [path] })).rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(root, path), "utf8")).resolves.toBe("tracked\n");
  });

  test.runIf(process.platform === "win32")("cannot delete a tracked path using different casing", async () => {
    const { root } = await createGitCleanupFixture();
    await expect(createService(root).cleanup({ paths: [".chatgpt/audits/TRACKED.md"] }))
      .rejects.toMatchObject({ code: "CLEANUP_TRACKED_PATH" });
    await expect(readFile(join(root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup fails closed when the Git listing exceeds the 128 KiB bound", async () => {
    const { root } = await createGitCleanupFixture();
    const auditDir = join(root, ".chatgpt", "audits");
    for (let index = 0; index < 800; index++) {
      await writeFile(join(auditDir, `${index}-${"a".repeat(150)}.txt`), "");
    }
    await git(root, ["add", "--", ".chatgpt/audits"]);

    await expect(createService(root).cleanup({ paths: [".chatgpt/audits"] }))
      .rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
    await expect(readFile(join(auditDir, "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test.each(["index", "HEAD"])("cleanup fails closed on damaged Git %s", async (file) => {
    const { root } = await createGitCleanupFixture();
    await writeFile(join(root, ".git", file), "corrupt\n");
    await expect(createService(root).cleanup({ paths: [".chatgpt/audits"] }))
      .rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup never uses an enclosing repository's index when HEAD is damaged", async () => {
    const outer = await createGitCleanupFixture();
    const parent = await createTempDirectory(`with${delimiter}separator-`, outer.root);
    const { root } = await createGitCleanupFixture(parent);
    await writeFile(join(root, ".git", "HEAD"), "corrupt\n");
    await expect(createService(root).cleanup({ paths: [".chatgpt/audits"] }))
      .rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup checks the owning worktree when only a subdirectory is registered", async () => {
    const { root } = await createGitCleanupFixture();
    const registered = join(root, "registered");
    await mkdir(join(registered, "dist"), { recursive: true });
    await writeFile(join(registered, "dist", "file"), "tracked");
    await git(root, ["add", "--", "registered/dist/file"]);
    const service = createService(registered);
    await expect(service.cleanup({ paths: ["dist"] })).rejects.toMatchObject({ code: "CLEANUP_TRACKED_PATH" });
    await writeFile(join(root, ".git", "HEAD"), "corrupt\n");
    await expect(service.cleanup({ paths: ["dist"] })).rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(registered, "dist", "file"), "utf8")).resolves.toBe("tracked");
  });

  test("only a repository without a commit may lack its index", async () => {
    const { root } = await createGitCleanupFixture();
    await rename(join(root, ".git", "index"), join(root, ".git", "saved-index"));
    await expect(createService(root).cleanup({ paths: [".chatgpt/audits"] }))
      .rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(readFile(join(root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");

    const fresh = await createCleanupFixture();
    await git(fresh.root, ["init"]);
    await expect(createService(fresh.root).cleanup({ paths: [".chatgpt/tool-tests"] }))
      .resolves.toMatchObject({ deleted: [{ path: ".chatgpt/tool-tests" }] });
  });

  test("an empty .git placeholder in an ancestor is not a checkout", async () => {
    const { root } = await createCleanupFixture();
    await mkdir(join(root, ".git"));
    const path = "dist/file";
    await mkdir(join(root, "docs", "dist"));
    await writeFile(join(root, "docs", path), "temporary");
    await expect(createService(join(root, "docs")).cleanup({ paths: [path] }))
      .resolves.toMatchObject({ deleted: [{ path }] });
  });

  test("cleanup rejects an untracked alias to a tracked path", async () => {
    const { root } = await createGitCleanupFixture();
    await symlink(join(root, ".chatgpt", "audits"), join(root, ".chatgpt", "tool-tests"), "dir");
    await expect(createService(root).cleanup({ paths: [".chatgpt/tool-tests/tracked.md"] }))
      .rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
    await expect(readFile(join(root, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup stays outside nested repositories, even during recursive deletion", async () => {
    const { root } = await createCleanupFixture();
    const { root: nested } = await createGitCleanupFixture(join(root, ".chatgpt", "tool-tests"));
    const runPath = nested.slice(root.length + 1);
    await expect(createService(root).cleanup({ paths: [`${runPath}/.chatgpt/audits/tracked.md`] }))
      .rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
    await expect(createService(root).cleanup({ paths: [".chatgpt/tool-tests"] }))
      .rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
    await expect(readFile(join(nested, ".chatgpt", "audits", "tracked.md"), "utf8")).resolves.toBe("tracked\n");
  });

  test("cleanup rejects a nested worktree with a symlinked .git marker", async () => {
    const { root } = await createCleanupFixture();
    const { root: nested } = await createGitCleanupFixture(join(root, ".chatgpt", "tool-tests"));
    await rename(join(nested, ".git"), join(root, "metadata"));
    await symlink(join(root, "metadata"), join(nested, ".git"), "dir");
    const path = `${nested.slice(root.length + 1)}/.chatgpt/audits/tracked.md`;
    await expect(createService(root).cleanup({ paths: [path] })).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
    await expect(readFile(join(root, path), "utf8")).resolves.toBe("tracked\n");
  });

  test.each([
    [".chatgpt/tool-tests", "nested/.env"],
    [".chatgpt/tool-tests", "secret.pem"],
    [".chatgpt/codex-runs", "2026-06-04T081500Z-fix-login-expiry/runner.lock.json"]
  ])("recursive cleanup of %s cannot remove protected %s", async (directory, child) => {
    const { root } = await createCleanupFixture();
    const file = join(root, directory, child);
    await writeFile(file, "protected");
    await expect(createService(root).cleanup({ paths: [directory] })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    await expect(readFile(file, "utf8")).resolves.toBe("protected");
  });

  test("cleanup rejects unsafe paths", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [".env"] })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    await expect(service.cleanup({ paths: [".git/config"] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
    await expect(service.cleanup({ paths: ["../outside.txt"] })).rejects.toMatchObject({ code: "PATH_TRAVERSAL_REJECTED" });
    await expect(service.cleanup({ paths: [join(fixture.root, ".chatgpt", "tool-tests", "result.txt")] })).rejects.toMatchObject({ code: "ABSOLUTE_PATH_REJECTED" });
    await expect(service.cleanup({ paths: ["."] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
    await expect(service.cleanup({ paths: ["*"] })).rejects.toMatchObject({ code: "CLEANUP_UNSAFE_PATH" });
  });

  test("cleanup rejects path outside cleanup_allowed_globs", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: ["docs/notes.md"] })).rejects.toMatchObject({
      code: "CLEANUP_NOT_ALLOWED_GLOB"
    });
  });

  test("cleanup rejects symlink escape", async () => {
    const fixture = await createCleanupFixture({ includeSymlink: true });
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/outside-link.txt"] })).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("cleanup disabled by default", async () => {
    const fixture = await createCleanupFixture();
    const service = new CleanupService(fixture.root, new OperationsPolicy());

    await expect(service.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "OPERATIONS_DISABLED"
    });
  });

  test("cleanup requires operations.enabled and operations.cleanup_enabled", async () => {
    const fixture = await createCleanupFixture();
    const disabledOperations = createService(fixture.root, { enabled: false, cleanup_enabled: true });
    const disabledCleanup = createService(fixture.root, { enabled: true, cleanup_enabled: false });

    await expect(disabledOperations.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "OPERATIONS_DISABLED"
    });
    await expect(disabledCleanup.cleanup({ paths: [".chatgpt/tool-tests/result.txt"] })).rejects.toMatchObject({
      code: "CLEANUP_DISABLED"
    });
  });

  test("cleanup rejects empty paths", async () => {
    const fixture = await createCleanupFixture();
    const service = createService(fixture.root);

    await expect(service.cleanup({ paths: [] })).rejects.toMatchObject({
      code: "CLEANUP_PATHS_REQUIRED"
    });
  });
});

function createService(root: string, config: OperationsPolicyConfig = {}) {
  return new CleanupService(root, new OperationsPolicy({
    enabled: true,
    cleanup_enabled: true,
    cleanup_allowed_globs: [
      ".chatgpt/tool-tests/**",
      ".chatgpt/backups/**",
      ".chatgpt/audits/**",
      ".chatgpt/backlog/**",
      ".chatgpt/codex-runs/**",
      "coverage/**",
      "dist/**",
      "test-results/**"
    ],
    ...config
  }));
}

async function createCleanupFixture(options: { includeSymlink?: boolean } = {}): Promise<{ root: string; outside: string }> {
  const root = await createTempDirectory("repo-reader-cleanup-");
  const outside = await createTempDirectory("repo-reader-cleanup-outside-");
  await mkdir(join(root, ".chatgpt", "tool-tests", "nested"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "backups", "repo_write_file"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "audits"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "backlog"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "codex-runs", "2026-06-04T081500Z-fix-login-expiry"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await writeFile(join(root, ".chatgpt", "tool-tests", "result.txt"), "temporary\n");
  await writeFile(join(root, ".chatgpt", "tool-tests", "nested", "deep.txt"), "temporary\n");
  await writeFile(join(root, ".chatgpt", "backups", "repo_write_file", "old.bak"), "backup\n");
  await writeFile(join(root, ".chatgpt", "codex-runs", "2026-06-04T081500Z-fix-login-expiry", "RESULT.md"), "# CODEX_RESULT\n");
  await writeFile(join(root, ".env"), "TOKEN=value\n");
  await writeFile(join(root, "docs", "notes.md"), "notes\n");
  await writeFile(join(outside, "outside.txt"), "outside\n");
  if (options.includeSymlink) {
    await symlink(join(outside, "outside.txt"), join(root, ".chatgpt", "tool-tests", "outside-link.txt"));
  }
  return { root, outside };
}

async function createGitCleanupFixture(parent?: string): Promise<{ root: string }> {
  const root = await createTempDirectory("repo-reader-cleanup-git-", parent);
  await mkdir(join(root, ".chatgpt", "audits"), { recursive: true });
  await writeFile(join(root, ".chatgpt", "audits", "tracked.md"), "tracked\n");
  await writeFile(join(root, ".chatgpt", "audits", "2026-06-02-write-handoff-runtime-smoke.md"), "temporary\n");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "--", ".chatgpt/audits/tracked.md"]);
  await git(root, ["commit", "-m", "initial"]);
  return { root };
}

async function git(cwd: string, args: string[]) {
  await execFileAsync("git", args, { cwd, env: { PATH: process.env.PATH ?? "" } });
}
