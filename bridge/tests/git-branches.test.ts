import { mkdir, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { GitService } from "../src/services/git-service.js";
import { GitReviewService } from "../src/services/git-review-service.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolContracts } from "../src/tools/contracts.js";
import {
  fetchFileHandler, gitBranchesHandler, gitCreateBranchHandler, gitDiffHandler, gitStatusHandler, treeHandler, writeFileHandler, writeStageCommitHandler
} from "../src/tools/handlers/developer.js";
import { commitFile, createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";
import { createTempDirectory } from "./fixtures/repo-fixture.js";

const operations = { enabled: true, git_stage_enabled: true, git_commit_enabled: true };

async function fixture() {
  const dir = await createTempDirectory("bridge-worktree-");
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 3 }));
  const { root, base } = await createGitRemoteFixture(dir);
  const linked = join(dir, "关联 checkout");
  const outside = join(dir, "private location");
  await git(root, "worktree", "add", "-b", "feature/docs", linked);
  await git(root, "worktree", "add", "--detach", outside);
  const rootGrant = { repo_id: "main", root, display_name: "Main" };
  const linkedGrant = { repo_id: "docs", root: linked, display_name: "Docs" };
  const registry = await RootRegistry.fromConfig({ repos: [
    rootGrant, { ...linkedGrant, operations },
    { repo_id: "other", display_name: "Other clone", root: join(dir, "peer"), operations }
  ] });
  return { dir, root, base, linked, outside, rootGrant, linkedGrant, registry };
}

describe("registered Git worktrees", { timeout: 15_000 }, () => {
  test("creates only a new local branch at the reviewed tip in the same registered directory", async () => {
    const { root, rootGrant, base, registry, outside } = await fixture();
    const request = { repo_id: "main", branch: "feature/文档", expected_head_sha: base };
    const context = { registry: await RootRegistry.fromConfig({ repos: [
      { ...rootGrant, operations: { enabled: true, git_branch_enabled: true } }
    ] }) };
    const worktrees = () => git(root, "worktree", "list", "--porcelain", "-z").then(text =>
      text.split("\0").filter(field => field.startsWith("worktree ")));
    const before = await worktrees();
    const branch = () => git(root, "symbolic-ref", "--short", "HEAD");
    for (const repo_id of ["main", "docs"]) {
      // Neither a read-only registration nor stage+commit implies branch permission.
      expect((await gitCreateBranchHandler({ ...request, repo_id }, { registry })).structuredContent)
        .toMatchObject({ error: { code: "OPERATIONS_DISABLED" } });
    }
    for (const extra of [{ path: outside }, { worktree: true }, { force: true }, { branch: "-C" },
      { branch: "../elsewhere" }, { branch: "refs/heads/new" }, { source_ref: "main" }]) {
      expect((await gitCreateBranchHandler({ ...request, ...extra }, context)).structuredContent)
        .toMatchObject({ error: { code: "VALIDATION_ERROR" } });
    }
    expect((await gitCreateBranchHandler({ ...request, expected_head_sha: "a".repeat(40) }, context)).structuredContent)
      .toMatchObject({ error: { code: "GIT_HEAD_MISMATCH" } });
    expect(await branch()).toBe("main");
    await writeFile(join(root, "tracked.txt"), "uncommitted\n");
    const created = await gitCreateBranchHandler(request, context);
    expect(created.structuredContent).toEqual({ ok: true, branch: request.branch, head_sha: base });
    expect(await branch()).toBe(request.branch);
    expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("uncommitted\n");
    expect(await git(root, "rev-parse", "main")).toBe(base);
    expect(await git(root, "for-each-ref", "--format=%(upstream)", "refs/heads/" + request.branch)).toBe("");
    expect((await gitCreateBranchHandler({ ...request, branch: "main" }, context)).structuredContent).toMatchObject({
      error: {
        code: "GIT_ERROR",
        message: expect.stringContaining("Git reports that the branch already exists."),
        retryable: false
      }
    });
    expect(await branch()).toBe(request.branch);
    expect(await worktrees()).toEqual(before);
  });

  test.each(["checked-out branch", "commit tip"])("does not confirm creation if Git changes the %s after switching", async (drift) => {
    const { root, rootGrant, base } = await fixture();
    const tip = await commitFile(root, "reviewed tip");
    const branch = "new-branch";
    const registry = await RootRegistry.fromConfig({
      repos: [{ ...rootGrant, operations: { enabled: true, git_branch_enabled: true } }]
    });
    // A successful switch is not enough: the post-checkout hook runs before Git exits.
    const command = drift === "checked-out branch" ? "git symbolic-ref HEAD refs/heads/main" : `git update-ref HEAD ${base}`;
    await writeFile(join(root, ".git", "hooks", "post-checkout"), `#!/bin/sh\n${command}\n`, { mode: 0o755 });

    const response = await gitCreateBranchHandler({ repo_id: "main", branch, expected_head_sha: tip }, { registry });
    expect(response.structuredContent).toMatchObject({ error: { code: "GIT_HEAD_MISMATCH" } });
    expect(await git(root, "rev-parse", `refs/heads/${branch}`)).toBe(drift === "checked-out branch" ? tip : base);
    expect(await git(root, "symbolic-ref", "--short", "HEAD")).toBe(drift === "checked-out branch" ? "main" : branch);
  });

  test("exposes checkout identities, not paths, and uses the selected checkout's own diff and commit policy", async () => {
    const { root, base, linked, outside, registry } = await fixture();
    const context = { registry };
    const list = await gitBranchesHandler({ repo_id: "main" }, context);
    expect(list.isError).toBeUndefined();
    const parsed = toolContracts.repo_git_branches.output.parse(list.structuredContent);
    expect(parsed).toEqual({
      branches: [{ branch: "feature/docs", sha: base }, { branch: "main", sha: base, upstream_ref: "refs/remotes/origin/main" }],
      worktrees: [
        { repo_id: "main", branch: "main", head_sha: base, detached: false, stage_commit_enabled: false },
        { repo_id: "docs", branch: "feature/docs", head_sha: base, detached: false, stage_commit_enabled: true }
      ],
      truncated: false
    });
    expect(JSON.stringify(list)).not.toContain("private location");
    expect((await gitBranchesHandler({ repo_id: "main", path: outside }, context)).isError).toBe(true);
    expect((await gitStatusHandler({ repo_id: outside }, context)).structuredContent).toMatchObject({ error: { code: "UNKNOWN_REPO" } });
    await writeFile(join(linked, "tracked.txt"), "docs only\n");
    expect((await gitStatusHandler({ repo_id: "docs" }, context)).structuredContent).toMatchObject({ clean: false, branch: "feature/docs" });
    expect((await gitDiffHandler({ repo_id: "docs" }, context)).structuredContent).toMatchObject({
      files: [{ path: "tracked.txt", hunks: [expect.stringContaining("+docs only")] }]
    });
    expect((await gitDiffHandler({ repo_id: "main" }, context)).structuredContent).toMatchObject({ files: [] });
    expect((await gitDiffHandler({ repo_id: "docs", base: "--stat" }, context)).structuredContent).toMatchObject({
      error: { code: "VALIDATION_ERROR" }
    });
    expect((await gitDiffHandler({ repo_id: "docs", paths: ["../other"] }, context)).structuredContent).toMatchObject({
      error: { code: "PATH_TRAVERSAL_REJECTED" }
    });
    const commit = { expected_head_sha: base, paths: ["tracked.txt"], message: "Docs only" };
    expect((await writeStageCommitHandler({ repo_id: "main", ...commit }, context)).structuredContent).toMatchObject({
      error: { code: "OPERATIONS_DISABLED" }
    });
    const result = await writeStageCommitHandler({ repo_id: "docs", ...commit }, context);
    expect(result.structuredContent).toMatchObject({ commit_sha: await git(linked, "rev-parse", "HEAD"), committed_paths: ["tracked.txt"] });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await git(root, "rev-parse", "feature/docs")).not.toBe(base);
    expect((await gitBranchesHandler({ repo_id: "docs" }, context)).structuredContent).toMatchObject({
      worktrees: [{ repo_id: "main" }, { repo_id: "docs", head_sha: result.structuredContent?.commit_sha }]
    });
  });

  test("authorizing the primary alone does not authorize linked checkouts, and vice versa", async () => {
    const { rootGrant, linkedGrant, outside, base } = await fixture();
    const registry = await RootRegistry.fromConfig({ repos: [{ ...rootGrant, operations }] });
    expect((await gitBranchesHandler({ repo_id: "main" }, { registry })).structuredContent).toMatchObject({
      worktrees: [{ repo_id: "main" }]
    });
    const legacy = await RootRegistry.fromConfig({
      repos: [rootGrant, { ...linkedGrant, repo_id: rootGrant.repo_id, operations }]
    }, undefined, false);
    expect((await gitBranchesHandler({ repo_id: "main" }, { registry: legacy })).structuredContent).toMatchObject({
      worktrees: [{ repo_id: "main", stage_commit_enabled: false }]
    });
    const onlyLinked = await RootRegistry.fromConfig({ repos: [
      linkedGrant, { repo_id: "detached", display_name: "Detached", root: outside }
    ] });
    expect((await gitBranchesHandler({ repo_id: "docs" }, { registry: onlyLinked })).structuredContent).toMatchObject({
      worktrees: expect.arrayContaining([
        { repo_id: "docs", branch: "feature/docs", head_sha: base, detached: false, stage_commit_enabled: false },
        { repo_id: "detached", head_sha: base, detached: true, stage_commit_enabled: false }
      ])
    });
    expect((await gitBranchesHandler({ repo_id: "docs" }, { registry: onlyLinked })).structuredContent?.worktrees).toHaveLength(2);
  });

  test("read overrides do not disclose linked checkout pointers or private Git records", async () => {
    const { root, outside, registry } = await fixture();
    const admin = await git(outside, "rev-parse", "--absolute-git-dir");
    const privateDir = relative(root, admin).replaceAll("\\", "/");
    expect(privateDir).toMatch(/^\.git\/worktrees\//);
    await symlink(admin, join(root, "admin-alias"), process.platform === "win32" ? "junction" : "dir");
    for (const path of [".git/worktrees", privateDir, "admin-alias"]) {
      const tree = await treeHandler({ repo_id: "main", path, respect_default_excludes: false }, { registry });
      expect(tree.structuredContent).toMatchObject({ entries: [], excluded_summary: { UNSUPPORTED_FILE_TYPE: 1 } });
    }
    for (const [repo_id, path] of [["main", privateDir + "/gitdir"], ["main", "admin-alias/gitdir"], ["docs", ".git"]]) {
      const response = await fetchFileHandler({ repo_id, path, override_default_excludes: true }, { registry });
      expect(response.structuredContent).toMatchObject({ error: { code: "UNSUPPORTED_FILE_TYPE" } });
      expect(JSON.stringify(response)).not.toContain("private location");
    }
  });

  test("nested worktrees require their own grant even through aliases and direct tree starts", async () => {
    const { root, rootGrant, base } = await fixture();
    const path = "checkouts/嵌套 docs";
    const linked = join(root, path);
    await git(root, "worktree", "add", "--detach", linked);
    await mkdir(join(linked, "drafts"));
    await writeFile(join(linked, "drafts/notes.txt"), "private draft");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    await symlink(join(linked, "drafts"), join(root, "alias"), linkType);
    // The resolved path is outside the nested worktree but the lexical path crosses it.
    await mkdir(join(root, "ordinary"));
    await writeFile(join(root, "ordinary/note.txt"), "ordinary");
    await symlink(join(root, "ordinary"), join(linked, "back"), linkType);
    const parent = { ...rootGrant, operations, writes: { enabled: true, allowed_globs: ["**/*"] } };
    const context = { registry: await RootRegistry.fromConfig({ repos: [parent] }) };
    const fetch = (path: string) => fetchFileHandler({ repo_id: "main", path, override_default_excludes: true }, context);
    for (const target of [`${path}/drafts/notes.txt`, `${path}/.git`, "alias/notes.txt", `${path}/back/note.txt`]) {
      expect((await fetch(target)).structuredContent).toMatchObject({ error: { code: "UNSUPPORTED_FILE_TYPE" } });
    }
    for (const start of [`${path}/drafts`, "alias/notes.txt"]) {
      expect((await treeHandler({ repo_id: "main", path: start }, context)).structuredContent).toMatchObject({
        entries: [], excluded_summary: { UNSUPPORTED_FILE_TYPE: 1 }
      });
    }
    for (const target of [`${path}/drafts/notes.txt`, "alias/notes.txt"]) {
      const input = { repo_id: "main", paths: [target] };
      expect((await writeFileHandler({ repo_id: "main", path: target, content: "not allowed" }, context)).isError).toBe(true);
      expect((await gitDiffHandler(input, context)).isError).toBe(true);
      await expect(new GitService(root).pathStates([target])).rejects.toMatchObject({
        code: target.startsWith("alias/") ? "SYMLINK_ESCAPE_REJECTED" : "UNSUPPORTED_FILE_TYPE"
      });
      expect((await writeStageCommitHandler({ ...input, expected_head_sha: base, message: "Outer" }, context)).structuredContent)
        .toMatchObject({ error: { code: "UNSUPPORTED_FILE_TYPE" } });
    }
    expect(await readFile(join(linked, "drafts/notes.txt"), "utf8")).toBe("private draft");
    expect((await fetch("ordinary/note.txt")).structuredContent).toMatchObject({ text: "ordinary" });
    const status = await gitStatusHandler({ repo_id: "main" }, context);
    expect(status.isError).toBeUndefined();
    expect(JSON.stringify(status)).not.toContain("notes.txt");
    const manifest = await writeQueuedV3Run(root, "2026-12-20T120000Z-linked", { repo_id: "main" });
    expect(JSON.stringify(manifest.baseline)).not.toContain(path);
    expect(JSON.stringify(manifest.baseline)).not.toContain("notes.txt");
    await writeFile(join(linked, "drafts/unrelated.txt"), "updated outside parent scope");
    expect(await new GitService(root).worktreeFingerprint()).toBe(manifest.baseline.worktree_fingerprint);
    context.registry = await RootRegistry.fromConfig({ repos: [parent, { repo_id: "docs", display_name: "Docs", root: linked, operations }] });
    expect((await fetch(`${path}/drafts/notes.txt`)).isError).toBe(true);
    expect((await fetchFileHandler({ repo_id: "docs", path: "drafts/notes.txt" }, context)).structuredContent)
      .toMatchObject({ text: "private draft" });
    const commit = { repo_id: "docs", expected_head_sha: base, paths: ["drafts/notes.txt"], message: "Nested" };
    expect((await writeStageCommitHandler(commit, context)).structuredContent)
      .toMatchObject({ committed_paths: ["drafts/notes.txt"], commit_sha: await git(linked, "rev-parse", "HEAD") });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
  });

  test("a partial checkout marker cannot expose untracked files or prevent an unrelated task", async () => {
    const { root } = await fixture();
    const boundary = "vendor/nested";
    await mkdir(join(root, boundary, ".git"), { recursive: true });
    await writeFile(join(root, boundary, "private.md"), "hidden");
    await writeFile(join(root, boundary, "other.md"), "hidden");
    const gitService = new GitService(root);
    const status = await gitService.status();
    expect(status.files).toEqual([{ index: "?", worktree: "?", path: boundary + "/" }]);
    expect(status.clean).toBe(false);
    const review = await new GitReviewService(root).review({ repo_id: "main", mode: "commit_plan" });
    expect(review.recommendation.recommended_stage_paths).toEqual([]);
    expect(review.recommendation.excluded_paths).toEqual([{ path: boundary + "/", reason: "NESTED_CHECKOUT_EXCLUDED" }]);
    const manifest = await writeQueuedV3Run(root, "2026-12-20T120000Z-partial", { repo_id: "main" });
    expect(manifest.baseline.initial_changed_paths).toEqual([]);
    expect(manifest.baseline.worktree_fingerprint).toEqual(await gitService.worktreeFingerprint());
  });

  test("Git cannot diff, hash, or stage an overlapping tracked path inside a nested worktree", async () => {
    const { dir, root, base, rootGrant } = await fixture();
    const nested = join(root, "nested");
    const path = "nested/tracked.txt";
    await mkdir(nested);
    const head = await commitFile(root, "original", path);
    await rename(nested, join(dir, "before"));
    await git(root, "worktree", "add", "--detach", nested, base);
    await writeFile(join(root, path), "private draft\n");
    const registry = await RootRegistry.fromConfig({ repos: [{ ...rootGrant, operations }] });
    const blocked = { error: { code: "UNSUPPORTED_FILE_TYPE" } };
    // The outer index still tracks this file, even though Git now reads the
    // nested checkout's bytes. Checking only user-supplied paths misses it.
    expect(await git(root, "diff", "--", ".")).toContain("+private draft");
    for (const paths of [undefined, ["."], ["nested"], [path]]) {
      const response = await gitDiffHandler({ repo_id: "main", paths }, { registry });
      expect(response.structuredContent).toMatchObject(blocked);
      expect(JSON.stringify(response)).not.toContain("private draft");
    }
    await expect(new GitService(root).pathStates([path])).rejects.toMatchObject(blocked.error);
    for (const target of [path, "nested/missing.txt"]) {
      const input = { repo_id: "main", expected_head_sha: head, paths: [target], message: "Outer", dry_run: true };
      expect((await writeStageCommitHandler(input, { registry })).structuredContent).toMatchObject(blocked);
    }
    expect(await git(root, "diff", "--cached", "--name-only")).toBe("");
  });

  test("refuses subdirectory grants and replaced roots, and excludes a different Git common directory", async () => {
    const { registry, linked, rootGrant, linkedGrant, dir } = await fixture();
    const nested = join(linked, "nested");
    await mkdir(nested);
    const sub = await RootRegistry.fromConfig({ repos: [{ ...linkedGrant, root: nested }] });
    expect((await gitBranchesHandler({ repo_id: "docs" }, { registry: sub })).structuredContent).toMatchObject({ error: { code: "GIT_ERROR" } });
    await writeFile(join(nested, ".git"), "invalid Git admin file\n");
    const malformed = await gitBranchesHandler({ repo_id: "docs" }, { registry: sub });
    expect(malformed.structuredContent).toMatchObject({
      error: { code: "GIT_ERROR", message: "Cannot inspect the Git worktree root. Git exited with status 128." }
    });
    expect(JSON.stringify(malformed)).not.toContain(dir);
    await rename(linked, join(dir, "moved"));
    await git(dir, "init", "-b", "main", linked);
    expect((await gitStatusHandler({ repo_id: "docs" }, { registry })).structuredContent).toMatchObject({
      error: { code: "SYMLINK_ESCAPE_REJECTED" }
    });
    const refreshed = await RootRegistry.fromConfig({ repos: [rootGrant, linkedGrant] });
    expect((await gitBranchesHandler({ repo_id: "main" }, { registry: refreshed })).structuredContent).toMatchObject({
      worktrees: [{ repo_id: "main" }]
    });
  });
});
