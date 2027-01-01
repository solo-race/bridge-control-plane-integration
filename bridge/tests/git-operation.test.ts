import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { mkdir, mkdtemp, open, readFile, readdir, rename, rm, symlink, writeFile } from "node:fs/promises";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { GitStartInputSchema, type GitOperationInput } from "../src/contracts/git-remote.contract.js";
import { readGitOperation, startGitOperation } from "../src/services/git-operation.js";
import { GitRemoteService } from "../src/services/git-remote-service.js";
import * as processExec from "../src/services/process-exec.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { gitOperationHandler, gitPushHandler, gitStartHandler } from "../src/tools/handlers/developer.js";
import { commitFile, createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";

const ship = { enabled: true, git_stage_enabled: true, git_commit_enabled: true, cleanup_enabled: true };
const id = { repo_id: "demo", operation_id: "push_001" };

async function setup() {
  const sandbox = await mkdtemp(join(tmpdir(), "bridge git transfer-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  });
  vi.stubEnv("HOME", sandbox);
  vi.stubEnv("USERPROFILE", sandbox);
  vi.stubEnv("XDG_CONFIG_HOME", sandbox);
  expect(homedir()).toBe(sandbox);
  const fixture = await createGitRemoteFixture(sandbox);
  const repos = [
    { repo_id: id.repo_id, display_name: "Demo", root: fixture.root, operations: ship },
    { repo_id: "peer", display_name: "Other", root: join(sandbox, "peer") }
  ];
  const registry = await RootRegistry.fromConfig({ repos });
  return { ...fixture, sandbox, repos, registry };
}

async function finished(registry: RootRegistry, input: GitOperationInput) {
  return vi.waitFor(async () => {
    const result = await readGitOperation(registry, input);
    expect(result.completed_at).toBeDefined();
    return result;
  }, { timeout: 10_000 });
}

describe("tracked Git transfers", { timeout: 20_000 }, () => {
  test.each(["inline", "tracked"])("rejects a replaced root immediately before %s transport", async mode => {
    const { registry, root, remote, sandbox } = await setup();
    const moved = root + "-original";
    const replacement = root + "-replacement";
    await git(sandbox, "clone", "--no-hardlinks", remote, replacement);
    const original = processExec.runProcessWithTail;
    const run = vi.spyOn(processExec, "runProcessWithTail").mockImplementation(async input => {
      const result = await original(input);
      if (input.args[0] === "rev-parse" && input.args.includes("HEAD^{commit}")) {
        await rename(root, moved);
        await rename(replacement, root);
      }
      return result;
    });
    try {
      const request = { action: "push", branch: "replaced-root" } as const;
      const context = { registry };
      if (mode === "inline") {
        await expect(gitPushHandler({ repo_id: id.repo_id, branch: request.branch }, context)).resolves.toMatchObject({
          isError: true, structuredContent: { error: { code: "SYMLINK_ESCAPE_REJECTED" } }
        });
      } else {
        await startGitOperation(registry, { ...id, request });
        const dir = join(sandbox, ".local", "state", "codex-workspace", "git");
        await vi.waitFor(async () => expect((await readdir(dir)).some(file => file.endsWith(".result.json"))).toBe(true));
        await rename(root, replacement);
        await rename(moved, root);
        expect(await finished(registry, id)).toMatchObject({
          status: "failed", error: { code: "SYMLINK_ESCAPE_REJECTED", retryable: false }
        });
      }
      expect(await git(remote, "for-each-ref", "refs/heads/replaced-root")).toBe("");
      expect(run.mock.calls.some(([input]) => input.args.includes("push"))).toBe(false);
    } finally {
      run.mockRestore();
    }
  });

  test("denies unauthorized push modes before reserving a tracked action", async () => {
    const { registry, repos, remote, base, root } = await setup();
    const noPush = await RootRegistry.fromConfig({ repos: [
      { ...repos[0], operations: { ...ship, git_push_mode: "disabled" } }
    ] });
    const request = { action: "push", branch: "main" } as const;
    await commitFile(root, "local only");
    await expect(startGitOperation(noPush, { ...id, request })).rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    await expect(startGitOperation(registry, { ...id, request: { ...request, force: true } }))
      .rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    await expect(readGitOperation(registry, id)).rejects.toThrow(/No verifiable/);
    expect(await git(remote, "rev-parse", "main")).toBe(base);
  });

  test("one claim across two registries, independent of MCP cancellation, with a durable pinned source and destination", async () => {
    const { registry, root, remote, base, repos } = await setup();
    const other = await RootRegistry.fromConfig({ repos });
    await git(root, "branch", "review", base);
    const head = await commitFile(root, "not for release");
    const request = { action: "push", source_ref: "review", expected_source_sha: base, branch: "release" } as const;
    const abort = new AbortController();
    const attempts = await Promise.all([registry, other].map(reg =>
      gitStartHandler({ ...id, request }, { registry: reg }, abort.signal)));
    abort.abort();
    expect(attempts.filter(r => !r.isError)).toHaveLength(1);
    expect(attempts.find(r => !r.isError)?.structuredContent).toMatchObject({ ...id, request, status: "running" });
    expect(attempts.find(r => r.isError)?.structuredContent).toMatchObject({
      error: { code: "GIT_ERROR", message: expect.stringContaining("repo_git_operation"), retryable: false }
    });
    const success = await finished(other, id);
    expect(success).toMatchObject({
      ...id, status: "succeeded", request,
      result: { remote: "origin", branch: "release", head_sha: head, source_ref: "refs/heads/review", source_sha: base }
    });
    expect(Date.parse(success.deadline_at) - Date.parse(success.started_at)).toBe(900_000);
    expect(await git(remote, "rev-parse", "release")).toBe(base);
    await expect(startGitOperation(registry, { ...id, request: { ...request, branch: "another" } }))
      .rejects.toThrow(/already reserved/);
    expect(await git(remote, "for-each-ref", "refs/heads/another")).toBe("");
    expect((await gitOperationHandler(id, { registry })).structuredContent).toEqual(success);
    expect(await gitOperationHandler({ ...id, repo_id: "peer" }, { registry })).toMatchObject({
      isError: true, structuredContent: { error: { retryable: false } }
    });
    expect(JSON.stringify(success)).not.toContain(root);
    expect(await git(root, "status", "--porcelain")).toBe("");
  });

  test("records the exact fetch / pull result, and preflight failures without modifying the checkout", async () => {
    const { registry, root, base, advanceRemote } = await setup();
    const next = await advanceRemote();
    for (const action of ["fetch", "pull"] as const) {
      const input = { ...id, operation_id: action };
      await startGitOperation(registry, { ...input, request: { action, branch: "main" } });
      const receipt = await finished(registry, input);
      expect(receipt).toMatchObject({ status: "succeeded", result: { fetched_sha: next, branch: "main", remote: "origin" } });
      if (action === "pull") {
        expect(receipt.result).toMatchObject({ head_before: base, head_after: await git(root, "rev-parse", "HEAD"), strategy: "no-ff" });
      }
    }
    const input = { ...id, request: { action: "push", branch: "stale", expected_head_sha: base } } as const;
    await startGitOperation(registry, input);
    expect(await finished(registry, id)).toMatchObject({
      status: "failed", error: { code: "GIT_HEAD_MISMATCH", retryable: false }
    });
    await expect(startGitOperation(registry, input)).rejects.toThrow(/already reserved/);
  });

  test("kills a long push, reports uncertainty, and does not execute a second write", async () => {
    const { registry, root, remote, sandbox } = await setup();
    const marker = join(root, ".git", "attempts");
    await writeFile(join(root, ".git", "hooks", "pre-push"), [
      "#!/bin/sh", "echo attempt >> .git/attempts", "sleep 30"
    ].join("\n"), { mode: 0o755 });
    const input = { ...id, timeout_ms: 3_000, request: { action: "push", branch: "timed-out" } } as const;
    const start = await startGitOperation(registry, input);
    await vi.waitFor(async () => expect((await readFile(marker, "utf8")).trim()).toBe("attempt"), { timeout: 4_000 });
    const dir = join(sandbox, ".local", "state", "codex-workspace", "git");
    const [claim] = await readdir(dir);
    // A pending query may hold the claim open while the worker finishes.
    // On Windows, replacing an open destination can lose the terminal receipt.
    const reader = await open(join(dir, claim), "r");
    try {
      const results = await Promise.all([finished(registry, id), finished(registry, id)]);
      expect(results[0]).toMatchObject({
        status: "unknown", error: { code: "GIT_TIMEOUT", retryable: false }
      });
      expect(results[1]).toEqual(results[0]);
      expect(JSON.parse(await reader.readFile("utf8"))).toEqual(start);
      expect(JSON.parse(await readFile(join(dir, claim), "utf8"))).toEqual(start);
    } finally {
      await reader.close();
    }
    await expect(startGitOperation(registry, input)).rejects.toThrow(/already reserved/);
    expect((await readFile(marker, "utf8")).trim()).toBe("attempt");
    expect(await git(remote, "for-each-ref", "refs/heads/timed-out")).toBe("");
  });

  test("unconfirmed or expired writes do not become successes or leak transport diagnostics", async () => {
    const { registry, root, sandbox } = await setup();
    const badUrl = join(sandbox, "not-a-remote-private");
    await git(root, "remote", "set-url", "origin", badUrl);
    const input = { ...id, request: { action: "push", branch: "release" } } as const;
    const start = await startGitOperation(registry, input);
    const error = await finished(registry, id);
    expect(error).toMatchObject({ status: "unknown", error: { code: "GIT_ERROR", retryable: false } });
    expect(JSON.stringify(error)).not.toContain("not-a-remote-private");
    const dir = join(sandbox, ".local", "state", "codex-workspace", "git");
    const [claim, result] = (await readdir(dir)).sort();
    expect(result).toMatch(/\.result\.json$/);
    // Either record is enough to prevent replay, even if the other is lost.
    await rm(join(dir, claim));
    expect(await readGitOperation(registry, id)).toEqual(error);
    await expect(startGitOperation(registry, input)).rejects.toThrow(/already reserved/);
    // A Bridge crash leaves the original durable claim but no terminal update.
    await writeFile(join(dir, claim), JSON.stringify({ ...start, deadline_at: new Date(0).toISOString() }));
    await rm(join(dir, result));
    expect(await readGitOperation(registry, id)).toMatchObject({
      status: "unknown", error: { code: "GIT_RECEIPT_MISSING", retryable: false }
    });
    await expect(startGitOperation(registry, input)).rejects.toThrow(/already reserved/);
  });

  test("successful Git transport is not replayed when the terminal receipt directory is replaced", async () => {
    const { registry, root, remote, sandbox } = await setup();
    const dir = join(sandbox, ".local", "state", "codex-workspace", "git");
    const moved = dir + "-moved";
    const exposed = join(root, "exposed");
    await mkdir(exposed);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const original = GitRemoteService.prototype.push;
    const push = vi.spyOn(GitRemoteService.prototype, "push").mockImplementationOnce(async function (
      this: GitRemoteService, args
    ) {
      const result = await original.call(this, args);
      await rename(dir, moved);
      await symlink(exposed, dir, process.platform === "win32" ? "junction" : "dir");
      return result;
    });
    try {
      const input = { ...id, request: { action: "push", branch: "release" } } as const;
      const start = await startGitOperation(registry, input);
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("git_receipt_write_failed")));
      expect(await git(remote, "rev-parse", "release")).toBe(await git(root, "rev-parse", "HEAD"));
      expect(await readdir(exposed)).toEqual([]);
      await expect(readGitOperation(registry, input)).rejects.toMatchObject({
        diagnostics: { reason: "GIT_RECEIPT_PATH_REJECTED" }
      });
      await rm(dir);
      await rename(moved, dir);
      const [claim] = await readdir(dir);
      await writeFile(join(dir, claim), JSON.stringify({ ...start, deadline_at: new Date(0).toISOString() }));
      expect(await readGitOperation(registry, input)).toMatchObject({
        status: "unknown", error: { code: "GIT_RECEIPT_MISSING", retryable: false }
      });
      await expect(startGitOperation(registry, input)).rejects.toThrow(/already reserved/);
      expect(push).toHaveBeenCalledTimes(1);
    } finally {
      push.mockRestore();
      log.mockRestore();
    }
  });

  test("requires ship mode, a private receipt path, and a bounded exact Git request", async () => {
    const { registry, sandbox, repos } = await setup();
    const request = { action: "push", branch: "release" } as const;
    const input = { ...id, request };
    await expect(startGitOperation(registry, { ...input, repo_id: "peer" })).rejects.toMatchObject({ code: "OPERATIONS_DISABLED" });
    const exposed = join(sandbox, ".local");
    await mkdir(exposed);
    const untrusted = await RootRegistry.fromConfig({ repos: [...repos, { repo_id: "exposed", display_name: "State", root: exposed }] });
    await expect(startGitOperation(untrusted, input)).rejects.toThrow(/outside all registered/);
    for (const extra of [
      { request: { ...request, repo_id: "peer" } }, { request: { action: "pull", force: true } },
      { request: { ...request, source_ref: "refs/tags/v1" } }, { request: { action: "push" } },
      { request: { action: "fetch", args: ["--all"] } }, { operation_id: "../escape" },
      { timeout_ms: 999 }, { timeout_ms: 1_800_001 }, { cwd: sandbox }
    ]) {
      expect(GitStartInputSchema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });
});
