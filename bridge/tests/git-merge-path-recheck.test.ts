import { lstat, mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test, vi } from "vitest";
import { assertWorktreePaths } from "../src/services/git-operation-safety.js";
import { GitRemoteService } from "../src/services/git-remote-service.js";
import { runProcessWithTail } from "../src/services/process-exec.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";
import { createTempDirectory, removeRepoFixture } from "./fixtures/repo-fixture.js";

vi.mock("../src/services/process-exec.js", { spy: true });
vi.mock("../src/services/git-operation-safety.js", { spy: true });

async function setup(onTestFinished: (cleanup: () => Promise<void>) => void) {
  const sandbox = await createTempDirectory("bridge-merge-recheck-");
  onTestFinished(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await removeRepoFixture(sandbox);
  });
  vi.stubEnv("HOME", sandbox);
  vi.stubEnv("XDG_CONFIG_HOME", sandbox);
  const fixture = await createGitRemoteFixture(sandbox);
  const repo_id = "fixture";
  const registry = await RootRegistry.fromConfig({ repos: [{
    repo_id, display_name: "Fixture", root: fixture.root,
    operations: { enabled: true, git_stage_enabled: true, git_commit_enabled: true, cleanup_enabled: true }
  }] });
  const service = new GitRemoteService(registry.bind(repo_id));
  return { ...fixture, repo_id, service, sandbox };
}

test("pull checks merge parent paths after the final tracked status check", async ({ onTestFinished }) => {
  const { root, base, advanceRemote, repo_id, service, sandbox } = await setup(onTestFinished);
  const runner = vi.mocked(runProcessWithTail);
  const directory = join(root, "incoming");
  await mkdir(directory);
  await mkdir(join(sandbox, "peer", "incoming"));
  await advanceRemote("incoming", "main", "incoming/file.txt");

  const actual = await vi.importActual<typeof import("../src/services/process-exec.js")>("../src/services/process-exec.js");
  let cleanChecks = 0;
  runner.mockImplementation(async request => {
    if (request.args.includes("merge")) throw new Error("Merge must not start after the replacement.");
    const result = await actual.runProcessWithTail(request);
    if (request.args[0] === "status" && request.args.includes("--untracked-files=no") && ++cleanChecks === 2) {
      await rename(directory, join(sandbox, "original"));
      await mkdir(directory);
      await writeFile(join(directory, ".git"), "gitdir: ../.git/worktrees/local\n");
    }
    return result;
  });

  await expect(service.pull({ repo_id, ff_only: true })).rejects.toMatchObject({
    code: "UNSUPPORTED_FILE_TYPE", diagnostics: { opaque_parent: "incoming" }
  });
  expect(cleanChecks).toBe(2);
  expect(runner.mock.calls.some(([request]) => request.args.includes("merge"))).toBe(false);
  expect(await git(root, "rev-parse", "HEAD")).toBe(base);
  await expect(lstat(join(directory, "file.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("pull rejects a checkout switch at the same HEAD during path validation", async ({ onTestFinished }) => {
  const { root, base, advanceRemote, repo_id, service } = await setup(onTestFinished);
  await git(root, "branch", "other");
  await advanceRemote();
  const actual = await vi.importActual<typeof import("../src/services/git-operation-safety.js")>(
    "../src/services/git-operation-safety.js"
  );
  vi.mocked(assertWorktreePaths).mockImplementationOnce(async (...args) => {
    const result = await actual.assertWorktreePaths(...args);
    await git(root, "switch", "other");
    return result;
  });
  await expect(service.pull({ repo_id, ff_only: true })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
  expect(await git(root, "branch", "--show-current")).toBe("other");
  expect(await git(root, "rev-parse", "HEAD")).toBe(base);
});
