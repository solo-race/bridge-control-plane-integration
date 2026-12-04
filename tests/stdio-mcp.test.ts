import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { EXIT_SERVER_ERROR } from "../src/cli/stdio-mcp.js";
import { STDIO_SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { toolContracts } from "../src/tools/contracts.js";
import { CANONICAL_TOOL_ORDER, toolRegistry } from "../src/tools/registry.js";
import { STDIO_TOOL_PROFILE } from "../src/tools/stdio-tool-profile.js";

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
      "repo_agent_runs",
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
    expect(exitCode).toBe(EXIT_SERVER_ERROR);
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
    expect(exitCode).toBe(EXIT_SERVER_ERROR);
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

async function connectStdioServer(configPath: string): Promise<Client> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: STDIO_ARGS,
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
