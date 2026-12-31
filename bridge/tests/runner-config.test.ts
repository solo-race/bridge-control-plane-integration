import { access, chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AGENT_RUNNER_RUNS_DIR } from "../src/delegation/artifact-contracts.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import { resolveRunnerStartup, type RunnerStartupSource } from "../src/runner/runner-config.js";

const tempRoots: string[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Sandbox = {
  sandbox: string;
  root: string;
  configPath: string;
  executablePath: string;
  launchLogPath: string;
};

type RunnerScenario = {
  name: string;
  field: string;
  reason: string;
  runner?: Record<string, unknown>;
  withoutControlPlane?: true;
};

describe("runner configuration startup", () => {
  test("resolves to disabled when the configuration document is missing", async () => {
    const sandbox = await createSandbox("runner-config-missing-");
    const configPath = join(sandbox.sandbox, "absent.json");

    await expect(resolveRunnerStartup({ configPath })).resolves.toEqual({
      enabled: false,
      reason: "missing_configuration",
      configPath
    });
    await expectNoArtifacts(sandbox);
  });

  test("resolves to disabled without a repository opt-in", async () => {
    const sandbox = await createSandbox("runner-config-disabled-");

    await writeConfig(sandbox, { repos: repoSections(sandbox) });
    await expect(resolveRunnerStartup({ configPath: sandbox.configPath })).resolves.toMatchObject({
      enabled: false,
      reason: "disabled"
    });

    await writeConfig(sandbox, runnerDocument(sandbox, { enabled: false }));
    await expect(resolveRunnerStartup({ configPath: sandbox.configPath })).resolves.toMatchObject({
      enabled: false,
      reason: "disabled"
    });
    await expectNoArtifacts(sandbox);
  });

  test("resolves defaults for an enabled runner", async () => {
    const sandbox = await createSandbox("runner-config-enabled-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath }
    }));

    const startup = await resolveRunnerStartup({ configPath: sandbox.configPath });

    expect(startup).toMatchObject({
      enabled: true,
      configPath: sandbox.configPath,
      settings: {
        provider: "codex_app_server",
        repoIds: ["fixture"],
        maxConcurrentTasks: 1,
        controlPlane: { executablePath: resolve(sandbox.executablePath), callTimeoutMs: 30_000 },
        scanIntervalMs: 15_000,
        pollIntervalMs: 5_000,
        heartbeatIntervalMs: 30_000,
        supervisorStaleAfterMs: 120_000
      }
    });
    if (!startup.enabled) throw new Error("Expected an enabled startup.");
    expect(startup.registry.get("fixture").root.replace(/\\/g, "/")).toMatch(/\/approved repo$/);
    await expectNoArtifacts(sandbox);
  });

  test.each(["codex_app_server", "pi_rpc"])("pins direct and service routing at startup for %s", async (provider) => {
    const sandbox = await createSandbox("runner-routing-");
    const { configPath, executablePath } = sandbox;
    const document = runnerDocument(sandbox, {
      provider, enabled: true, repos: ["fixture"], control_plane: { executable: executablePath }
    });
    await writeConfig(sandbox, document);
    const db = join(sandbox.sandbox, "state.sqlite");
    vi.stubEnv("CODEX_MCP_STATE_DB", db);
    vi.stubEnv("CODEX_MCP_PERMISSION_MODE", "inherit");
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
    const direct = await resolveRunnerStartup({ configPath });
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", configPath);
    const service = await resolveRunnerStartup({ configPath });
    vi.stubEnv("CODEX_MCP_STATE_DB", "relative.db");
    if (!direct.enabled || !service.enabled) throw new Error("Expected enabled runner.");
    expect(direct.settings.controlPlane.routing).toMatchObject({
      CODEX_MCP_STATE_DB: db, CODEX_WORKSPACE_BRIDGE_CONFIG: configPath, CODEX_MCP_PERMISSION_MODE: "inherit"
    });
    expect(direct.settings).toEqual(service.settings);
    await expect(resolveRunnerStartup({ configPath })).rejects.toMatchObject({ diagnostics: { reason: "not_absolute" } });
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", configPath + ".other");
    await expect(resolveRunnerStartup({ configPath })).rejects.toMatchObject({ diagnostics: { reason: "workspace_mismatch" } });
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
    vi.stubEnv("CODEX_MCP_STATE_DB", undefined);
    await writeConfig(sandbox, { ...document, repos: [{ ...repoSections(sandbox)[0], writes: { enabled: false } }] });
    await expect(resolveRunnerStartup({ configPath })).rejects.toMatchObject({ diagnostics: { reason: "artifact_writes_denied" } });
  });

  test("accepts Pi as the configured supervisor provider", async () => {
    const sandbox = await createSandbox("runner-config-pi-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      provider: "pi_rpc",
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath }
    }));
    await expect(resolveRunnerStartup({ configPath: sandbox.configPath })).resolves.toMatchObject({
      enabled: true, settings: { provider: "pi_rpc" }
    });
  });

  test("preserves the operator's concurrency limit independently of repository count", async () => {
    const sandbox = await createSandbox("runner-config-concurrency-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath },
      max_concurrent_tasks: 3
    }));
    await expect(resolveRunnerStartup({ configPath: sandbox.configPath })).resolves.toMatchObject({
      enabled: true, settings: { maxConcurrentTasks: 3 }
    });
    await expectNoArtifacts(sandbox);
  });

  test("refuses shared runner startup if any exposed root contains the config", async ({ onTestFinished }) => {
    const sandbox = await createSandbox("runner-config-exposure-");
    const { configPath, executablePath, root } = sandbox;
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", configPath);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await writeConfig(sandbox, {
      repos: [
        { repo_id: "fixture", display_name: "Member", root, writes: { enabled: true } },
        { repo_id: "reader", display_name: "Nonmember", root: sandbox.sandbox }
      ],
      delegation_runner: { enabled: true, repos: ["fixture"], control_plane: { executable: executablePath } }
    });
    expect(await captureConfigError({ configPath })).toMatchObject({
      code: "RUNNER_CONFIG_INVALID", diagnostics: { field: "config", reason: "config_in_exposed_root" }
    });
    await expectNoArtifacts(sandbox);
  });

  test("rejects duplicate worker project overrides for direct and service startup", async ({ onTestFinished }) => {
    const sandbox = await createSandbox("runner-config-project-ids-");
    const { configPath, executablePath, root } = sandbox;
    const other = join(sandbox.sandbox, "other");
    await mkdir(other);
    const repos = [
      { repo_id: "fixture", root, display_name: "First", pi_project_id: "shared", writes: { enabled: true } },
      { repo_id: "other", root: other, display_name: "Second", pi_project_id: " shared ", writes: { enabled: true } }
    ];
    const delegation_runner = { enabled: true, repos: ["fixture", "other"], control_plane: { executable: executablePath } };
    await writeConfig(sandbox, { repos, delegation_runner });
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", undefined);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    await expect(resolveRunnerStartup({ configPath })).rejects.toMatchObject({
      diagnostics: { field: "repos", reason: "duplicate_project_id" }
    });

    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", configPath);
    const failure = await captureConfigError({ configPath });
    expect(failure).toMatchObject({
      code: "RUNNER_CONFIG_INVALID", diagnostics: { field: "repos", reason: "duplicate_project_id" }
    });
    expect(failure.message).not.toContain("shared");
    repos[1].pi_project_id = "distinct";
    await writeConfig(sandbox, { repos, delegation_runner });
    await expect(resolveRunnerStartup({ configPath })).resolves.toMatchObject({ enabled: true });
    await expectNoArtifacts(sandbox);
  });

  test("accepts an executable path containing spaces", async () => {
    const sandbox = await createSandbox("runner-config-spaces-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath, call_timeout_ms: 45_000 }
    }));

    const startup = await resolveRunnerStartup({ configPath: sandbox.configPath });

    expect(startup).toMatchObject({
      enabled: true,
      settings: {
        controlPlane: { executablePath: resolve(sandbox.executablePath), callTimeoutMs: 45_000 }
      }
    });
    await expectNoArtifacts(sandbox);
  });

  test("accepts a matching CLI control-plane path and a CLI-only executable", async () => {
    const sandbox = await createSandbox("runner-config-cli-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath }
    }));

    await expect(resolveRunnerStartup({
      configPath: sandbox.configPath,
      controlPlaneExecutablePath: sandbox.executablePath
    })).resolves.toMatchObject({
      enabled: true,
      settings: { controlPlane: { executablePath: resolve(sandbox.executablePath) } }
    });

    const cliOnlyExecutable = await createFakeExecutable(sandbox.sandbox, "cli control plane", sandbox.launchLogPath);
    await writeConfig(sandbox, runnerDocument(sandbox, { enabled: true, repos: ["fixture"] }));
    await expect(resolveRunnerStartup({
      configPath: sandbox.configPath,
      controlPlaneExecutablePath: cliOnlyExecutable
    })).resolves.toMatchObject({
      enabled: true,
      settings: { controlPlane: { executablePath: resolve(cliOnlyExecutable), callTimeoutMs: 30_000 } }
    });
    await expectNoArtifacts(sandbox);
  });

  test("rejects a CLI control-plane path that disagrees with the configuration", async () => {
    const sandbox = await createSandbox("runner-config-conflict-");
    const conflictingExecutable = await createFakeExecutable(sandbox.sandbox, "other control plane", sandbox.launchLogPath);
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath }
    }));

    await expect(resolveRunnerStartup({
      configPath: sandbox.configPath,
      controlPlaneExecutablePath: conflictingExecutable
    })).rejects.toMatchObject({
      code: "RUNNER_CONFIG_INVALID",
      diagnostics: { field: "control_plane.executable", reason: "conflict" }
    });
    await expectNoArtifacts(sandbox);
  });

  test("rejects invalid configurations with bounded diagnostics", async () => {
    const sandbox = await createSandbox("runner-config-invalid-");
    const unknownRepoId = "absent-repo-7f3c";
    const scenarios: RunnerScenario[] = [
      { name: "unsupported provider", field: "provider", reason: "unsupported_provider", runner: { provider: "opencode" } },
      {
        name: "relative executable",
        field: "control_plane.executable",
        reason: "not_absolute",
        runner: { control_plane: { executable: join("relative", "control-plane") } }
      },
      {
        name: "executable with a trailing CR",
        field: "control_plane.executable",
        reason: "invalid_executable",
        runner: { control_plane: { executable: `${sandbox.executablePath}\r` } }
      },
      {
        name: "call timeout below the minimum",
        field: "control_plane.call_timeout_ms",
        reason: "out_of_range",
        runner: { control_plane: { executable: sandbox.executablePath, call_timeout_ms: 0 } }
      },
      { name: "scan interval below the minimum", field: "scan_interval_ms", reason: "out_of_range", runner: { scan_interval_ms: 999 } },
      { name: "zero concurrency", field: "max_concurrent_tasks", reason: "out_of_range", runner: { max_concurrent_tasks: 0 } },
      { name: "negative concurrency", field: "max_concurrent_tasks", reason: "out_of_range", runner: { max_concurrent_tasks: -1 } },
      { name: "fractional concurrency", field: "max_concurrent_tasks", reason: "invalid_type", runner: { max_concurrent_tasks: 1.5 } },
      { name: "string concurrency", field: "max_concurrent_tasks", reason: "invalid_type", runner: { max_concurrent_tasks: "2" } },
      {
        name: "unsafe concurrency",
        field: "max_concurrent_tasks",
        reason: "out_of_range",
        runner: { max_concurrent_tasks: Number.MAX_SAFE_INTEGER + 1 }
      },
      { name: "non-integer poll interval", field: "poll_interval_ms", reason: "invalid_type", runner: { poll_interval_ms: 5_000.5 } },
      {
        name: "stale supervisor threshold below twice the heartbeat",
        field: "supervisor_stale_after_ms",
        reason: "incompatible_thresholds",
        runner: { heartbeat_interval_ms: 30_000, supervisor_stale_after_ms: 59_999 }
      },
      { name: "enabled without repository opt-in", field: "repos", reason: "missing_repos", runner: { repos: [] } },
      { name: "duplicate repository opt-in", field: "repos", reason: "duplicate_repo", runner: { repos: ["fixture", "fixture"] } },
      { name: "unknown repository opt-in", field: "repos", reason: "unknown_repo", runner: { repos: [unknownRepoId] } },
      { name: "enabled without a control plane", field: "control_plane.executable", reason: "missing_control_plane", withoutControlPlane: true }
    ];

    for (const scenario of scenarios) {
      const runner: Record<string, unknown> = {
        enabled: true,
        repos: ["fixture"],
        control_plane: { executable: sandbox.executablePath },
        ...scenario.runner
      };
      if (scenario.withoutControlPlane) {
        delete runner.control_plane;
      }
      const failure = await writeAndReject(sandbox, runner);

      expect(failure, scenario.name).toMatchObject({
        code: "RUNNER_CONFIG_INVALID",
        diagnostics: { field: scenario.field, reason: scenario.reason }
      });
      await expectNoArtifacts(sandbox);
    }

    const unknownRepoFailure = await writeAndReject(sandbox, {
      enabled: true,
      repos: [unknownRepoId],
      control_plane: { executable: sandbox.executablePath }
    });
    expect(unknownRepoFailure.message).not.toContain(unknownRepoId);
  });

  test("rejects forbidden runner keys without echoing their values", async () => {
    const sandbox = await createSandbox("runner-config-forbidden-");

    for (const forbiddenKey of ["shell", "command", "env", "root"]) {
      const value = `forbidden-${forbiddenKey}-value-9f1c`;
      const failure = await writeAndReject(sandbox, {
        enabled: true,
        repos: ["fixture"],
        control_plane: { executable: sandbox.executablePath },
        [forbiddenKey]: forbiddenKey === "command" ? [value] : value
      });

      expect(failure, forbiddenKey).toMatchObject({
        code: "RUNNER_CONFIG_INVALID",
        diagnostics: { field: forbiddenKey, reason: "unknown_key" }
      });
      expect(failure.message).not.toContain(value);
      expect(failure.message).not.toContain("9f1c");
    }

    const combined = await writeAndReject(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath },
      shell: "forbidden-shell-9f1c",
      command: ["forbidden-command-9f1c"],
      env: { FORBIDDEN_9f1c: "value" },
      root: "forbidden-root-9f1c"
    });
    expect(combined).toMatchObject({ code: "RUNNER_CONFIG_INVALID", diagnostics: { reason: "unknown_key" } });
    expect(combined.message).not.toContain("9f1c");
    await expectNoArtifacts(sandbox);
  });

  test("rejects forbidden top-level configuration keys", async () => {
    const sandbox = await createSandbox("runner-config-toplevel-");
    await writeConfig(sandbox, {
      ...runnerDocument(sandbox, { enabled: true }),
      shell: "forbidden-top-level-9f1c"
    });
    const failure = await captureConfigError({ configPath: sandbox.configPath });

    expect(failure).toMatchObject({
      code: "RUNNER_CONFIG_INVALID",
      diagnostics: { field: "shell", reason: "unknown_key" }
    });
    expect(failure.message).not.toContain("9f1c");
  });
});

async function createSandbox(prefix: string): Promise<Sandbox> {
  const sandbox = await mkdtemp(join(tmpdir(), prefix));
  tempRoots.push(sandbox);
  const root = join(sandbox, "approved repo");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
  const launchLogPath = join(sandbox, "control-plane.launches");
  const executablePath = await createFakeExecutable(sandbox, "control plane", launchLogPath);
  return { sandbox, root, configPath: join(sandbox, "config.json"), executablePath, launchLogPath };
}

/**
 * Fixture stand-in for the upstream control plane. Stage 6A must never launch it,
 * so any recorded launch is a failure signal for the daemon tests.
 */
async function createFakeExecutable(directory: string, name: string, launchLogPath: string): Promise<string> {
  const executableDirectory = join(directory, name);
  await mkdir(executableDirectory, { recursive: true });
  if (process.platform === "win32") {
    const path = join(executableDirectory, "fake-control-plane.cmd");
    await writeFile(path, `@echo off\r\necho launched>>"${launchLogPath}"\r\n`, "utf8");
    return path;
  }
  const path = join(executableDirectory, "fake-control-plane");
  await writeFile(path, `#!/bin/sh\necho launched >> ${JSON.stringify(launchLogPath)}\n`, "utf8");
  await chmod(path, 0o755);
  return path;
}

function repoSections(sandbox: Sandbox): Array<Record<string, unknown>> {
  return [{ repo_id: "fixture", display_name: "Runner fixture", root: sandbox.root, writes: { enabled: true } }];
}

function runnerDocument(sandbox: Sandbox, runner: Record<string, unknown>): Record<string, unknown> {
  return { repos: repoSections(sandbox), delegation_runner: runner };
}

async function writeConfig(sandbox: Sandbox, document: unknown): Promise<void> {
  await writeFile(sandbox.configPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
}

async function writeAndReject(sandbox: Sandbox, runner: Record<string, unknown>): Promise<RepoReaderError> {
  const document = { repos: repoSections(sandbox), delegation_runner: runner };
  await writeConfig(sandbox, document);
  return captureConfigError({ configPath: sandbox.configPath });
}

async function captureConfigError(source: RunnerStartupSource): Promise<RepoReaderError> {
  const failure = await resolveRunnerStartup(source).then(() => null, (error: unknown) => error);
  expect(failure).toBeInstanceOf(RepoReaderError);
  const error = failure as RepoReaderError;
  const { field, reason } = error.diagnostics as { field: string; reason: string };
  expect(field).toMatch(/^[a-z0-9_.]{1,60}$/);
  expect(reason).toMatch(/^[a-z0-9_]{1,40}$/);
  expect(error.message).not.toMatch(/[\r\n]/);
  return error;
}

async function expectNoArtifacts(sandbox: Sandbox): Promise<void> {
  await expect(access(join(sandbox.root, AGENT_RUNNER_RUNS_DIR))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(join(sandbox.root, ".chatgpt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(sandbox.launchLogPath)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(sandbox.root)).toEqual(["src"]);
}
