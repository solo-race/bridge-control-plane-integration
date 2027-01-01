import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { resolveConfigPath } from "../src/config/path.mjs";
import { loadConfig } from "../src/config/store.js";

describe("config store", () => {
  test.each([
    {
      name: "top-level config",
      path: [],
      document: { repos: [], limits: {}, limitz: {} }
    },
    {
      name: "repository",
      path: ["repos", 0],
      document: {
        repos: [{ repo_id: "repo", display_name: "Repo", root: ".", display_nam: "Typo" }],
        limits: {}
      }
    },
    {
      name: "write policy",
      path: ["repos", 0, "writes"],
      document: {
        repos: [{
          repo_id: "repo",
          display_name: "Repo",
          root: ".",
          writes: { enabledd: true }
        }],
        limits: {}
      }
    },
    {
      name: "operations policy",
      path: ["repos", 0, "operations"],
      document: {
        repos: [{
          repo_id: "repo",
          display_name: "Repo",
          root: ".",
          operations: { git_stage_enabledd: true }
        }],
        limits: {}
      }
    },
    {
      name: "limits",
      path: ["limits"],
      document: { repos: [], limits: { max_filse: 10 } }
    }
  ])("rejects unknown fields in $name", async ({ document, path }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "config-store-"));
    const configPath = join(sandbox, "config.local.json");
    await writeFile(configPath, JSON.stringify(document));

    await expect(loadConfig(configPath)).rejects.toMatchObject({
      issues: expect.arrayContaining([
        expect.objectContaining({
          code: "unrecognized_keys",
          path
        })
      ])
    });
  });

  test("migrates legacy ship-like operations to validation-enabled runtime policy", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "config-store-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [
        {
          repo_id: "ship-like",
          display_name: "Ship Like",
          root: repoRoot,
          operations: {
            enabled: true,
            git_stage_enabled: true,
            git_commit_enabled: true,
            validation_test_path_globs: [],
            cleanup_enabled: true
          }
        }
      ],
      limits: {}
    }, null, 2));

    const config = await loadConfig(configPath);

    expect(config.repos[0]?.operations).toMatchObject({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      validation_enabled: true,
      validation_test_path_globs: ["tests/**", "**/*.test.ts", "**/*.spec.ts"],
      cleanup_enabled: true
    });
  });

  test("preserves an explicit ship-like validation opt-out", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "config-store-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [{
        repo_id: "explicit-opt-out",
        display_name: "Explicit Opt Out",
        root: repoRoot,
        operations: {
          enabled: true,
          git_stage_enabled: true,
          git_commit_enabled: true,
          validation_enabled: false,
          validation_test_path_globs: [],
          cleanup_enabled: true
        }
      }],
      limits: {}
    }, null, 2));

    const config = await loadConfig(configPath);

    expect(config.repos[0]?.operations).toMatchObject({
      validation_enabled: false,
      validation_test_path_globs: []
    });
  });
});

test("prefer the single existing default; require explicit selection on conflict", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "config-path-"));
  const toml = join(cwd, "config.local.toml");
  const json = join(cwd, "config.local.json");
  const options = { cwd, env: {} };
  expect(resolveConfigPath(options)).toBe(toml);
  await writeFile(json, "{}");
  expect(resolveConfigPath(options)).toBe(json);
  expect(resolveConfigPath({ cwd, env: { GPT_REPO_CONFIG: "", REPO_READER_CONFIG: "  " } })).toBe(json);
  expect(resolveConfigPath({ cwd, env: { GPT_REPO_CONFIG: "  ", REPO_READER_CONFIG: "relative.toml" } }))
    .toBe(join(cwd, "relative.toml"));
  expect(resolveConfigPath({ cwd, env: { GPT_REPO_CONFIG: "\t my config.toml  ", REPO_READER_CONFIG: json } }))
    .toBe(join(cwd, "my config.toml"));
  expect(resolveConfigPath({ cwd, env: { GPT_REPO_CONFIG: " ", REPO_READER_CONFIG: "  " + json + "\t" } }))
    .toBe(json);
  expect(resolveConfigPath({ cwd, env: {}, cliConfigPath: " explicit.toml" })).toBe(join(cwd, " explicit.toml"));
  await writeFile(toml, "");
  expect(() => resolveConfigPath(options)).toThrow(/Both.*--config/);
  const env = { REPO_READER_CONFIG: json, GPT_REPO_CONFIG: toml };
  expect(resolveConfigPath({ cwd, env })).toBe(toml);
  expect(resolveConfigPath({ cwd, env, cliConfigPath: json })).toBe(json);
});

test("TOML and JSON expand mode presets without inferring runner membership", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "config-mode-"));
  const toml = join(cwd, "config.local.toml");
  const json = join(cwd, "config.local.json");
  const root = String.raw`C:\目录\# "test"`;
  const repos = ["read", "write", "ship"].map(mode => ({
    repo_id: mode, root, mode,
    ...(mode === "ship" ? { operations: { validation_enabled: false, git_branch_enabled: false } } : {})
  }));
  await writeFile(json, JSON.stringify({ repos, delegation_runner: { repos: ["write"] } }));
  await writeFile(toml, "\uFEFF" + repos.map(({ mode }) => [
    "[[repos]]", `repo_id = "${mode}"`, `mode = "${mode}" # preset`, `root = '${root}'`
  ].join("\r\n")).join("\r\n") + [
    "", "[repos.operations]", "validation_enabled = false", "git_branch_enabled = false",
    "[delegation_runner]", "repos = ['write']"
  ].join("\r\n"));
  const parsed = await loadConfig(toml);
  expect(parsed).toEqual(await loadConfig(json));
  expect(parsed.delegation_runner).toMatchObject({ enabled: false, repos: ["write"] });
  expect(parsed.repos).toMatchObject([
    { display_name: "read", writes: { enabled: false }, operations: { enabled: false } },
    { writes: { enabled: true, allowed_globs: ["**"] }, operations: { enabled: false } },
    { writes: { enabled: true }, operations: { git_commit_enabled: true, git_branch_enabled: false, validation_enabled: false } }
  ]);
});

test.each(["typo = true", "writes = 2026-01-01", "operations = 1", "mode = 'unknown'", "writes = ['bad']"])(
  "rejects invalid TOML fields: %s", async field => {
    const file = join(await mkdtemp(join(tmpdir(), "config-invalid-")), "config.toml");
    await writeFile(file, `[[repos]]\nrepo_id = "demo"\nroot = "."\n${field}\n`);
    await expect(loadConfig(file)).rejects.toThrow();
  }
);

test("preserves JSON error locations but not input snippets", async () => {
  const file = join(await mkdtemp(join(tmpdir(), "config-invalid-")), "config.json");
  await writeFile(file, '{\n"repos": [],\n}');
  await expect(loadConfig(file)).rejects.toThrow(/at position 15(?: \(line 3 column 1\))?\.$/);
  await writeFile(file, '{"data": samplePrivateValue}');
  await expect(loadConfig(file)).rejects.toThrow(/^Invalid JSON configuration(?: at position 9(?: \(line 1 column 10\))?)?\.$/);
});
