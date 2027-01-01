import { writeHistoricalV3Run, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";
import { RepoReaderConfigSchema } from "../src/config/schema.js";
import { parse } from "smol-toml";
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { runConnectGptCli } from "../src/cli/connect-gpt.js";

type CliResult = {
  code: number;
  stdout: string;
  stderr: string;
};

describe("connect-gpt config CLI", () => {
  test("migration blocks a pending Bridge run before Plane submission", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "bridge-drain-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const root = join(sandbox, "repo");
    await mkdir(root);
    await writeHistoricalV3Run(root, "2026-08-28T115959Z-archived", "opencode_sdk");
    await writeQueuedV3Run(root, "2026-08-28T120000Z-discovery-queued");
    const path = join(sandbox, "legacy.json");
    await writeFile(path, JSON.stringify({ repos: [{ repo_id: "fixture", root, mode: "ship" }] }));
    const result = await runCli(["config", "migrate", "--config", path, "--write", "--confirm-idle"], sandbox,
      undefined, { CODEX_WORKSPACE_PLANE_BIN: sandbox });
    expect(result.stderr).toContain("Drain queued Bridge runs before migration: 2026-08-28T120000Z-discovery-queued");
    await expect(stat(join(sandbox, "legacy.toml"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([" other", "other\n"])("rejects invalid nonmember ID %j across bindings", id => {
    expect(RepoReaderConfigSchema.safeParse({ repos: [{ repo_id: id, root: "/repo" }] }).success).toBe(false);
  });

  test("usage includes doctor and runner registration commands", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));

    const result = await runCli([], sandbox);

    expect(result.code).toBe(1);
    expect(result.stderr).toContain("--sandbox read-only|workspace-write|danger-full-access");
    expect(result.stderr).toContain("gpt-repo doctor [--config <path>]");
    expect(result.stderr).toContain("gpt-repo runner add <repo_id>");
    expect(result.stderr).toContain("gpt-repo runner remove <repo_id>");
    expect(result.stderr).toContain("gpt-repo runner list");
    expect(result.stderr).toContain("connect-gpt config list|add|remove|check");
  });

  test("doctor fails when config is missing", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));

    const result = await runCli(["doctor"], sandbox);

    expect(result.code).toBe(1);
    expect(result.stdout).toContain("PASS Node.js");
    expect(result.stdout).toContain("INFO config path:");
    expect(result.stdout).toContain("FAIL config.local.toml missing");
    expect(result.stdout).toMatch(/^(PASS|WARN|INFO|FAIL) /m);
  });

  test("doctor passes with valid fixture config", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "demo-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeDoctorPackageJson(sandbox);
    await writeFile(configPath, JSON.stringify({
      repos: [{ repo_id: "demo", display_name: "Demo", root: repoRoot }],
      limits: {}
    }, null, 2));

    const result = await runCli(["doctor", "--config", configPath], sandbox, {
      ngrokInstalled: async () => true,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS config.local.json found");
    expect(result.stdout).toContain("PASS config validated: 1 repo(s)");
    expect(result.stdout).toContain("PASS repo root git repository: demo");
    expect(result.stdout).toContain("PASS package script found: mcp");
    expect(result.stdout).toContain("PASS ngrok installed");
    expect(result.stdout).toContain("INFO no active ngrok tunnel detected");
    expect(result.stdout).toContain("PASS port 8787 is available");
    expect(result.stdout).toContain("PASS git worktree clean");
    expect(result.stderr).toBe("");
  });

  test("doctor accepts copied empty starter config and warns that no repositories are configured", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    await writeDoctorPackageJson(sandbox);
    await writeFile(configPath, await readFile(join(process.cwd(), "config.example.json"), "utf8"));

    const result = await runCli(["doctor", "--config", configPath], sandbox, {
      ngrokInstalled: async () => true,
      hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false,
      isGitWorktreeDirty: async () => false
    });

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS config validated: 0 repo(s)");
    expect(result.stdout).toContain("WARN config has no repositories; add one before using pnpm run connect");
    expect(result.stdout).not.toContain("ROOT_MISSING");
    expect(result.stderr).toBe("");
  });

  test.skipIf(process.platform === "win32")("doctor distinguishes a non-executable ngrok from a missing one", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    try {
      const configPath = join(sandbox, "config.local.json");
      await writeDoctorPackageJson(sandbox);
      await writeFile(configPath, JSON.stringify({ repos: [], limits: {} }));
      await writeFile(join(sandbox, "ngrok"), "#!/bin/sh\n", { mode: 0o600 });
      vi.stubEnv("PATH", sandbox);

      const result = await runCli(["doctor", "--config", configPath], sandbox, {
        hasActiveNgrokTunnel: async () => false,
        isPortInUse: async () => false,
        isGitWorktreeDirty: async () => false
      });

      expect(result.code).toBe(0);
      expect(result.stdout).toMatch(/WARN ngrok check failed: .*EACCES/);
      expect(result.stdout).not.toContain("ngrok not found");
    } finally {
      vi.unstubAllEnvs();
      await rm(sandbox, { recursive: true, force: true });
    }
  });

  test("add --mode read adds the first repo to a copied empty starter config", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(configPath, await readFile(join(process.cwd(), "config.example.json"), "utf8"));

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "read", "--config", configPath], sandbox);

    expect(added.code).toBe(0);
    const written = JSON.parse(await readFile(configPath, "utf8")) as {
      repos: Array<{ repo_id: string; writes?: { enabled?: boolean }; operations?: { enabled?: boolean } }>;
    };
    expect(written.repos).toHaveLength(1);
    expect(written.repos[0]).toMatchObject({
      repo_id: "repo",
      mode: "read"
    });
  });

  test("MCP add never creates its config inside a grant, even below an aliased parent", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-config-boundary-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const repo = join(cwd, "repo");
    const alias = join(cwd, "alias");
    await mkdir(join(repo, ".git"), { recursive: true });
    await symlink(repo, alias, "junction");
    for (const [root, parent, mode] of [[repo, alias, "read"], [alias, repo, "write"]]) {
      const config = join(parent, "not-created", "config.json");
      const result = await runCli(["mcp", "add", root, "--config", config, "--mode", mode], cwd);
      expect(result).toMatchObject({ code: 1, stderr: expect.stringContaining("outside all exposed repositories") });
      await expect(stat(join(repo, "not-created"))).rejects.toMatchObject({ code: "ENOENT" });
    }
    const external = join(cwd, "repo-settings", "nested", "config.json");
    expect((await runCli(["mcp", "add", repo, "--config", external], cwd)).code).toBe(0);
  });

  test("an exposed config blocks checks and new grants but still permits revocation", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-config-revoke-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const root = join(cwd, "repo");
    const config = join(root, "operator.json");
    await mkdir(join(root, ".git"), { recursive: true });
    await mkdir(join(cwd, "other", ".git"), { recursive: true });
    await writeDoctorPackageJson(cwd);
    const original = JSON.stringify({ repos: [{ repo_id: "repo", display_name: "Repo", root, writes: { enabled: true } }] });
    await writeFile(config, original);
    const run = (...args: string[]) => runCli([...args, "--config", config], cwd, {
      ngrokInstalled: async () => true, hasActiveNgrokTunnel: async () => false,
      isPortInUse: async () => false, isGitWorktreeDirty: async () => false
    });
    expect(await run("mcp", "check")).toMatchObject({ code: 1, stderr: expect.stringContaining("CONFIG_IN_EXPOSED_ROOT") });
    expect(await run("mcp", "doctor")).toMatchObject({ code: 1, stdout: expect.stringContaining("CONFIG_IN_EXPOSED_ROOT") });
    expect((await run("mcp", "add", "other")).code).toBe(1);
    expect((await run("runner", "add", "repo", "--enable")).code).toBe(1);
    await expect(readFile(config, "utf8")).resolves.toBe(original);
    expect((await run("mcp", "remove", "repo")).code).toBe(0);
    expect((await run("mcp", "check")).code).toBe(0);
  });

  test("supports add/list/remove/check flow", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "demo-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ name: "@scope/Demo Repo" }, null, 2));

    const added = await runCli(["config", "add", repoRoot, "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("repo_id=scope-demo-repo");
    expect(added.stdout).toContain("display_name=@scope/Demo Repo");

    const listed = await runCli(["config", "list", "--config", configPath], sandbox);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("repo_id\tdisplay_name\troot");
    expect(listed.stdout).toContain("scope-demo-repo\t@scope/Demo Repo");

    const checked = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain("PASS 1 repo(s) validated.");

    const removed = await runCli(["config", "remove", "scope-demo-repo", "--config", configPath], sandbox);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain("Removed repo_id=scope-demo-repo");

    const empty = await runCli(["config", "list", "--config", configPath], sandbox);
    expect(empty.code).toBe(0);
    expect(empty.stdout).toContain("No approved repositories configured.");
  });

  test("supports top-level gpt-repo add/list/check commands", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "demo-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ name: "demo-repo" }, null, 2));

    const added = await runCli(["add", repoRoot, "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("repo_id=demo-repo");
    expect(added.stdout).toContain("mode=read");
    expect(added.stdout).toContain("next: npm run connect");

    const listed = await runCli(["list", "--config", configPath], sandbox);
    expect(listed.code).toBe(0);
    expect(listed.stdout).toContain("demo-repo\tdemo-repo");

    const checked = await runCli(["check", "--config", configPath], sandbox);
    expect(checked.code).toBe(0);
    expect(checked.stdout).toContain("PASS 1 repo(s) validated.");
  });

  test("accepts the separator forwarded by pnpm add and remove scripts", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const repoRoot = join(sandbox, "repo with spaces");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", "--", repoRoot, "--mode", "read", "--id", "demo"], sandbox);
    expect(added).toMatchObject({ code: 0, stdout: expect.stringContaining("Added repo_id=demo") });

    const removed = await runCli(["remove", "--", "demo"], sandbox);
    expect(removed).toMatchObject({ code: 0, stdout: expect.stringContaining("Removed repo_id=demo") });
  });

  test("prefers GPT_REPO_CONFIG and falls back to REPO_READER_CONFIG", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const gptConfigPath = join(sandbox, "gpt-config.json");
    const legacyConfigPath = join(sandbox, "legacy-config.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(gptConfigPath, JSON.stringify({
      repos: [{ repo_id: "gpt-config", display_name: "GPT Config", root: repoRoot }],
      limits: {}
    }, null, 2));
    await writeFile(legacyConfigPath, JSON.stringify({
      repos: [{ repo_id: "legacy-config", display_name: "Legacy Config", root: repoRoot }],
      limits: {}
    }, null, 2));

    const preferred = await runCli(["list"], sandbox, undefined, {
      GPT_REPO_CONFIG: gptConfigPath,
      REPO_READER_CONFIG: legacyConfigPath
    });
    expect(preferred.code).toBe(0);
    expect(preferred.stdout).toContain("gpt-config\tGPT Config");
    expect(preferred.stdout).not.toContain("legacy-config");

    const fallback = await runCli(["list"], sandbox, undefined, {
      REPO_READER_CONFIG: legacyConfigPath
    });
    expect(fallback.code).toBe(0);
    expect(fallback.stdout).toContain("legacy-config\tLegacy Config");
  });

  test("add --mode read writes read-only repo policy", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "read", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = RepoReaderConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
    expect(written.repos[0]?.writes?.enabled).toBe(false);
    expect(written.repos[0]?.operations?.enabled).toBe(false);
    expect(written.repos[0]?.operations).toHaveProperty("validation_enabled", false);
  });

  test("add --mode write enables practical solo-dev write policy without operations", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--mode", "write", "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("mode=write");

    const written = RepoReaderConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
    const repo = written.repos[0];
    expect(repo?.writes?.enabled).toBe(true);
    expect(repo?.writes?.allowed_globs).toEqual(["**"]);
    expect(repo?.writes?.denied_globs).toContain(".env.*");
    expect(repo?.writes?.denied_globs).toContain(".git/**");
    expect(repo?.writes?.denied_globs).toContain("node_modules/**");
    expect(repo?.writes?.denied_globs).toContain("**/node_modules/**");
    expect(repo?.writes?.denied_globs).toContain("**/dist/**");
    expect(repo?.writes?.denied_globs).toContain("**/.next/**");
    expect(repo?.writes?.denied_globs).toContain("**/coverage/**");
    expect(repo?.operations?.enabled).toBe(false);
    expect(repo?.operations).toHaveProperty("validation_enabled", false);
  });

  test("add --ship enables write policy and local git operations", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--id", "repo", "--ship", "--config", configPath], sandbox);
    expect(added.code).toBe(0);
    expect(added.stdout).toContain("mode=ship");

    const written = RepoReaderConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
    const repo = written.repos[0];
    expect(repo?.writes?.enabled).toBe(true);
    expect(repo?.operations).toMatchObject({
      enabled: true,
      git_branch_enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      cleanup_enabled: true,
      validation_enabled: true,
      validation_test_path_globs: ["tests/**", "**/*.test.ts", "**/*.spec.ts"]
    });
  });

  test("ship mode remains a single high-authority profile without extra sync flags", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["add", repoRoot, "--mode", "ship", "--id", "repo", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = RepoReaderConfigSchema.parse(JSON.parse(await readFile(configPath, "utf8")));
    const repo = written.repos[0];
    expect(repo?.operations).toMatchObject({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      cleanup_enabled: true,
      validation_enabled: true,
      validation_test_path_globs: ["tests/**", "**/*.test.ts", "**/*.spec.ts"]
    });
    expect(repo?.operations).not.toHaveProperty("git_push_enabled");
    expect(repo?.operations).not.toHaveProperty("git_pull_enabled");
    expect(repo?.operations).not.toHaveProperty("remote_sync_enabled");
  });

  test("rejects duplicate repo_id during add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const firstRoot = join(sandbox, "first");
    const secondRoot = join(sandbox, "second");
    await mkdir(join(firstRoot, ".git"), { recursive: true });
    await mkdir(join(secondRoot, ".git"), { recursive: true });
    await writeFile(join(firstRoot, "package.json"), JSON.stringify({ name: "same-id" }, null, 2));
    await writeFile(join(secondRoot, "package.json"), JSON.stringify({ name: "same id" }, null, 2));

    const firstAdd = await runCli(["config", "add", firstRoot, "--config", configPath], sandbox);
    expect(firstAdd.code).toBe(0);

    const secondAdd = await runCli(["config", "add", secondRoot, "--config", configPath], sandbox);
    expect(secondAdd.code).toBe(1);
    expect(secondAdd.stderr).toContain("Duplicate repo_id: \"same-id\".");
  });

  test("ship add and mode reject a colliding project ID without writing either grant", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "ship-collision-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const file = join(cwd, "config.local.json");
    const first = { repo_id: "a", root: join(cwd, "a"), pi_project_id: "b", mode: "write" };
    const second = { repo_id: "b", root: join(cwd, "b"), mode: "read" };
    for (const repo of [first, second]) await mkdir(join(repo.root, ".git"), { recursive: true });
    for (const action of ["add", "mode"]) {
      const before = JSON.stringify({ repos: action === "add" ? [first] : [first, second], delegation_runner: { repos: ["a"] } });
      await writeFile(file, before);
      const args = action === "add" ? ["add", "b", "--mode", "ship"] : ["mode", "b", "ship"];
      const result = await runCli(["mcp", ...args], cwd);
      expect(result.stderr).toContain("share a control-plane project ID");
      await expect(readFile(file, "utf8")).resolves.toBe(before);
    }
  });

  test("rejects duplicate root during add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    await writeFile(join(repoRoot, "package.json"), JSON.stringify({ name: "repo-one" }, null, 2));

    const firstAdd = await runCli(["config", "add", repoRoot, "--config", configPath], sandbox);
    expect(firstAdd.code).toBe(0);

    const secondAdd = await runCli(["config", "add", repoRoot, "--id", "repo-two", "--config", configPath], sandbox);
    expect(secondAdd.code).toBe(1);
    expect(secondAdd.stderr).toContain("Duplicate root:");
  });

  test("check fails for missing root and non-directory root", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const missingRoot = join(sandbox, "missing");
    const fileRoot = join(sandbox, "root.txt");
    await writeFile(fileRoot, "not a directory\n");
    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "missing-root", display_name: "Missing", root: missingRoot },
        { repo_id: "file-root", display_name: "File", root: fileRoot }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("[ROOT_MISSING]");
    expect(result.stderr).toContain("[ROOT_NOT_DIRECTORY]");
  });

  test("check enforces git repositories unless allow_non_git is set", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const noGit = join(sandbox, "no-git");
    await mkdir(noGit, { recursive: true });
    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "plain-dir", display_name: "Plain", root: noGit }
      ],
      limits: {}
    }, null, 2));

    const failing = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(failing.code).toBe(1);
    expect(failing.stderr).toContain("[NOT_GIT_REPO]");

    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "plain-dir", display_name: "Plain", root: noGit, allow_non_git: true }
      ],
      limits: {}
    }, null, 2));

    const passing = await runCli(["config", "check", "--config", configPath], sandbox);
    expect(passing.code).toBe(0);
    expect(passing.stdout).toContain("PASS 1 repo(s) validated.");
  });

  test.each([
    { label: "omit validation", settings: {}, warning: "operations.validation_enabled omitted" },
    { label: "opt out", settings: { validation_enabled: false }, warning: "explicitly disables validation for ship-like local operations" }
  ])("check warns when ship-like local operations $label", async ({ settings, warning }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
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
            cleanup_enabled: true,
            ...settings
          }
        }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["check", "--config", configPath], sandbox);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS 1 repo(s) validated.");
    expect(result.stdout).toContain("WARN [VALIDATION_NOT_ENABLED]");
    expect(result.stdout).toContain(warning);
    expect(result.stdout).not.toContain("SHIP_VALIDATION_TEST_PATHS_NOT_CONFIGURED");
  });

  test("check warns when ship-like focused validation paths are not configured", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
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
            cleanup_enabled: true,
            validation_enabled: true
          }
        }
      ],
      limits: {}
    }, null, 2));

    const result = await runCli(["check", "--config", configPath], sandbox);

    expect(result.code).toBe(0);
    expect(result.stdout).toContain("PASS 1 repo(s) validated.");
    expect(result.stdout).toContain("WARN [SHIP_VALIDATION_TEST_PATHS_NOT_CONFIGURED]");
    expect(result.stdout).toContain("operations.validation_test_path_globs");
  });

  test("writes pretty JSON config after add", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    const added = await runCli(["config", "add", repoRoot, "--id", "my-repo", "--name", "My Repo", "--config", configPath], sandbox);
    expect(added.code).toBe(0);

    const written = await readFile(configPath, "utf8");
    expect(written).toContain("\n  \"repos\": [\n");
    expect(written.endsWith("\n")).toBe(true);
  });

  test("remove supports exact legacy repo_id without normalization", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    await writeFile(configPath, JSON.stringify({
      repos: [
        { repo_id: "My_Repo", display_name: "Legacy", root: repoRoot }
      ],
      limits: {}
    }, null, 2));

    const removed = await runCli(["config", "remove", "My_Repo", "--config", configPath], sandbox);
    expect(removed.code).toBe(0);
    expect(removed.stdout).toContain("Removed repo_id=My_Repo");
  });

  test("rejects unknown config fields on add without rewriting the file", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-cli-"));
    const configPath = join(sandbox, "config.local.json");
    const repoRoot = join(sandbox, "repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });

    await writeFile(configPath, JSON.stringify({
      repos: [],
      limits: {},
      metadata: { owner: "team-a" }
    }, null, 2));

    const original = await readFile(configPath, "utf8");
    const added = await runCli(["config", "add", repoRoot, "--id", "repo", "--config", configPath], sandbox);

    expect(added.code).toBe(1);
    expect(added.stderr).toContain("Unrecognized key");
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);
  });
});

describe("gpt-repo runner CLI", () => {
  test("records the installed server script, not a Node binary or the task checkout", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-enabled-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await mkdir(join(cwd, "repo", ".git"), { recursive: true });
    expect((await runCli(["mcp", "add", "repo", "--mode", "write"], cwd)).code).toBe(0);
    expect((await runCli(["runner", "add", "repo", "--enable"], cwd)).code).toBe(0);
    const config = parse(await readFile(join(cwd, "config.local.toml"), "utf8"));
    expect(config.delegation_runner).toHaveProperty("control_plane", { executable: resolve("../control-plane/dist/server.js") });
  });

  test("MCP exposure and runner access require separate grants and are revoked together", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-exposure-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const config = join(cwd, "config.local.toml");
    const bin = join(cwd, "plane bin");
    const run = (...args: string[]) => runCli(args, cwd, undefined, { CODEX_WORKSPACE_PLANE_BIN: bin });
    const read = async () => parse(await readFile(config, "utf8")) as { repos: unknown[]; delegation_runner: { repos: string[] } };
    for (const name of ["writable", "reader"]) {
      await mkdir(join(cwd, name, ".git"), { recursive: true });
      expect(await run("mcp", "add", name, "--mode", name === "writable" ? "write" : "read")).toMatchObject({
        code: 0, stdout: expect.stringContaining("next: gpt-repo mcp http")
      });
    }
    const before = await read();
    expect(before).not.toHaveProperty("delegation_runner");
    expect((await run("mcp", "list")).stdout).toContain("writable");
    expect((await run("mcp", "check")).code).toBe(0);
    expect((await run("runner", "add", "reader", "--enable")).code).toBe(1);
    expect(await read()).toEqual(before);

    expect((await run("runner", "add", "writable")).code).toBe(0);
    expect((await read()).delegation_runner).toEqual({ repos: ["writable"] });
    expect((await run("runner", "add", "writable", "--enable")).code).toBe(0);
    expect((await read()).delegation_runner).toEqual({
      enabled: true,
      repos: ["writable"],
      control_plane: { executable: join(bin, process.platform === "win32" ? "codex-control-plane-mcp.exe" : "codex-control-plane-mcp") }
    });
    expect((await run("mcp", "remove", "writable")).code).toBe(0);
    expect(await read()).toMatchObject({ repos: [before.repos[1]], delegation_runner: { enabled: false, repos: [] } });
    expect((await run("mcp", "add", "writable")).code).toBe(0);
    expect((await read()).delegation_runner.repos).toEqual([]);
    expect((await run("mcp", "check")).code).toBe(0);
  });

  test("rejects stale runner access on grant and reports invalid memberships on check", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-stale-runner-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    await mkdir(join(cwd, "stale", ".git"), { recursive: true });
    const configPath = join(cwd, "config.local.json");
    const original = JSON.stringify({ delegation_runner: { repos: ["stale"], enabled: true } });
    await writeFile(configPath, original);
    expect((await runCli(["mcp", "check"], cwd)).stderr).toContain("RUNNER_UNKNOWN_REPO");
    expect((await runCli(["mcp", "add", "stale"], cwd)).stderr).toContain("Remove stale Runner membership");
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);
    expect((await runCli(["runner", "remove", "stale"], cwd)).code).toBe(0);
    expect((await runCli(["mcp", "check"], cwd)).code).toBe(0);
    await writeFile(configPath, JSON.stringify({ delegation_runner: { enabled: true, repos: [] } }));
    expect((await runCli(["mcp", "check"], cwd)).stderr).toContain("RUNNER_MISSING_REPOS");
    expect((await runCli(["mcp", "add", "stale"], cwd)).code).toBe(0);
    const document = JSON.parse(await readFile(configPath, "utf8"));
    document.delegation_runner.repos = ["stale", "stale"];
    await writeFile(configPath, JSON.stringify(document));
    const checked = await runCli(["mcp", "check"], cwd);
    expect(checked.stderr).toContain("DUPLICATE_RUNNER_REPO");
    expect(checked.stderr).toContain("RUNNER_WRITE_POLICY");
  });

  test("checks effective project IDs when adding or re-enabling runner members", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "gpt-repo-project-ids-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const configPath = join(cwd, "config.local.json");
    const repos = ["alpha", "beta"].map(repo_id => ({
      repo_id, display_name: repo_id, root: join(cwd, repo_id), writes: { enabled: true },
      ...(repo_id === "beta" ? { pi_project_id: " alpha " } : {})
    }));
    for (const { root } of repos) await mkdir(join(root, ".git"), { recursive: true });
    const runner = { enabled: true, repos: ["alpha"], control_plane: { executable: join(cwd, "plane") } };
    const serialized = () => JSON.stringify({ repos, delegation_runner: runner });
    await writeFile(configPath, serialized());
    // A repository outside the runner is not part of the worker's project map.
    expect((await runCli(["mcp", "check"], cwd)).code).toBe(0);

    for (const members of [["alpha"], ["alpha", "beta"]]) {
      runner.repos = members;
      await writeFile(configPath, serialized());
      for (const options of [[], ["--enable"]]) {
        const added = await runCli(["runner", "add", "beta", ...options], cwd);
        expect(added).toMatchObject({ code: 1, stderr: expect.stringMatching(/alpha.*beta.*pi_project_id/) });
        await expect(readFile(configPath, "utf8")).resolves.toBe(serialized());
      }
    }
    const checked = await runCli(["mcp", "check"], cwd);
    expect(checked).toMatchObject({ code: 1, stderr: expect.stringContaining("DUPLICATE_RUNNER_PROJECT_ID") });
    expect((await runCli(["runner", "remove", "alpha"], cwd)).code).toBe(0);
    expect((await runCli(["mcp", "check"], cwd)).code).toBe(0);
  });

  test("changes only Runner membership in the selected config even if another repo root is missing", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-runner-cli-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = join(sandbox, "selected.json");
    const envConfigPath = join(sandbox, "env.json");
    const env = { GPT_REPO_CONFIG: envConfigPath };
    const repoRoot = join(sandbox, "repo");
    const otherRoot = join(sandbox, "missing-other-repo");
    await mkdir(join(repoRoot, ".git"), { recursive: true });
    const runDir = join(repoRoot, ".chatgpt", "codex-runs", "20260101T000000Z-existing");
    await mkdir(runDir, { recursive: true });
    const historyPath = join(runDir, "run.json");
    await writeFile(historyPath, "{\"run\":\"existing\"}\n");

    const config = {
      repos: [
        {
          repo_id: "My_Repo",
          display_name: "My Repo",
          root: repoRoot,
          writes: { enabled: true, allowed_globs: [".chatgpt/codex-runs/**"] }
        },
        {
          repo_id: "other",
          display_name: "Other",
          root: otherRoot,
          operations: {
            enabled: true,
            git_stage_enabled: true,
            git_commit_enabled: true,
            cleanup_enabled: true
          }
        }
      ],
      limits: { max_files: 20 },
      delegation_runner: { enabled: true, scan_interval_ms: 42_000, repos: [] }
    };
    const envConfig = JSON.stringify({ delegation_runner: { repos: ["from-env"] } });
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(envConfigPath, envConfig);

    const add = ["runner", "add", "My_Repo", "--config=selected.json"];
    const added = await runCli(add, sandbox, undefined, env);
    expect(added).toMatchObject({ code: 0, stdout: expect.stringMatching(/restart.*runner/i), stderr: "" });
    const addedConfig = { ...config, delegation_runner: { ...config.delegation_runner, repos: ["My_Repo"] } };
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual(addedConfig);
    await expect(readFile(envConfigPath, "utf8")).resolves.toBe(envConfig);

    const compact = JSON.stringify(addedConfig);
    await writeFile(configPath, compact);
    const repeated = await runCli(add, sandbox, undefined, env);
    expect(repeated).toMatchObject({ code: 0, stderr: "" });
    expect(repeated.stdout).not.toMatch(/restart.*runner/i);
    await expect(readFile(configPath, "utf8")).resolves.toBe(compact);

    const listed = await runCli(["--config", "selected.json", "runner", "list"], sandbox, undefined, env);
    expect(listed).toMatchObject({ code: 0, stdout: expect.stringContaining("My_Repo"), stderr: "" });
    expect(listed.stdout).not.toMatch(/other|from-env/);
    const envList = await runCli(["runner", "list"], sandbox, undefined, env);
    expect(envList).toMatchObject({ code: 0, stdout: expect.stringContaining("from-env"), stderr: "" });
    expect(envList.stdout).not.toContain("My_Repo");
    await expect(readFile(configPath, "utf8")).resolves.toBe(compact);
    await expect(readFile(envConfigPath, "utf8")).resolves.toBe(envConfig);

    const removed = await runCli(["runner", "remove", "My_Repo", "--config", "selected.json"], sandbox);
    expect(removed).toMatchObject({ code: 0, stdout: expect.stringMatching(/restart.*runner/i), stderr: "" });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ ...config, delegation_runner: { ...config.delegation_runner, enabled: false } });
    await expect(readFile(historyPath, "utf8")).resolves.toBe("{\"run\":\"existing\"}\n");

    const empty = await runCli(["runner", "list", "--config", "selected.json"], sandbox);
    expect(empty).toMatchObject({ code: 0, stdout: expect.stringMatching(/no .*repo/i), stderr: "" });
    expect(empty.stdout).not.toContain("My_Repo");
  });

  test("adds a Runner list only when the registered repo can write delegation artifacts", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-runner-cli-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = join(sandbox, "config.local.json");
    // Use short directory names below to test the ID limit, not Windows path length.
    const longRepoId = "x".repeat(201);
    const repos = [
      { repo_id: "read-only", writes: { enabled: false } },
      { repo_id: "docs-only", writes: { enabled: true, allowed_globs: ["docs/**"] } },
      { repo_id: "denied-artifact", writes: { enabled: true, denied_globs: [".chatgpt/codex-runs/**/run.json"] } },
      { repo_id: "writable", writes: { enabled: true } },
      { repo_id: longRepoId, writes: { enabled: true } }
    ].map((repo, index) => ({ ...repo, display_name: repo.repo_id, root: join(sandbox, `repo-${index}`) }));
    await Promise.all(repos.map(({ root }) => mkdir(join(root, ".git"), { recursive: true })));
    const original = JSON.stringify({ repos });
    await writeFile(configPath, original);

    for (const repoId of ["unregistered", "read-only", "docs-only", "denied-artifact"]) {
      const rejected = await runCli(["runner", "add", repoId], sandbox);
      expect(rejected, repoId).toMatchObject({ code: 1, stdout: "" });
      expect(rejected.stderr).toContain(repoId);
      await expect(readFile(configPath, "utf8")).resolves.toBe(original);
    }

    const invalidId = await runCli(["runner", "add", longRepoId], sandbox);
    expect(invalidId).toMatchObject({ code: 1, stdout: "", stderr: expect.stringContaining("200") });
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);

    const added = await runCli(["runner", "add", "writable"], sandbox);
    expect(added).toMatchObject({ code: 0, stdout: expect.stringMatching(/restart.*runner/i), stderr: "" });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ repos, delegation_runner: { repos: ["writable"] } });
  });

  test("can remove a stale Runner repo ID while keeping other memberships", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-runner-cli-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = join(sandbox, "config.local.json");
    const config = { delegation_runner: { repos: ["stale", "keep"] } };
    await writeFile(configPath, JSON.stringify(config));

    const removed = await runCli(["runner", "remove", "stale"], sandbox);
    expect(removed).toMatchObject({ code: 0, stdout: expect.stringMatching(/restart.*runner/i), stderr: "" });
    expect(JSON.parse(await readFile(configPath, "utf8"))).toEqual({ delegation_runner: { repos: ["keep"] } });

    const original = '{"delegation_runner":{"repos":["keep"]}}';
    await writeFile(configPath, original);
    const repeated = await runCli(["runner", "remove", "stale"], sandbox);
    expect(repeated).toMatchObject({ code: 0, stderr: "" });
    expect(repeated.stdout).not.toMatch(/restart.*runner/i);
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);
  });

  test("rejects invalid Runner configuration before modifying it", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-runner-cli-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = join(sandbox, "config.local.json");
    const original = '{"delegation_runner":{"repos":"invalid"}}';
    await writeFile(configPath, original);

    const result = await runCli(["runner", "remove", "invalid"], sandbox);
    expect(result.code).toBe(1);
    expect(result.stderr).toMatch(/delegation_runner[\s\S]*repos/);
    await expect(readFile(configPath, "utf8")).resolves.toBe(original);
  });

  test("reports the selected config path when it does not exist", async ({ onTestFinished }) => {
    const sandbox = await mkdtemp(join(tmpdir(), "connect-gpt-runner-cli-"));
    onTestFinished(() => rm(sandbox, { recursive: true, force: true }));
    const configPath = join(sandbox, "missing.json");

    for (const args of [["add", "repo"], ["remove", "repo"], ["list"]]) {
      const result = await runCli(["runner", ...args, "--config", configPath], sandbox);
      expect(result, args[0]).toMatchObject({ code: 1, stdout: "" });
      expect(result.stderr).toContain("ENOENT");
      expect(result.stderr).toContain(configPath);
    }
    await expect(readFile(configPath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });
});

async function writeDoctorPackageJson(root: string): Promise<void> {
  await writeFile(join(root, "package.json"), JSON.stringify({
    scripts: {
      mcp: "REPO_READER_CONFIG=./config.local.json PORT=8787 npm run dev",
      tunnel: "ngrok http 8787 --log=stdout",
      connect: "node scripts/connect-dev.mjs",
      build: "tsup src/server.ts",
      typecheck: "tsc --noEmit",
      lint: "eslint .",
      test: "vitest run"
    }
  }, null, 2));
}

type TestDoctorChecks = {
  ngrokInstalled?: () => Promise<boolean>;
  hasActiveNgrokTunnel?: () => Promise<boolean>;
  isPortInUse?: (port: number) => Promise<boolean>;
  isGitWorktreeDirty?: (cwd: string) => Promise<boolean>;
};

async function runCli(
  argv: string[],
  cwd: string,
  doctorChecks?: TestDoctorChecks,
  env: NodeJS.ProcessEnv = {}
): Promise<CliResult> {
  const stdoutLines: string[] = [];
  const stderrLines: string[] = [];

  const code = await runConnectGptCli(argv, {
    cwd,
    env,
    doctorChecks,
    stdout: (line) => stdoutLines.push(line),
    stderr: (line) => stderrLines.push(line)
  });

  return {
    code,
    stdout: stdoutLines.join("\n"),
    stderr: stderrLines.join("\n")
  };
}
