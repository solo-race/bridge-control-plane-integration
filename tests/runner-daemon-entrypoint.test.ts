import { access, chmod, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { AGENT_RUNNER_RUNS_DIR } from "../src/delegation/artifact-contracts.js";
import { DelegationRunnerDaemon, sleepUntil } from "../src/runner/runner-daemon.js";
import { runRunnerMain, type RunnerMainIo } from "../src/runner/main.js";
import { resolveRunnerStartup, type RunnerStartupEnabled } from "../src/runner/runner-config.js";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Sandbox = {
  sandbox: string;
  root: string;
  configPath: string;
  executablePath: string;
  launchLogPath: string;
};

type CapturedCli = {
  lines: string[];
  errors: string[];
  stdout: (line: string) => void;
  stderr: (line: string) => void;
};

describe("runner daemon entrypoint", () => {
  test("reports bounded usage errors without touching the repository", async () => {
    const sandbox = await createSandbox("runner-entrypoint-usage-");
    await writeConfig(sandbox, runnerDocument(sandbox, { enabled: true, repos: ["fixture"] }));
    const scenarios: Array<{ name: string; argv: string[]; message: string }> = [
      { name: "no options", argv: [], message: "Missing required option: --config." },
      { name: "unknown option", argv: ["--root", sandbox.root], message: "Unknown option: --root" },
      { name: "positional argument", argv: ["config.json"], message: "Unexpected positional argument: config.json" },
      { name: "duplicate option", argv: ["--config=a.json", "--config=b.json"], message: "Duplicate option: --config" },
      { name: "empty value", argv: ["--config="], message: "Invalid value for --config." },
      { name: "missing value", argv: ["--config"], message: "Missing value for --config." },
      { name: "dash-prefixed value", argv: ["--control-plane", "--config"], message: "Missing value for --control-plane." },
      {
        name: "relative control plane",
        argv: ["--config", sandbox.configPath, "--control-plane", "relative-control-plane"],
        message: "an absolute path is required"
      }
    ];

    for (const scenario of scenarios) {
      const cli = captureCli();
      const code = await runRunnerMain(scenario.argv, {
        cwd: sandbox.sandbox,
        env: {},
        stdout: cli.stdout,
        stderr: cli.stderr
      });

      expect(code, scenario.name).toBe(2);
      expect(cli.lines, scenario.name).toEqual([]);
      expect(cli.errors[0], scenario.name).toContain(scenario.message);
      expect(cli.errors[1], scenario.name).toContain("Usage: run-codex-runner");
      expect(cli.errors, scenario.name).toHaveLength(2);
    }
    await expectNoArtifacts(sandbox);
  });

  test("prints one disabled line and creates nothing", async () => {
    const sandbox = await createSandbox("runner-entrypoint-disabled-");

    await writeConfig(sandbox, runnerDocument(sandbox, { enabled: false }));
    const explicit = captureCli();
    expect(await runRunnerMain(["--config", sandbox.configPath], {
      cwd: sandbox.sandbox,
      env: {},
      stdout: explicit.stdout,
      stderr: explicit.stderr
    })).toBe(0);
    expect(parseSingleLine(explicit.lines)).toEqual({ status: "disabled", reason: "disabled" });
    expect(explicit.errors).toEqual([]);

    await writeConfig(sandbox, { repos: repoSections(sandbox) });
    const absent = captureCli();
    expect(await runRunnerMain([`--config=${sandbox.configPath}`], {
      cwd: sandbox.sandbox,
      env: {},
      stdout: absent.stdout,
      stderr: absent.stderr
    })).toBe(0);
    expect(parseSingleLine(absent.lines)).toEqual({ status: "disabled", reason: "disabled" });

    await expectNoArtifacts(sandbox);
  });

  test("resolves the configuration path from the environment and the local default", async () => {
    const sandbox = await createSandbox("runner-entrypoint-precedence-");
    await writeConfig(sandbox, runnerDocument(sandbox, { enabled: false }));

    const fromEnvironment = captureCli();
    expect(await runRunnerMain([], {
      cwd: sandbox.sandbox,
      env: { GPT_REPO_CONFIG: sandbox.configPath },
      stdout: fromEnvironment.stdout,
      stderr: fromEnvironment.stderr
    })).toBe(0);
    expect(parseSingleLine(fromEnvironment.lines)).toEqual({ status: "disabled", reason: "disabled" });

    const defaultPath = join(sandbox.sandbox, "config.local.json");
    await writeFile(defaultPath, `${JSON.stringify({ repos: repoSections(sandbox) }, null, 2)}\n`, "utf8");
    const fromDefault = captureCli();
    expect(await runRunnerMain([], {
      cwd: sandbox.sandbox,
      env: {},
      stdout: fromDefault.stdout,
      stderr: fromDefault.stderr
    })).toBe(0);
    expect(parseSingleLine(fromDefault.lines)).toEqual({ status: "disabled", reason: "disabled" });

    const missing = captureCli();
    expect(await runRunnerMain(["--config", join(sandbox.sandbox, "absent.json")], {
      cwd: sandbox.sandbox,
      env: {},
      stdout: missing.stdout,
      stderr: missing.stderr
    })).toBe(0);
    expect(parseSingleLine(missing.lines)).toEqual({ status: "disabled", reason: "missing_configuration" });

    await expectNoArtifacts(sandbox);
  });

  test("reports a bounded configuration failure", async () => {
    const sandbox = await createSandbox("runner-entrypoint-invalid-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: join("relative", "control-plane") }
    }));
    const cli = captureCli();

    const code = await runRunnerMain(["--config", sandbox.configPath], {
      cwd: sandbox.sandbox,
      env: {},
      stdout: cli.stdout,
      stderr: cli.stderr
    });

    expect(code).toBe(1);
    expect(cli.lines).toEqual([]);
    expect(cli.errors).toHaveLength(1);
    expect(cli.errors[0]).toMatch(/^Error: Invalid delegation_runner configuration: control_plane\.executable \(not_absolute\)\.$/);
    await expectNoArtifacts(sandbox);
  });

  test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "reports a permission error for an unreadable default config instead of a missing option",
    async () => {
      const sandbox = await createSandbox("runner-entrypoint-config-permissions-");
      const defaultPath = join(sandbox.sandbox, "config.local.json");
      await writeFile(defaultPath, "{}", { mode: 0o000 });
      const cli = captureCli();

      expect(await runRunnerMain([], {
        cwd: sandbox.sandbox,
        env: {},
        stdout: cli.stdout,
        stderr: cli.stderr
      })).toBe(1);
      expect(cli.lines).toEqual([]);
      expect(cli.errors).toEqual(["Error: Invalid delegation_runner configuration: config (permission_denied)."]);
      await expectNoArtifacts(sandbox);
    }
  );

  test("stops an enabled daemon when the process receives a stop signal", async () => {
    const sandbox = await createSandbox("runner-entrypoint-stop-");
    await writeConfig(sandbox, runnerDocument(sandbox, {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: sandbox.executablePath, call_timeout_ms: 45_000 },
      scan_interval_ms: 1_000
    }));
    const cli = captureCli();
    const listenersBefore = process.listeners("SIGINT");
    const termListenersBefore = process.listeners("SIGTERM");
    const previousEntry = process.argv[1];
    let code = -1;

    try {
      // The installed executable runs as the direct entry, which owns the
      // process signal handlers; the guard reads process.argv[1] synchronously.
      process.argv[1] = fileURLToPath(new URL("../src/runner/main.ts", import.meta.url));
      const running = runRunnerMain(
        ["--config", sandbox.configPath, "--control-plane", sandbox.executablePath],
        { cwd: sandbox.sandbox, env: {}, stdout: cli.stdout, stderr: cli.stderr } satisfies RunnerMainIo
      );
      const stop = await waitForStopHandler(listenersBefore);
      // The stop request is delivered to a daemon that already completed its
      // first pass. A stop that lands during startup is bounded and tested
      // separately; this test covers stopping a scanning daemon.
      await waitForFirstPass(join(sandbox.root, AGENT_RUNNER_RUNS_DIR, ".runner-supervisor.json"));
      stop();
      code = await running;
    } finally {
      process.argv[1] = previousEntry;
    }

    expect(code).toBe(0);
    expect(cli.errors).toEqual([]);
    const stopLine = parseSingleLine(cli.lines);
    expect(stopLine).toMatchObject({ status: "stopped", stop_reason: "signal" });
    expect(stopLine.passes).toBeGreaterThanOrEqual(1);
    expect(process.listeners("SIGINT")).toEqual(listenersBefore);
    expect(process.listeners("SIGTERM")).toEqual(termListenersBefore);
    await expectOnlySupervisorState(sandbox);
  });

  test("keeps scanning on the configured cadence until a stop is requested", async () => {
    const sandbox = await createSandbox("runner-daemon-cadence-");
    const startup = await enabledStartup(sandbox);

    vi.useFakeTimers();
    try {
      const daemon = new DelegationRunnerDaemon({ startup });
      const running = daemon.run();
      // Every pass does real I/O (discovery plus the supervisor publication),
      // so each faked cadence interval is followed by a bounded real-time wait
      // for the pass it released instead of a fixed real-time guess.
      for (let interval = 0; interval < 2; interval += 1) {
        const previous = daemon.snapshot().lastScanAt;
        // The daemon must be parked in its cadence sleep before the interval is
        // released, otherwise the advance can land while its pass still runs.
        // Fake timers freeze `Date`, so both waits count iterations.
        for (let attempt = 0; attempt < 400 && vi.getTimerCount() === 0; attempt += 1) {
          await sleep(5);
        }
        await vi.advanceTimersByTimeAsync(1_000);
        for (let attempt = 0; attempt < 400; attempt += 1) {
          const scannedAt = daemon.snapshot().lastScanAt;
          if (scannedAt !== null && scannedAt !== previous) break;
          await sleep(5);
        }
        expect(daemon.snapshot().lastScanAt).not.toBe(previous);
      }
      daemon.requestStop("requested");

      const result = await running;
      expect(result.stopReason).toBe("requested");
      expect(result.passes).toBeGreaterThanOrEqual(3);
      expect(result.lastPass?.repos.map((repo) => repo.repoId)).toEqual(["fixture"]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
    await expectOnlySupervisorState(sandbox);
  });

  test("does not scan when the stop precedes the run and keeps the first reason", async () => {
    const sandbox = await createSandbox("runner-daemon-prearranged-");
    const startup = await enabledStartup(sandbox);
    const daemon = new DelegationRunnerDaemon({ startup, io: { stdout: () => undefined } });

    daemon.requestStop("signal");
    daemon.requestStop("requested");

    await expect(daemon.run()).resolves.toMatchObject({
      stopReason: "signal",
      passes: 0,
      lastPass: null
    });
    await expectOnlySupervisorState(sandbox);
  });

  test("sleepUntil resolves early on abort and leaves no pending timer", async () => {
    vi.useFakeTimers();
    try {
      const started = Date.now();
      const controller = new AbortController();
      let settled = false;
      const pending = sleepUntil(60_000, controller.signal).then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(settled).toBe(false);

      controller.abort();
      await pending;
      expect(settled).toBe(true);
      expect(Date.now() - started).toBeLessThan(60_000);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });

  test("sleepUntil resolves immediately for an already aborted signal", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      controller.abort();

      await expect(sleepUntil(60_000, controller.signal)).resolves.toBeUndefined();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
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
 * so any recorded launch is a failure signal here.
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
  return [{ repo_id: "fixture", display_name: "Runner fixture", root: sandbox.root }];
}

function runnerDocument(sandbox: Sandbox, runner: Record<string, unknown>): Record<string, unknown> {
  return { repos: repoSections(sandbox), delegation_runner: runner };
}

async function writeConfig(sandbox: Sandbox, document: unknown): Promise<void> {
  await writeFile(sandbox.configPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
}

async function enabledStartup(sandbox: Sandbox): Promise<RunnerStartupEnabled> {
  await writeConfig(sandbox, runnerDocument(sandbox, {
    enabled: true,
    repos: ["fixture"],
    control_plane: { executable: sandbox.executablePath },
    scan_interval_ms: 1_000
  }));
  const startup = await resolveRunnerStartup({ configPath: sandbox.configPath });
  if (!startup.enabled) {
    throw new Error("Expected an enabled runner startup fixture.");
  }
  return startup;
}

function captureCli(): CapturedCli {
  const lines: string[] = [];
  const errors: string[] = [];
  return {
    lines,
    errors,
    stdout: (line: string) => { lines.push(line); },
    stderr: (line: string) => { errors.push(line); }
  };
}

function parseSingleLine(lines: string[]): Record<string, unknown> {
  expect(lines).toHaveLength(1);
  return JSON.parse(lines[0]) as Record<string, unknown>;
}

/** Deliver the stop signal to the handler the entrypoint registered for the process. */
async function waitForStopHandler(known: ReadonlyArray<NodeJS.SignalsListener>): Promise<() => void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    const handler = process.listeners("SIGINT").find((candidate) => !known.includes(candidate));
    if (handler !== undefined) {
      return () => { handler("SIGINT"); };
    }
    await setImmediate();
  }
  throw new Error("The runner entrypoint did not register a stop handler.");
}

/**
 * Wait until the published supervisor state reports a completed pass, which is
 * the only durable evidence that the daemon left its startup phase.
 */
async function waitForFirstPass(statePath: string): Promise<void> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const published = await readFile(statePath, "utf8")
      .then((raw) => JSON.parse(raw) as { last_scan_at?: string | null })
      .catch(() => undefined);
    if (published?.last_scan_at) return;
    await sleep(10);
  }
  throw new Error("The runner daemon did not complete a first pass.");
}

async function expectNoArtifacts(sandbox: Sandbox): Promise<void> {
  await expect(access(join(sandbox.root, AGENT_RUNNER_RUNS_DIR))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(join(sandbox.root, ".chatgpt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(sandbox.launchLogPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(resolve(sandbox.root, "runner.lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readdir(sandbox.root)).toEqual(["src"]);
}

/**
 * A daemon that ran owns exactly one artifact from Stage 6D onward: its
 * supervisor state, which reports the stopped process. No run-scoped artifact,
 * no lease, and no upstream launch may appear.
 */
async function expectOnlySupervisorState(sandbox: Sandbox): Promise<void> {
  expect(await readdir(join(sandbox.root, AGENT_RUNNER_RUNS_DIR))).toEqual([".runner-supervisor.json"]);
  expect(JSON.parse(await readFile(join(sandbox.root, AGENT_RUNNER_RUNS_DIR, ".runner-supervisor.json"), "utf8")))
    .toMatchObject({ repo_id: "fixture", status: "stopped", active_run_id: null, last_claimed_run_id: null });
  await expect(access(sandbox.launchLogPath)).rejects.toMatchObject({ code: "ENOENT" });
  await expect(access(resolve(sandbox.root, "runner.lock.json"))).rejects.toMatchObject({ code: "ENOENT" });
  expect((await readdir(sandbox.root)).sort()).toEqual([".chatgpt", "src"]);
}
