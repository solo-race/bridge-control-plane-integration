import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { GitRemoteService } from "../src/services/git-remote-service.js";
import { GitService } from "../src/services/git-service.js";
import type { OperationsPolicyConfig } from "../src/services/operations-policy.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { commitFile, createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";

const repo = { repo_id: "fixture" };
const ship = { enabled: true, git_stage_enabled: true, git_commit_enabled: true, cleanup_enabled: true };

async function remoteService(root: string, operations: OperationsPolicyConfig) {
  const registry = await RootRegistry.fromConfig({ repos: [{ ...repo, root, operations, display_name: "Fixture" }] });
  return new GitRemoteService(registry.bind(repo.repo_id));
}

async function setup(pushMode?: "disabled" | "force-with-lease") {
  const sandbox = await mkdtemp(join(tmpdir(), "bridge-git-sync-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  });
  vi.stubEnv("HOME", sandbox);
  vi.stubEnv("XDG_CONFIG_HOME", sandbox);
  const fixture = await createGitRemoteFixture(sandbox);
  return { ...fixture, peer: join(sandbox, "peer"), service: await remoteService(fixture.root, { ...ship, git_push_mode: pushMode }) };
}

describe("GitRemoteService", { timeout: 15_000 }, () => {
  test("requires ship operations but not validation or any additional grant", async () => {
    const { root, service } = await setup();
    for (const key of Object.keys(ship)) {
      const disabled = await remoteService(root, { ...ship, [key]: false });
      const error = { code: "OPERATIONS_DISABLED" };
      await expect(disabled.fetch(repo)).rejects.toMatchObject(error);
      await expect(disabled.pull(repo)).rejects.toMatchObject(error);
      await expect(disabled.push({ ...repo, branch: "main" })).rejects.toMatchObject(error);
    }
    await expect(service.fetch(repo)).resolves.toEqual({ ok: true, remote: "origin" });
  });

  test("ship can disable pushes independently, and normal push never grants a rewrite", async () => {
    const { root, remote, service, base } = await setup("disabled");
    const input = { ...repo, branch: "main" };
    await expect(service.fetch(input)).resolves.toMatchObject({ fetched_sha: base });
    await commitFile(root, "allowed local commit");
    const commits = await remoteService(root, {
      enabled: true, git_stage_enabled: true, git_commit_enabled: true, git_push_mode: "force-with-lease"
    });
    await expect(commits.push(input)).rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    for (const force of [false, true]) {
      await expect(service.push({ ...input, force })).rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    }
    const ordinary = await remoteService(root, ship);
    await expect(ordinary.push({ ...input, force: true })).rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    expect(await git(remote, "rev-parse", "main")).toBe(base);
    await expect(ordinary.push(input)).resolves.toMatchObject({ force_with_lease: false });
  });

  test("refreshes one or all cached branches, never tags, local branches or worktree files", async () => {
    const { root, remote, service, base, advanceRemote } = await setup();
    const cached = new GitService(root);
    const next = await advanceRemote();
    await git(remote, "branch", "team/other", "main");
    await git(remote, "tag", "v1", "main");
    await git(root, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/unwanted/*");
    await writeFile(join(root, "tracked.txt"), "local edit");
    expect(await cached.aheadBehind()).toMatchObject({ ahead: 0, behind: 0 });

    expect(await service.fetch({ ...repo, branch: "main" })).toEqual({
      ok: true, remote: "origin", branch: "main", fetched_sha: next
    });
    expect(await cached.aheadBehind()).toMatchObject({ ahead: 0, behind: 1 });
    expect(await git(root, "for-each-ref", "refs/remotes/origin/team")).toBe("");

    await service.fetch(repo);
    expect(await git(root, "rev-parse", "origin/team/other")).toBe(next);
    expect(await git(root, "for-each-ref", "--format=%(refname)", "refs/heads", "refs/tags")).toBe("refs/heads/main");
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("local edit");
  });

  test("pull defaults to a two-parent merge even when fast-forwardable", async () => {
    const { root, service, base, advanceRemote } = await setup();
    const next = await advanceRemote();
    await git(root, "config", "pull.rebase", "true");
    await git(root, "config", "pull.ff", "only");
    const result = await service.pull({ ...repo, expected_head_sha: base });
    expect(result).toEqual({
      ok: true, remote: "origin", branch: "main", local_branch: "main", strategy: "no-ff",
      head_before: base, fetched_sha: next, head_after: await git(root, "rev-parse", "HEAD")
    });
    expect(await git(root, "show", "-s", "--format=%P", "HEAD")).toBe(`${base} ${next}`);
    expect(await git(root, "status", "--porcelain")).toBe("");
  });

  test("explicit ff_only uses the selected remote and branch and refuses divergence", async () => {
    const { root, service, base, advanceRemote } = await setup();
    const input = { ...repo, remote: "upstream", branch: "team/next", ff_only: true };
    await git(root, "remote", "rename", "origin", "upstream");
    const next = await advanceRemote("first", input.branch);
    expect(await service.pull(input)).toEqual({
      ok: true, remote: input.remote, branch: input.branch, local_branch: "main", strategy: "ff-only",
      head_before: base, fetched_sha: next, head_after: next
    });
    const local = await commitFile(root, "local", "another.txt");
    await advanceRemote("second", input.branch);
    await expect(service.pull(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(local);
    expect(await git(root, "status", "--porcelain")).toBe("");
  });

  test("pull refuses tracked edits and staged changes without stashing or merging them", async () => {
    const { root, service, base, advanceRemote } = await setup();
    await advanceRemote();
    await git(root, "config", "merge.autoStash", "true");
    await writeFile(join(root, "tracked.txt"), "dirty");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_ERROR" });
    await git(root, "add", "tracked.txt");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await git(root, "show", ":tracked.txt")).toBe("dirty");
    expect(await readFile(join(root, "tracked.txt"), "utf8")).toBe("dirty");
    expect(await git(root, "stash", "list")).toBe("");
  });

  test("a no-ff pull cannot overwrite an ignored local file", async () => {
    const { root, service, base, advanceRemote } = await setup();
    await writeFile(join(root, ".git", "info", "exclude"), "local.txt\n");
    await writeFile(join(root, "local.txt"), "private");
    await advanceRemote("incoming", "main", "local.txt");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_ERROR", message: expect.stringMatching(/ignored/) });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await readFile(join(root, "local.txt"), "utf8")).toBe("private");
  });

  test.each([true, false])("a pull can replace a clean tracked file with a directory (ff_only: %s)", async (ff_only) => {
    const { root, peer, service, advanceRemote } = await setup();
    await git(peer, "rm", "tracked.txt");
    await mkdir(join(peer, "tracked.txt", "nested"), { recursive: true });
    const path = "tracked.txt/nested/config.yml";
    const tip = await advanceRemote("replacement", "main", path);
    await expect(service.pull({ ...repo, ff_only })).resolves.toMatchObject({ fetched_sha: tip });
    expect(await readFile(join(root, path), "utf8")).toBe("replacement\n");
    expect(await git(root, "status", "--porcelain")).toBe("");
  });

  test("a directory replacement cannot remove an ignored descendant beside tracked files", async () => {
    const { root, peer, service, advanceRemote } = await setup();
    await mkdir(join(peer, "dir"));
    const before = await advanceRemote("tracked", "main", "dir/base");
    await service.pull({ ...repo, ff_only: true });
    await writeFile(join(root, ".git", "info", "exclude"), "dir/private\n");
    await writeFile(join(root, "dir", "private"), "local");
    await git(peer, "rm", "-r", "dir");
    await advanceRemote("replacement", "main", "dir");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_ERROR", message: expect.stringMatching(/ignored/) });
    expect(await git(root, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(join(root, "dir", "private"), "utf8")).toBe("local");
  });

  test("protects ignored files inside untracked directories without blocking safe siblings", async () => {
    const { root, peer, service, advanceRemote } = await setup();
    await mkdir(join(root, "mixed"));
    await mkdir(join(peer, "mixed"));
    await writeFile(join(root, ".git", "info", "exclude"), "mixed/private\n");
    await writeFile(join(root, "mixed", "private"), "local");
    await writeFile(join(root, "mixed", "untracked"), "draft");
    await advanceRemote("incoming", "danger", "mixed/private");
    await expect(service.pull({ ...repo, branch: "danger" })).rejects.toMatchObject({
      code: "GIT_ERROR", message: expect.stringMatching(/ignored/)
    });
    await git(peer, "rm", "mixed/private");
    await mkdir(join(peer, "mixed"), { recursive: true });
    await advanceRemote("safe", "main", "mixed/sibling");
    await expect(service.pull(repo)).resolves.toMatchObject({ ok: true });
    expect(await readFile(join(root, "mixed", "private"), "utf8")).toBe("local");
    expect(await readFile(join(root, "mixed", "untracked"), "utf8")).toBe("draft");
  });

  test("checks the computed merge destination when a local directory rename redirects an incoming file", async () => {
    const { root, peer, service, advanceRemote } = await setup();
    await mkdir(join(peer, "before"));
    await advanceRemote("tracked", "main", "before/base");
    await service.pull({ ...repo, ff_only: true });
    await git(root, "mv", "before", "after");
    await git(root, "commit", "-m", "rename directory");
    await writeFile(join(root, ".git", "info", "exclude"), "after/private\n");
    await writeFile(join(root, "after", "private"), "local");
    await advanceRemote("incoming", "main", "before/private");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_ERROR", message: expect.stringMatching(/ignored/) });
    expect(await readFile(join(root, "after", "private"), "utf8")).toBe("local");
    expect(await git(root, "status", "--porcelain")).toBe("");
  });

  test.each([true, false])("cannot merge a new file into a linked checkout (ff_only: %s)", async (ff_only) => {
    const { root, peer, service, base, advanceRemote } = await setup();
    const dir = "Nested 文件";
    const nested = join(root, dir);
    await git(root, "worktree", "add", "--detach", nested, base);
    await mkdir(join(peer, dir));
    await advanceRemote("incoming", "main", `${dir}/new.txt`);
    await expect(service.pull({ ...repo, ff_only })).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await git(nested, "status", "--porcelain")).toBe("");
    await expect(readFile(join(nested, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rejects an incoming path with a directory alias into another checkout", async () => {
    const { root, peer, service, base, advanceRemote } = await setup();
    const other = join(root, "..", "Other checkout");
    await git(root, "worktree", "add", "--detach", other, base);
    await symlink(other, join(root, "Alias"), "junction");
    await mkdir(join(peer, "Alias"));
    await advanceRemote("incoming", "main", "Alias/new.txt");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await git(other, "status", "--porcelain")).toBe("");
    await expect(readFile(join(other, "new.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([true, false])("cannot import private run state even when not ignored (ff_only: %s)", async (ff_only) => {
    const { root, peer, service, base, advanceRemote } = await setup();
    const dir = ".chatgpt/codex-runs/2026-12-27T000000Z-review";
    await mkdir(join(peer, dir), { recursive: true });
    await advanceRemote("untrusted", "main", `${dir}/review-gate.json`);
    await expect(service.pull({ ...repo, ff_only })).rejects.toMatchObject({ code: "INTERNAL_ARTIFACT_BLOCKED" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    await expect(readFile(join(root, dir, "review-gate.json"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("reports conflicting pulls without committing an automatic resolution", async () => {
    const { root, service, advanceRemote } = await setup();
    const local = await commitFile(root, "local");
    await advanceRemote();
    await git(root, "config", "branch.main.mergeOptions", "-X ours");
    await git(root, "config", "pull.twohead", "ours");
    await git(root, "config", "merge.default", "union");
    await expect(service.pull(repo)).rejects.toMatchObject({ code: "GIT_MERGE_CONFLICT" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(local);
    expect(await git(root, "diff", "--name-only", "--diff-filter=U")).toBe("tracked.txt");
  });

  test("stale expected HEAD prevents both a pull and a push", async () => {
    const { root, remote, service, base, advanceRemote } = await setup();
    const next = await advanceRemote();
    const input = { ...repo, expected_head_sha: next, branch: "main" };
    await expect(service.pull(input)).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.push(input)).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    expect(await git(remote, "rev-parse", "main")).toBe(next);
  });

  test("push publishes only HEAD to the designated branch despite mirror, refspec and tag defaults", async () => {
    const { root, remote, service, base } = await setup();
    const head = await commitFile(root, "local");
    await git(root, "branch", "unrelated");
    await git(root, "branch", head, base);
    await git(root, "tag", "-a", "v1", "-m", "release");
    await git(root, "config", "push.followTags", "true");
    await git(root, "config", "remote.origin.mirror", "true");
    await git(root, "config", "remote.origin.push", "+refs/heads/*:refs/heads/*");
    const branch = "team/only";
    expect(await service.push({ ...repo, branch, expected_head_sha: head })).toEqual({
      ok: true, remote: "origin", branch, head_sha: head, source_ref: "HEAD", source_sha: head, force_with_lease: false
    });
    expect(await git(remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(
      `refs/heads/main ${base}\nrefs/heads/team/only ${head}`
    );
  });

  test("compares and publishes an exact non-current local branch, independently of checkout HEAD", async () => {
    const { root, remote, service, base } = await setup();
    const source = "topic/选定";
    await git(root, "branch", source);
    const head = await commitFile(root, "not selected");
    await git(root, "tag", source, head);
    await git(root, "remote", "rename", "origin", "upstream");
    const input = { ...repo, remote: "upstream", branch: "published", source_ref: source };
    await expect(service.push({ ...input, expected_head_sha: base })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    await expect(service.push({ ...input, expected_source_sha: head })).rejects.toMatchObject({
      code: "GIT_HEAD_MISMATCH", diagnostics: { source_sha: base, expected_source_sha: head }
    });
    expect(await git(remote, "for-each-ref", "refs/heads/published")).toBe("");
    expect(await service.push({ ...input, expected_head_sha: head, expected_source_sha: base })).toEqual({
      ok: true, remote: "upstream", branch: "published", head_sha: head,
      source_ref: `refs/heads/${source}`, source_sha: base, force_with_lease: false
    });
    expect(await git(remote, "rev-parse", "published")).toBe(base);
    expect(await git(root, "rev-parse", "HEAD")).toBe(head);
    const cached = new GitService(root);
    expect(await cached.aheadBehind("published", `refs/heads/${source}`, "upstream")).toEqual({
      source_ref: `refs/heads/${source}`, source_sha: base, origin_ref: "refs/remotes/upstream/published", remote_sha: base,
      ahead: 0, behind: 0
    });
    expect(await cached.aheadBehind("published", "main", "upstream")).toMatchObject({ ahead: 1, behind: 0 });
  });

  test("explicit source does not require checkout HEAD, nor follow a symbolic or lookalike ref", async () => {
    const { root, service, base, remote } = await setup();
    const input = { ...repo, branch: "published" };
    await git(root, "symbolic-ref", "refs/heads/alias", "refs/heads/main");
    await git(root, "branch", "refs/heads/missing");
    await git(root, "symbolic-ref", "HEAD", "refs/heads/unborn");
    for (const source_ref of ["alias", "missing", "HEAD"]) {
      await expect(service.push({ ...input, source_ref })).rejects.toMatchObject({ code: "GIT_ERROR" });
    }
    expect(await git(remote, "for-each-ref", "refs/heads/published")).toBe("");
    expect(await service.push({ ...input, source_ref: "refs/heads/main" })).toMatchObject({
      source_sha: base, source_ref: "refs/heads/main", head_sha: undefined
    });
    expect(await git(remote, "rev-parse", "published")).toBe(base);
  });

  test.each(["refs/heads", "refs/tags"])("named actions never substitute a lookalike under %s", async (namespace) => {
    const { root, remote, service, base } = await setup("force-with-lease");
    const input = { ...repo, branch: "release" };
    const alias = `${namespace}/refs/heads/release`;
    await git(remote, "update-ref", alias, base);
    // A previously fetched tip must not be mistaken for a successful fresh fetch.
    await git(root, "update-ref", "refs/remotes/origin/release", base);
    const head = await commitFile(root, "local");
    for (const action of ["fetch", "pull", "push"] as const) {
      await expect(service[action](input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    }
    await expect(service.push({ ...input, force: true })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(root, "rev-parse", "HEAD")).toBe(head);
    expect(await git(remote, "show-ref", "--verify", "--hash", alias)).toBe(base);
    expect(await git(remote, "for-each-ref", "refs/heads/release")).toBe("");
  });

  test("reports exact up-to-date and fast-forward refs, including nested Unicode branches", async () => {
    const { root, service, base } = await setup();
    const input = { ...repo, branch: "team/révision" };
    await service.push(input);
    await expect(service.push(input)).resolves.toMatchObject({ head_sha: base });
    await expect(service.fetch(input)).resolves.toMatchObject({ fetched_sha: base });
    const head = await commitFile(root, "local");
    await expect(service.push(input)).resolves.toMatchObject({ head_sha: head });
    await expect(service.fetch(input)).resolves.toMatchObject({ fetched_sha: head });
  });

  test("force cannot overwrite a branch without a cached tip; an ordinary push can create one", async () => {
    const { root, remote, service, advanceRemote } = await setup("force-with-lease");
    const branch = "unseen";
    const other = await advanceRemote("other", branch);
    const head = await commitFile(root, "local");
    await expect(service.push({ ...repo, branch, force: true })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "rev-parse", branch)).toBe(other);
    await service.push({ ...repo, branch: "new" });
    expect(await git(remote, "rev-parse", "new")).toBe(head);
  });

  test("neither a stale lease nor a normal push can overwrite a diverged branch; a fresh explicit lease can", async () => {
    const { root, remote, service, advanceRemote } = await setup("force-with-lease");
    const head = await commitFile(root, "local");
    const other = await advanceRemote();
    const input = { ...repo, branch: "main" };
    await expect(service.push({ ...input, force: true })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "rev-parse", "main")).toBe(other);
    await service.fetch(input);
    await git(root, "config", "remote.origin.mirror", "true");
    await git(root, "config", "remote.origin.push", "+refs/heads/main:refs/heads/main");
    await expect(service.push(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "rev-parse", "main")).toBe(other);
    expect(await service.push({ ...input, force: true })).toMatchObject({ head_sha: head, force_with_lease: true });
    expect(await git(remote, "rev-parse", "main")).toBe(head);
  });

  test.each(["replace", "grafts"])("a normal push ignores local ancestry rewritten by %s", async (mode) => {
    const { root, remote, service, advanceRemote } = await setup();
    const head = await commitFile(root, "local");
    const other = await advanceRemote();
    await service.fetch(repo);
    if (mode === "replace") await git(root, "replace", "--graft", head, other);
    else await writeFile(join(root, ".git", "info", "grafts"), `${head} ${other}\n`);
    expect(await git(root, "rev-parse", "HEAD^")).toBe(other);
    await expect(service.push({ ...repo, branch: "main" })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "rev-parse", "main")).toBe(other);
  });

  test("neither parent repository discovery nor a remote name matching a local path broadens the target", async () => {
    const { root, service } = await setup();
    const nested = join(root, "nested");
    await mkdir(nested);
    const child = await remoteService(nested, ship);
    await expect(child.fetch(repo)).rejects.toMatchObject({ code: "GIT_ERROR" });
    await git(root, "init", "--bare", "nearby");
    const input = { ...repo, remote: "nearby", branch: "main" };
    await expect(service.push(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    await git(root, "config", "remote.nearby.fetch", "+refs/heads/*:refs/remotes/nearby/*");
    await expect(service.push(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(join(root, "nearby"), "for-each-ref")).toBe("");
  });

  test("tracking updates cannot be redirected to a local branch", async () => {
    const { root, remote, base, service, advanceRemote } = await setup();
    await advanceRemote();
    await git(root, "branch", "unrelated");
    await git(root, "symbolic-ref", "refs/remotes/origin/main", "refs/heads/unrelated");
    const input = { ...repo, branch: "main" };
    await expect(service.fetch(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    await expect(service.push(input)).rejects.toMatchObject({ code: "GIT_ERROR" });
    await service.fetch(repo);
    expect(await git(root, "rev-parse", "unrelated")).toBe(base);
    await git(root, "config", "remote.origin.fetch", "+refs/heads/*:refs/heads/*");
    await expect(service.push({ ...repo, branch: "new" })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "for-each-ref", "refs/heads/new")).toBe("");
  });

  test("push cannot update an unchecked symbolic tracking ref via a renamed mapping", async () => {
    const { root, remote, base, service } = await setup();
    await git(root, "branch", "unrelated");
    await commitFile(root, "local");
    await git(root, "symbolic-ref", "refs/remotes/origin/other", "refs/heads/unrelated");
    await git(root, "config", "remote.origin.fetch", "+refs/heads/release:refs/remotes/origin/other");
    await expect(service.push({ ...repo, branch: "release" })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(root, "rev-parse", "unrelated")).toBe(base);
    expect(await git(remote, "for-each-ref", "refs/heads/release")).toBe("");
  });

  test("rejects a push remote with multiple destinations before updating either one", async () => {
    const { root, remote, service } = await setup();
    const second = join(root, "second.git");
    await git(root, "init", "--bare", second);
    await git(root, "config", "--add", "remote.origin.pushurl", remote);
    await git(root, "config", "--add", "remote.origin.pushurl", second);
    await expect(service.push({ ...repo, branch: "release" })).rejects.toMatchObject({ code: "GIT_ERROR" });
    expect(await git(remote, "for-each-ref", "refs/heads/release")).toBe("");
    expect(await git(second, "for-each-ref")).toBe("");
  });

  test("transport errors do not leak remote URLs in messages or diagnostics", async () => {
    const { root, service } = await setup();
    const marker = "private-transport-canary";
    await git(root, "remote", "add", "broken", join(root, marker));
    for (const action of ["fetch", "pull", "push"] as const) {
      const error = await service[action]({ ...repo, remote: "broken", branch: "main" }).catch((err: unknown) => err);
      expect(error).toMatchObject({ code: "GIT_ERROR" });
      expect(`${String(error)} ${JSON.stringify(error)}`).not.toContain(marker);
    }
  });
});
