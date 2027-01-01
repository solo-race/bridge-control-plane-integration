import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, onTestFinished, test } from "vitest";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolContracts } from "../src/tools/contracts.js";
import { gitBranchesHandler, gitDiffHandler, gitStatusHandler, writeStageCommitHandler } from "../src/tools/handlers/developer.js";
import { createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";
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

  test("refuses subdirectory grants and replaced roots, and excludes a different Git common directory", async () => {
    const { registry, linked, rootGrant, linkedGrant, dir } = await fixture();
    const nested = join(linked, "nested");
    await mkdir(nested);
    const sub = await RootRegistry.fromConfig({ repos: [{ ...linkedGrant, root: nested }] });
    expect((await gitBranchesHandler({ repo_id: "docs" }, { registry: sub })).structuredContent).toMatchObject({ error: { code: "GIT_ERROR" } });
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
