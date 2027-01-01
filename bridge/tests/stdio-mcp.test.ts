import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest";
import { STDIO_SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { resolveRunnerStartup } from "../src/runner/runner-config.js";
import { DelegationRunDiscovery } from "../src/runner/runner-discovery.js";
import { progressAdmittedRun } from "../src/runner/runner-progress.js";
import { toolContracts } from "../src/tools/contracts.js";
import { CANONICAL_TOOL_ORDER, toolRegistry } from "../src/tools/registry.js";
import { STDIO_TOOL_PROFILE } from "../src/tools/stdio-tool-profile.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { commitFile, createGitRemoteFixture, git } from "./fixtures/git-remote-fixture.js";

/**
 * The native stdio adapter is exercised through the tsx loader against the
 * source entrypoint so the tests cover the real child process boundary
 * (stdin/stdout JSON-RPC, stderr diagnostics, exit codes) without depending on
 * a built dist/ tree.
 */
const STDIO_ENTRYPOINT = resolve(process.cwd(), "src", "cli", "stdio-mcp.ts");
const STDIO_ARGS = ["--import", "tsx", STDIO_ENTRYPOINT];
const SPAWN_TIMEOUT_MS = 30_000;

const openClients = new Set<Client>();
const childProcesses = new Set<ChildProcess>();

afterEach(async () => {
  await Promise.all([...openClients].map((client) => client.close().catch(() => undefined)));
  openClients.clear();

  for (const child of childProcesses) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
  childProcesses.clear();
});

describe("stdio MCP adapter", () => {
  test("exposes exactly the canonical default-tier tools in canonical order", () => {
    const profileNames = STDIO_TOOL_PROFILE.map((tool) => tool.name);
    const exposed = new Set<string>(profileNames);
    const canonicalOrder = new Set<string>(CANONICAL_TOOL_ORDER);

    expect(profileNames.length).toBeGreaterThan(0);
    expect(new Set(profileNames).size).toBe(profileNames.length);
    expect(profileNames.filter((name) => !canonicalOrder.has(name))).toEqual([]);
    expect(profileNames).toEqual([...CANONICAL_TOOL_ORDER].filter((name) => exposed.has(name)));

    for (const tool of STDIO_TOOL_PROFILE) {
      expect(tool.tier).toBe("default");
    }
    for (const tool of toolRegistry) {
      expect(exposed.has(tool.name)).toBe(tool.tier === "default");
    }

    const specialistSamples = [
      "repo_prepare_patchset",
      "repo_code_index",
      "repo_git_ahead_behind",
      "repo_prepare_codex_task",
      "repo_agent_runs",
      "repo_agent_operation",
      "repo_write_codex_task"
    ];
    for (const name of specialistSamples) {
      expect(toolRegistry.some((tool) => tool.name === name && tool.tier === "specialist")).toBe(true);
      expect(exposed.has(name)).toBe(false);
    }

    for (const name of profileNames) {
      expect(STDIO_SERVER_INSTRUCTIONS).not.toContain(name);
    }
  });

  test("serves the compact profile and keeps repository selection server-authoritative", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    const repoRoot = join(sandbox, "repo with spaces");
    const decoyRoot = join(sandbox, "decoy");
    await mkdir(repoRoot, { recursive: true });
    await mkdir(decoyRoot, { recursive: true });
    await writeFile(join(repoRoot, "README.md"), "# Fixture repository\n", "utf8");
    await writeFile(join(decoyRoot, "README.md"), "# Decoy repository\n", "utf8");
    const configPath = await writeConfig(sandbox, "config.json", [
      { repo_id: "fixture", display_name: "Fixture", root: repoRoot }
    ]);

    const client = await connectStdioServer(configPath);

    expect(client.getServerVersion()).toMatchObject({ name: "gpt-repo-mcp" });
    expect(client.getInstructions()).toBe(STDIO_SERVER_INSTRUCTIONS);

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toEqual(STDIO_TOOL_PROFILE.map((tool) => tool.name));

    const roots = await client.callTool({ name: "repo_list_roots", arguments: {} });
    expect(roots.isError).toBeUndefined();
    const { repos } = toolContracts.repo_list_roots.output.parse(roots.structuredContent);
    expect(repos).toHaveLength(1);
    expect(repos[0]).toMatchObject({ repo_id: "fixture", display_name: "Fixture" });
    expect(repos[0]!.root.replace(/\\/g, "/")).toMatch(/\/repo with spaces$/);

    const fetched = await client.callTool({
      name: "repo_fetch_file",
      arguments: {
        repo_id: "fixture",
        path: "README.md",
        repo_root: decoyRoot,
        cwd: decoyRoot,
        config: join(decoyRoot, "config.json")
      }
    });
    expect(fetched.isError).toBeUndefined();
    const file = toolContracts.repo_fetch_file.output.parse(fetched.structuredContent);
    expect(file.path).toBe("README.md");
    expect(file.text).toContain("Fixture repository");
    expect(file.text).not.toContain("Decoy repository");
  }, SPAWN_TIMEOUT_MS);

  test("ships explicit Git actions on the default profile without an extra authorization step", async () => {
    const { client, root, remote, base, advanceRemote } = await connectGitFixture();
    const next = await advanceRemote();
    // Discovery makes the SDK validate structuredContent even on tool errors.
    await client.listTools();
    const call = (name: string, args: Record<string, unknown> = {}) =>
      client.callTool({ name, arguments: { repo_id: "ship", ...args } });

    for (const name of ["repo_git_fetch", "repo_git_pull", "repo_git_push"]) {
      const denied = await call(name, { repo_id: "write", branch: "main" });
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toMatchObject({ ok: false, error: { code: "OPERATIONS_DISABLED" } });
      expect((await call(name, { branch: "main", args: ["--all"] })).isError).toBe(true);
    }
    expect((await call("repo_git_push")).isError).toBe(true);
    expect((await call("repo_policy_explain")).structuredContent).toMatchObject({
      operations: { git_remote_available: true, validation_enabled: false }
    });

    const fetch = await call("repo_git_fetch", { branch: "main" });
    expect(toolContracts.repo_git_fetch.output.parse(fetch.structuredContent)).toMatchObject({ fetched_sha: next });
    expect(await git(root, "rev-parse", "HEAD")).toBe(base);
    const pull = await call("repo_git_pull", { expected_head_sha: base });
    const merged = toolContracts.repo_git_pull.output.parse(pull.structuredContent);
    expect(merged).toMatchObject({ strategy: "no-ff", head_before: base, fetched_sha: next });
    expect(await git(root, "show", "-s", "--format=%P", merged.head_after)).toBe(`${base} ${next}`);
    const branch = "review/選定";
    const push = await call("repo_git_push", { branch, expected_head_sha: merged.head_after });
    expect(toolContracts.repo_git_push.output.parse(push.structuredContent)).toEqual({
      ok: true, remote: "origin", branch, head_sha: merged.head_after,
      source_ref: "HEAD", source_sha: merged.head_after, force_with_lease: false
    });
    expect(await git(remote, "rev-parse", branch)).toBe(merged.head_after);
    expect(await git(remote, "rev-parse", "main")).toBe(next);

    const stale = await call("repo_git_push", { branch, expected_head_sha: base });
    expect(stale).toMatchObject({
      isError: true,
      structuredContent: {
        ok: false,
        error: { code: "GIT_HEAD_MISMATCH", diagnostics: { expected_head_sha: base, head_sha: merged.head_after } }
      }
    });
    await commitFile(root, "local");
    const upstream = await advanceRemote("remote");
    expect(await call("repo_git_push", { branch: "main" })).toMatchObject({
      isError: true, structuredContent: { ok: false, error: { code: "GIT_ERROR" } }
    });
    expect(await git(remote, "rev-parse", "main")).toBe(upstream);
    expect(await call("repo_git_pull")).toMatchObject({
      isError: true, structuredContent: { ok: false, error: { code: "GIT_MERGE_CONFLICT" } }
    });
    expect(await git(root, "status", "--porcelain")).toBe("UU tracked.txt");
  }, SPAWN_TIMEOUT_MS);

  test("tracks a non-HEAD Git push and reads the same receipt without repeating the write", async () => {
    const { client, root, remote, base } = await connectGitFixture();
    await git(root, "branch", "release", base);
    const head = await commitFile(root, "newer main");
    await client.listTools();
    const operation_id = "publish-main-01";
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: { repo_id: "ship", ...args } });
    const branches = await call("repo_git_branches", {});
    expect(branches.structuredContent).toMatchObject({
      branches: expect.arrayContaining([{ branch: "release", sha: base }]),
      worktrees: [{ repo_id: "ship", branch: "main", head_sha: head, stage_commit_enabled: true }]
    });
    const request = { action: "push", source_ref: "refs/heads/release", expected_source_sha: base, branch: "review" };
    const start = await call("repo_git_start", { operation_id, request });
    expect(start.structuredContent).toMatchObject({ operation_id, status: "running", request });
    const receipt = await vi.waitFor(async () => {
      const result = await call("repo_git_operation", { operation_id });
      expect(result.structuredContent).toMatchObject({
        operation_id, status: "succeeded", result: { branch: "review", source_sha: base, head_sha: head }
      });
      return result.structuredContent;
    }, { timeout: 10_000 });
    expect(await call("repo_git_start", { operation_id, request })).toMatchObject({
      isError: true, structuredContent: { ok: false, error: { retryable: false, code: "GIT_ERROR" } }
    });
    expect((await call("repo_git_operation", { operation_id })).structuredContent).toEqual(receipt);
    expect(await git(remote, "rev-parse", "review")).toBe(base);
    expect(await git(root, "rev-parse", "HEAD")).toBe(head);
  }, SPAWN_TIMEOUT_MS);

  test.skipIf(process.platform === "win32")("cancels a Git push during a local pre-push hook", async () => {
    const { client, root, remote } = await connectGitFixture();
    const gitDir = join(root, ".git");
    // Wait for Git itself to exit, not just for the client to stop waiting.
    await writeFile(join(gitDir, "hooks", "pre-push"), [
      "#!/bin/sh",
      "echo $PPID > .git/push-pid",
      "sleep 10"
    ].join("\n"), { mode: 0o755 });
    const controller = new AbortController();
    const push = client.callTool({
      name: "repo_git_push", arguments: { repo_id: "ship", branch: "cancelled" }
    }, undefined, { signal: controller.signal });
    const pid = await vi.waitFor(async () => {
      const value = await readFile(join(gitDir, "push-pid"), "utf8");
      expect(value).toMatch(/^\d+\s*$/);
      return Number(value);
    }, { timeout: 5_000 });
    controller.abort();
    await expect(push).rejects.toThrow(/abort/i);
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 5_000 });
    expect(await git(remote, "for-each-ref", "refs/heads/cancelled")).toBe("");
  }, SPAWN_TIMEOUT_MS);

  test("adds only the six delegation tools with --enable-delegation", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = await writeConfig(sandbox, "config.json", []);
    const client = await connectStdioServer(configPath, "--enable-delegation");
    const { tools } = await client.listTools();
    const delegation = ["repo_prepare_codex_task", "repo_write_codex_task", "repo_agent_runs", "repo_agent_operation", "repo_codex_review", "repo_cancel_codex_task"];
    expect(tools.map((tool) => tool.name)).toEqual(
      toolRegistry.filter((tool) => tool.tier === "default" || delegation.includes(tool.name)).map((tool) => tool.name)
    );
    expect(tools.find((tool) => tool.name === "repo_write_codex_task")?.annotations)
      .toMatchObject({ readOnlyHint: false, destructiveHint: true });
  }, SPAWN_TIMEOUT_MS);

  test("queues a Pi review and reads the mock worker's report in the same stdio session", async ({ onTestFinished }) => {
    const sandbox = await realpath(await mkdtemp(join(tmpdir(), "gpt-repo-stdio-pi-")));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const root = join(sandbox, "repo");
    await mkdir(join(root, "src"), { recursive: true });
    await writeFile(join(root, "src/app.ts"), "export const value = 1;\n");
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init");
    git("add", "src");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "initial");

    const plane = await createFakeControlPlane({
      directory: sandbox, scenario: "pi-readonly-review", piProject: { id: "mock-pi", cwd: root },
      statusSequence: ["running", "completed"], recommendedPollAfterSeconds: 0
    });
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, JSON.stringify({
      repos: [{
        repo_id: "fixture", display_name: "Fixture", root, pi_project_id: "mock-pi",
        writes: { enabled: true, allowed_globs: [".chatgpt/codex-runs/**"] }
      }],
      delegation_runner: {
        enabled: true, repos: ["fixture"], control_plane: { executable: plane.executablePath }
      }
    }));

    const client = await connectStdioServer(configPath, "--enable-delegation");
    await client.listTools();
    const task = {
      repo_id: "fixture",
      prompt: "Review src/app.ts and report findings without editing the source.",
      forbidden_paths: ["src/**"],
      runner: { mode: "queued", requested_runner: "pi_rpc" }
    };
    const preview = await client.callTool({ name: "repo_prepare_codex_task", arguments: task });
    const prepared = toolContracts.repo_prepare_codex_task.output.parse(preview.structuredContent);
    expect(prepared.authorization.effective_scope).toEqual([]);
    await expect(access(join(root, prepared.manifest_path))).rejects.toMatchObject({ code: "ENOENT" });

    // The MCP host approves the side-effecting write separately from the preview.
    const write = await client.callTool({
      name: "repo_write_codex_task", arguments: { ...task, run_id: prepared.run_id }
    });
    const written = toolContracts.repo_write_codex_task.output.parse(write.structuredContent);
    expect(written.run_id).toBe(prepared.run_id);
    expect(await plane.readLaunches()).toEqual([]);

    const startup = await resolveRunnerStartup({ configPath });
    if (!startup.enabled) throw new Error(startup.reason);
    const { registry, settings } = startup;
    const scan = await new DelegationRunDiscovery({ registry, repoIds: settings.repoIds }).scan();
    const candidate = scan.repos[0]!.candidates[0]!;
    expect(candidate).toMatchObject({ kind: "queued", runId: written.run_id });
    const consumer = new DelegationConsumer({ registry, controlPlane: settings.controlPlane });
    onTestFinished(() => consumer.close());
    const summary = "Reviewed src/app.ts: no defects found in the exported constant.";
    const outcome = await progressAdmittedRun(consumer, candidate, {
      signal: new AbortController().signal,
      onIdle: async () => {
        await expect(access(join(root, written.result_json_path))).rejects.toMatchObject({ code: "ENOENT" });
      }
    });
    expect(outcome).toEqual({ kind: "terminal", status: "completed" });
    expect((await plane.readCalls()).slice(0, 2)).toMatchObject([
      { name: "codex_get_worker_status", args: { runner: "pi_rpc" } },
      { name: "codex_submit_task", args: { runner: "pi_rpc", worker_admission: "require_compatible" } }
    ]);

    const status = await client.callTool({
      name: "repo_agent_runs", arguments: written.next_tool_payloads!.repo_agent_runs
    });
    const { run } = toolContracts.repo_agent_runs.output.parse(status.structuredContent);
    expect(run).toMatchObject({
      run_id: written.run_id, effective_status: "completed", result_presence: { result_json: false, reviewable: true },
      status: {
        runner: "pi_rpc", changed_paths: [],
        execution: { outcome: "completed", report: summary, tests: "not_observed" }
      }
    });
    const frozen = await client.callTool({
      name: "repo_codex_review", arguments: { repo_id: written.repo_id, run_id: written.run_id }
    });
    expect(toolContracts.repo_codex_review.output.parse(frozen.structuredContent)).toMatchObject({
      run_id: written.run_id, status: "completed", changed_paths: [],
      execution: { trusted_terminal: true, report: summary }
    });
    await expect(access(join(root, written.result_json_path))).rejects.toMatchObject({ code: "ENOENT" });
  }, SPAWN_TIMEOUT_MS);

  test("keeps write policy enforcement in force over stdio", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    const repoRoot = join(sandbox, "repo");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(join(repoRoot, "README.md"), "# Fixture\n", "utf8");

    // Policy failures are asserted on the raw tools/call result, so these
    // sessions intentionally do not pre-list tools.
    const disabledConfigPath = await writeConfig(sandbox, "writes-disabled.json", [
      { repo_id: "fixture", display_name: "Fixture", root: repoRoot, writes: { enabled: false } }
    ]);
    const disabled = await connectStdioServer(disabledConfigPath);
    const denied = await disabled.callTool({
      name: "repo_write_file",
      arguments: { repo_id: "fixture", path: "notes.md", content: "blocked\n" }
    });
    expect(denied.isError).toBe(true);
    expect(denied.structuredContent).toMatchObject({
      ok: false,
      error: { code: "WRITE_DISABLED", retryable: false }
    });

    const enabledConfigPath = await writeConfig(sandbox, "writes-enabled.json", [
      {
        repo_id: "fixture",
        display_name: "Fixture",
        root: repoRoot,
        writes: { enabled: true, allowed_globs: ["docs/**"] }
      }
    ]);
    const enabled = await connectStdioServer(enabledConfigPath);
    const dryRun = await enabled.callTool({
      name: "repo_write_file",
      arguments: {
        repo_id: "fixture",
        path: "docs/notes.md",
        content: "stdio dry run\n",
        create_dirs: true,
        dry_run: true
      }
    });
    expect(dryRun.isError).toBeUndefined();
    expect(dryRun.structuredContent).toMatchObject({ ok: true, dry_run: true, path: "docs/notes.md" });
    await expect(access(join(repoRoot, "docs", "notes.md"))).rejects.toMatchObject({ code: "ENOENT" });
  }, SPAWN_TIMEOUT_MS);

  test("fails closed on an unknown tool without breaking the session", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    const configPath = await writeConfig(sandbox, "config.json", []);
    const client = await connectStdioServer(configPath);

    // The SDK server converts its InvalidParams (-32602) rejection into a tool
    // error result, so the client observes a fail-closed answer, not a throw.
    const missing = await client.callTool({ name: "repo_definitely_missing", arguments: {} });
    expect(missing.isError).toBe(true);
    const failure = JSON.stringify(missing.content);
    expect(failure).toContain("repo_definitely_missing");
    expect(failure).toContain("not found");

    const listed = await client.listTools();
    expect(listed.tools.map((tool) => tool.name)).toContain("repo_list_roots");
    const roots = await client.callTool({ name: "repo_list_roots", arguments: {} });
    expect(roots.isError).toBeUndefined();
  }, SPAWN_TIMEOUT_MS);

  test("an inaccessible root identifies the repository on stderr with clean stdout", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    const root = join(sandbox, "missing-root");
    const configPath = await writeConfig(sandbox, "config.json", [
      { repo_id: "valid", display_name: "Valid repository", root: sandbox },
      { repo_id: "unavailable", display_name: "Unavailable repository", root }
    ]);
    const child = spawn(process.execPath, STDIO_ARGS, {
      cwd: process.cwd(),
      env: { ...process.env, GPT_REPO_CONFIG: configPath },
      stdio: ["pipe", "pipe", "pipe"]
    });
    childProcesses.add(child);

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const exitCode = await waitForChildExit(child, 10_000);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toContain('repo_id="unavailable"');
    expect(stderr).toContain('display_name="Unavailable repository"');
    expect(stderr).toContain('root="[REDACTED_PATH]"');
    expect(stderr).toContain("ENOENT");
    expect(stderr).toContain("configured root path exists and is accessible");
    expect(stderr).toContain("WSL and the referenced distribution are running and accessible");
    expect(stderr).not.toContain(sandbox);
  }, SPAWN_TIMEOUT_MS);

  test("bootstrap failure exits non-zero with clean stdout and redacted stderr", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    const child = spawn(process.execPath, STDIO_ARGS, {
      cwd: process.cwd(),
      env: { ...process.env, GPT_REPO_CONFIG: join(sandbox, "missing-config.json") },
      stdio: ["pipe", "pipe", "pipe"]
    });
    childProcesses.add(child);

    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr += chunk;
    });

    const exitCode = await waitForChildExit(child, 10_000);
    expect(exitCode).toBe(1);
    expect(stdout).toBe("");
    expect(stderr.trim().length).toBeGreaterThan(0);
    expect(stderr).toContain("[REDACTED_PATH]");
    expect(stderr).not.toContain(sandbox);
  }, SPAWN_TIMEOUT_MS);

  test("logs a malformed frame on stderr without echoing it and accepts the next CRLF request", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-"));
    try {
      const configPath = await writeConfig(sandbox, "config.json", []);
      const child = spawn(process.execPath, STDIO_ARGS, {
        env: { ...process.env, GPT_REPO_CONFIG: configPath },
        stdio: ["pipe", "pipe", "pipe"]
      });
      childProcesses.add(child);
      let stderr = "";
      child.stderr.setEncoding("utf8").on("data", (chunk: string) => { stderr += chunk; });
      const response = once(child.stdout, "data", { signal: AbortSignal.timeout(10_000) });
      child.stdin.write('private invalid frame\r\n{"jsonrpc":"2.0","method":"ping","id":1}\r\n');
      const [stdout] = await response;
      expect(JSON.parse(String(stdout))).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
      child.stdin.end();
      expect(await waitForChildExit(child, 10_000)).toBe(0);
      expect(stderr).toContain("invalid JSON-RPC message on stdin");
      expect(stderr).not.toContain("private invalid frame");
    } finally {
      await rm(sandbox, { recursive: true, force: true });
    }
  }, SPAWN_TIMEOUT_MS);
});

async function connectGitFixture() {
  const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-git-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await rm(sandbox, { recursive: true, force: true, maxRetries: 3 });
  });
  vi.stubEnv("HOME", sandbox);
  vi.stubEnv("USERPROFILE", sandbox);
  vi.stubEnv("XDG_CONFIG_HOME", sandbox);
  const { root, remote, base, advanceRemote } = await createGitRemoteFixture(sandbox);
  const configPath = await writeConfig(sandbox, "config.json", [
    {
      repo_id: "ship", display_name: "Ship", root, writes: { enabled: true },
      operations: { enabled: true, git_stage_enabled: true, git_commit_enabled: true, cleanup_enabled: true, validation_enabled: false }
    },
    { repo_id: "write", display_name: "Write", root: join(sandbox, "peer"), writes: { enabled: true } }
  ]);
  const client = await connectStdioServer(configPath);
  return { client, root, remote, base, advanceRemote };
}

async function connectStdioServer(configPath: string, ...args: string[]): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [...STDIO_ARGS, ...args],
    env: { ...inheritedEnvironment(), GPT_REPO_CONFIG: configPath },
    stderr: "pipe"
  });
  const diagnostics: string[] = [];
  transport.stderr?.on("data", (chunk: Buffer) => {
    diagnostics.push(chunk.toString());
  });

  const client = new Client({ name: "stdio-mcp-test-client", version: "0.1.0" });
  openClients.add(client);
  try {
    await client.connect(transport);
  } catch (error) {
    throw new Error(`stdio server failed to start: ${diagnostics.join("")}`.trim(), { cause: error });
  }

  return client;
}

function inheritedEnvironment(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

async function writeConfig(
  sandbox: string,
  fileName: string,
  repos: ReadonlyArray<Record<string, unknown>>
): Promise<string> {
  const configPath = join(sandbox, fileName);
  await writeFile(configPath, JSON.stringify({ repos, limits: {} }), "utf8");
  return configPath;
}

/**
 * Await the real child exit event. The abort signal is the only deadline: a
 * genuine process boundary is the one place where the platform clock has to
 * bound the wait.
 */
async function waitForChildExit(child: ChildProcess, timeoutMs: number): Promise<number | null> {
  let exit: unknown[];
  try {
    exit = await once(child, "close", { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    child.kill("SIGKILL");
    throw new Error(`Child process did not terminate within ${timeoutMs}ms.`, { cause: error });
  }
  const [code] = exit;
  return typeof code === "number" ? code : null;
}
