import { access, mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "vitest";
import {
  buildCatalog,
  EXIT_CLI_ERROR,
  EXIT_SUCCESS,
  EXIT_TOOL_ERROR,
  handleStdoutError,
  LOCAL_PROTOCOL_VERSION,
  main,
  readBoundedJsonObject
} from "../src/cli/local-tool.js";
import { CANONICAL_TOOL_ORDER } from "../src/tools/registry.js";
import { toolRegistry } from "../src/tools/registry.js";
import { createRuntimeContext, resolveLocalConfigPath } from "../src/runtime/bootstrap.js";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import { RootRegistry } from "../src/services/root-registry.js";

describe("local tool protocol", () => {
  test("catalog is generated from the canonical registry", () => {
    const catalog = buildCatalog();

    expect(catalog.protocol_version).toBe(LOCAL_PROTOCOL_VERSION);
    expect(catalog.tools.map((tool) => tool.name)).toEqual([...CANONICAL_TOOL_ORDER]);
    expect(catalog.tools[0]).not.toHaveProperty("input_schema");
    expect(catalog.tools[0]).toHaveProperty("annotations");
  });

  test("resolves explicit config from the caller cwd and fallback from package root", () => {
    expect(resolveLocalConfigPath(
      { GPT_REPO_CONFIG: "configs/local.json" },
      "file:///C:/package/dist/cli/local-tool.js",
      "C:/caller"
    )).toBe(resolve("C:/caller", "configs/local.json"));
    expect(resolveLocalConfigPath(
      {},
      "file:///C:/package/dist/cli/local-tool.js",
      "C:/caller"
    )).toBe(fileURLToPath(new URL("../../config.local.json", "file:///C:/package/dist/cli/local-tool.js")));
  });

  test("shared bootstrap preserves registry state and optional code intelligence", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-local-bootstrap-"));
    const repoRoot = join(sandbox, "repo with spaces");
    const configPath = join(sandbox, "config.json");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }],
      limits: {}
    }), "utf8");

    const expected = await RootRegistry.fromFile(configPath);
    const context = await createRuntimeContext(configPath);

    expect(context.registry.list()).toEqual(expected.list());
    expect(context.registry.limits).toEqual(expected.limits);
    expect(context.codeIntelligence).toBeUndefined();

    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }],
      limits: {},
      code_intelligence: {
        provider: "codebase_memory",
        executable: process.execPath,
        query_timeout_ms: 1000,
        index_timeout_ms: 1000
      }
    }), "utf8");
    await expect(createRuntimeContext(configPath)).resolves.toMatchObject({
      registry: expect.any(RootRegistry),
      codeIntelligence: expect.anything()
    });
  });

  test("rejects empty, non-object, oversized, and multiple JSON documents", async () => {
    await expect(readBoundedJsonObject(singleChunk("  "))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(readBoundedJsonObject(singleChunk("[]"))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(readBoundedJsonObject(singleChunk("{} {}"))).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    await expect(readBoundedJsonObject(singleChunk("{}"), 1)).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
  });

  test("terminates with a CLI error when stdout is already closed", async () => {
    await expect(main(
      ["catalog"],
      {},
      singleChunk(""),
      { write: () => { throw new Error("closed"); } },
      { write: () => true }
    )).resolves.toBe(EXIT_CLI_ERROR);
  });

  test("rethrows non-closed stdout errors", () => {
    const onClosed = () => {
      throw new Error("closed handler should not run");
    };

    expect(() => handleStdoutError(new Error("unexpected stdout failure"), onClosed))
      .toThrow("unexpected stdout failure");
  });

  test("does not crash when a real stdout pipe consumer closes early", async () => {
    const builtCli = resolve(process.cwd(), "dist", "cli", "local-tool.js");
    const sourceCli = resolve(process.cwd(), "src", "cli", "local-tool.ts");
    const useBuiltCli = await access(builtCli).then(() => true, () => false);
    const child = useBuiltCli
      ? spawn(process.execPath, [builtCli, "catalog"], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] })
      : spawn(process.execPath, [resolve(process.cwd(), "node_modules", "tsx", "dist", "cli.mjs"), sourceCli, "catalog"], { cwd: process.cwd(), stdio: ["ignore", "pipe", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.stdout.destroy();

    const result = await waitForChildExit(child, 5_000);
    expect(result.signal).toBeNull();
    expect(result.code).toBe(EXIT_CLI_ERROR);
    expect(stderr).not.toContain("Unhandled 'error' event");
    expect(stderr).not.toContain("EPIPE");
  });

  test("invokes a canonical read tool without MCP or HTTP", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-local-tool-"));
    const repoRoot = join(sandbox, "repo with spaces");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(join(repoRoot, "README.md"), "# Fixture\n", "utf8");
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }],
      limits: {}
    }), "utf8");

    const stdout = captureOutput();
    const stderr = captureOutput();
    const exitCode = await main(
      ["invoke", "repo_list_roots"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk("{}"),
      stdout,
      stderr
    );

    expect(exitCode).toBe(EXIT_SUCCESS);
    expect(JSON.parse(stdout.text())).toMatchObject({
      structuredContent: { repos: [{ repo_id: "fixture" }] }
    });
    expect(stderr.text()).toBe("");

    const boundedReadStdout = captureOutput();
    const boundedReadExit = await main(
      ["invoke", "repo_fetch_file"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({ repo_id: "fixture", path: "README.md" })),
      boundedReadStdout,
      captureOutput()
    );
    expect(boundedReadExit).toBe(EXIT_SUCCESS);
    expect(JSON.parse(boundedReadStdout.text())).toMatchObject({
      structuredContent: { path: "README.md" }
    });

    const direct = await invokeTool("repo_list_roots", {}, await createRuntimeContext(configPath));
    expect(direct).toEqual(JSON.parse(stdout.text()));
    expect(toolRegistry.find((tool) => tool.name === "repo_list_roots")?.name).toBe("repo_list_roots");

    const searchInput = { repo_id: "fixture", query: "Fixture", max_results: 5 };
    const searchStdout = captureOutput();
    const searchExit = await main(
      ["invoke", "repo_search"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify(searchInput)),
      searchStdout,
      captureOutput()
    );
    expect(searchExit).toBe(EXIT_SUCCESS);
    const searchResult = JSON.parse(searchStdout.text());
    expect(searchResult.structuredContent.results[0]).toMatchObject({ path: "README.md" });
    const directSearch = await invokeTool("repo_search", searchInput, await createRuntimeContext(configPath));
    expect(directSearch).toEqual(searchResult);
  });

  test("preserves enabled write dry-runs and path/secret guards", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-local-write-policy-"));
    const repoRoot = join(sandbox, "repo");
    const configPath = join(sandbox, "config.json");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [{
        repo_id: "fixture",
        display_name: "Fixture",
        root: repoRoot,
        writes: { enabled: true, allowed_globs: ["docs/**"] }
      }],
      limits: {}
    }), "utf8");

    const dryRunStdout = captureOutput();
    const dryRunExit = await main(
      ["invoke", "repo_write_file"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({
        repo_id: "fixture",
        path: "docs/notes.md",
        content: "local dry run\n",
        create_dirs: true,
        dry_run: true
      })),
      dryRunStdout,
      captureOutput()
    );
    expect(dryRunExit).toBe(EXIT_SUCCESS);
    expect(JSON.parse(dryRunStdout.text())).toMatchObject({
      structuredContent: { ok: true, dry_run: true, path: "docs/notes.md" }
    });

    const unsafePath = join(repoRoot, "outside.txt");
    const unsafeStdout = captureOutput();
    const unsafeStderr = captureOutput();
    const unsafeExit = await main(
      ["invoke", "repo_write_file"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({ repo_id: "fixture", path: unsafePath, content: "blocked" })),
      unsafeStdout,
      unsafeStderr
    );
    expect(unsafeExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(unsafeStdout.text())).toMatchObject({
      structuredContent: { error: { code: "ABSOLUTE_PATH_REJECTED" } }
    });
    expect(unsafeStderr.text()).not.toContain(repoRoot);

    const secretStdout = captureOutput();
    const secretExit = await main(
      ["invoke", "repo_write_file"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({ repo_id: "fixture", path: ".env", content: "TOKEN=blocked" })),
      secretStdout,
      captureOutput()
    );
    expect(secretExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(secretStdout.text())).toMatchObject({
      structuredContent: { error: { code: "WRITE_DENIED_GLOB" } }
    });
  });

  test("returns a tool error with a distinct exit code for an unknown tool", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-local-tool-"));
    const configPath = join(sandbox, "config.json");
    await writeFile(configPath, JSON.stringify({ repos: [], limits: {} }), "utf8");

    const stdout = captureOutput();
    const stderr = captureOutput();
    const exitCode = await main(
      ["invoke", "unknown_tool"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk("{}"),
      stdout,
      stderr
    );

    expect(exitCode).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(stdout.text())).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "VALIDATION_ERROR" } }
    });
    expect(stderr.text()).toBe("");
  });

  test("preserves unknown-repo, write-policy, git-review, and stale-head behavior", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-local-parity-"));
    const repoRoot = join(sandbox, "repo");
    const configPath = join(sandbox, "config.json");
    await mkdir(repoRoot, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot, writes: { enabled: false } }],
      limits: {}
    }), "utf8");

    const unknownRepoExit = await main(
      ["invoke", "repo_git_status"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({ repo_id: "missing" })),
      captureOutput(),
      captureOutput()
    );
    expect(unknownRepoExit).toBe(EXIT_TOOL_ERROR);

    const deniedStdout = captureOutput();
    const deniedExit = await main(
      ["invoke", "repo_write_file"],
      { GPT_REPO_CONFIG: configPath },
      singleChunk(JSON.stringify({ repo_id: "fixture", path: "notes.md", content: "blocked\n" })),
      deniedStdout,
      captureOutput()
    );
    expect(deniedExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(deniedStdout.text())).toMatchObject({
      structuredContent: { error: { code: "WRITE_DISABLED" } }
    });

    const gitConfigPath = join(sandbox, "git-config.json");
    await writeFile(gitConfigPath, JSON.stringify({
      repos: [{
        repo_id: "workspace",
        display_name: "Workspace",
        root: process.cwd(),
        operations: { enabled: true, git_stage_enabled: true, validation_enabled: true }
      }],
      limits: {}
    }), "utf8");

    const reviewStdout = captureOutput();
    const reviewExit = await main(
      ["invoke", "repo_git_review"],
      { GPT_REPO_CONFIG: gitConfigPath },
      singleChunk(JSON.stringify({ repo_id: "workspace" })),
      reviewStdout,
      captureOutput()
    );
    expect(reviewExit).toBe(EXIT_SUCCESS);
    expect(JSON.parse(reviewStdout.text())).toHaveProperty("structuredContent");

    const validationStdout = captureOutput();
    const validationExit = await main(
      ["invoke", "repo_validate"],
      { GPT_REPO_CONFIG: gitConfigPath },
      singleChunk(JSON.stringify({ repo_id: "workspace", profile: "test", dry_run: true })),
      validationStdout,
      captureOutput()
    );
    expect(validationExit).toBe(EXIT_SUCCESS);
    expect(JSON.parse(validationStdout.text())).toMatchObject({
      structuredContent: { ok: true }
    });

    const staleStdout = captureOutput();
    const staleExit = await main(
      ["invoke", "repo_write_stage"],
      { GPT_REPO_CONFIG: gitConfigPath },
      singleChunk(JSON.stringify({
        repo_id: "workspace",
        paths: ["package.json"],
        expected_head_sha: "0".repeat(40),
        dry_run: true
      })),
      staleStdout,
      captureOutput()
    );
    expect(staleExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(staleStdout.text())).toMatchObject({
      structuredContent: { error: { code: "GIT_HEAD_MISMATCH" } }
    });

    const deniedGitConfigPath = join(sandbox, "denied-git-config.json");
    await writeFile(deniedGitConfigPath, JSON.stringify({
      repos: [{
        repo_id: "workspace",
        display_name: "Workspace",
        root: process.cwd(),
        operations: { enabled: true, git_stage_enabled: false }
      }],
      limits: {}
    }), "utf8");
    const deniedGitStdout = captureOutput();
    const deniedGitExit = await main(
      ["invoke", "repo_write_stage"],
      { GPT_REPO_CONFIG: deniedGitConfigPath },
      singleChunk(JSON.stringify({
        repo_id: "workspace",
        paths: ["package.json"],
        expected_head_sha: "0".repeat(40),
        dry_run: true
      })),
      deniedGitStdout,
      captureOutput()
    );
    expect(deniedGitExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(deniedGitStdout.text())).toMatchObject({
      structuredContent: { error: { code: "GIT_STAGE_DISABLED" } }
    });

    const invalidValidationStdout = captureOutput();
    const invalidValidationExit = await main(
      ["invoke", "repo_validate"],
      { GPT_REPO_CONFIG: gitConfigPath },
      singleChunk(JSON.stringify({
        repo_id: "workspace",
        profile: "node -e process.exit(1)",
        command: "node -e process.exit(1)"
      })),
      invalidValidationStdout,
      captureOutput()
    );
    expect(invalidValidationExit).toBe(EXIT_TOOL_ERROR);
    expect(JSON.parse(invalidValidationStdout.text())).toMatchObject({
      structuredContent: { error: { code: "VALIDATION_ERROR" } }
    });
  });

  test("emits a bounded structured error for bootstrap failure", async () => {
    const stdout = captureOutput();
    const stderr = captureOutput();
    const exitCode = await main(
      ["invoke", "repo_list_roots"],
      { GPT_REPO_CONFIG: "C:/missing/config.json" },
      singleChunk("{}"),
      stdout,
      stderr
    );

    expect(exitCode).toBe(EXIT_CLI_ERROR);
    expect(JSON.parse(stdout.text())).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "INTERNAL_ERROR" } }
    });
    expect(stderr.text()).not.toContain("C:/missing");
    expect(stdout.text()).not.toContain("C:/missing");
    expect(stderr.text()).toContain("[REDACTED_PATH]");
    expect(stdout.text()).toContain("[REDACTED_PATH]");
  });
});

function singleChunk(value: string): AsyncIterable<string> {
  return (async function* () {
    yield value;
  })();
}

function captureOutput(): { write(value: string): boolean; text(): string } {
  const chunks: string[] = [];
  return {
    write(value: string): boolean {
      chunks.push(value);
      return true;
    },
    text(): string {
      return chunks.join("");
    }
  };
}

function waitForChildExit(child: ReturnType<typeof spawn>, timeoutMs: number): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`Child process did not terminate within ${timeoutMs}ms.`));
    }, timeoutMs);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      resolvePromise({ code, signal });
    });
  });
}
