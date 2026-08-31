import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { runCodexTaskCli } from "../src/cli/run-codex-task.js";
import { createMcpServer } from "../src/register.js";
import { runSingleDelegation } from "../src/runner/single-run-entrypoint.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolCatalog } from "../src/tools/catalog.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const tempRoots: string[] = [];
const RESULT_FIXTURE = "RESULT fixture bytes, intentionally not parsed\n";

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("single-run entrypoint", () => {
  test("runs one eligible queued run through claim, submit, and completed observation", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090000Z-entrypoint-success";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);

    const result = await runSingle(fixture, runId);

    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "running",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed"
    });
    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "running",
      revision: 2,
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task",
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_get_operation_status",
      "codex_get_operation_status"
    ]);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("runs the bounded flow through an actual child-process CLI with bounded output", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["queued", "running", "completed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090001Z-cli-success";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);

    const { stdout, stderr } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        "src/cli/run-codex-task.ts",
        "--repo",
        "fixture",
        "--run",
        runId,
        "--control-plane",
        fixture.executablePath,
        "--config",
        fixture.configPath,
        "--call-timeout-ms",
        "5000"
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env },
        encoding: "utf8",
        maxBuffer: 64 * 1024,
        timeout: 15_000
      }
    );

    expect(Buffer.byteLength(stdout, "utf8")).toBeLessThan(4_096);
    expect(Buffer.byteLength(stderr, "utf8")).toBeLessThan(4_096);
    const result = JSON.parse(stdout.trim()) as Record<string, unknown>;
    expect(result).toMatchObject({
      repoId: "fixture",
      runId,
      status: "running",
      stopReason: "completed_observed",
      observations: 3,
      upstreamStatus: "completed"
    });
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "running", revision: 2 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_get_operation_status"))
      .toHaveLength(3);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("rejects an unknown repository before launching the control plane", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090002Z-cli-unknown-repo";
    await prepareRun(fixture, runId);

    await expect(runSingle(fixture, runId, "unknown-repo")).rejects.toMatchObject({
      code: "UNKNOWN_REPO"
    });
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
    expect(await readStatusIfPresent(fixture.root, runId)).toBeUndefined();
  });

  test("rejects an ineligible queued runner before creating lifecycle artifacts", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090003Z-cli-ineligible";
    await prepareRun(fixture, runId, "codex_sdk");

    await expect(runSingle(fixture, runId)).rejects.toMatchObject({
      code: "RUNNER_POLICY_BLOCKED",
      diagnostics: { reason: "unsupported_runner" }
    });
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
    expect(await readStatusIfPresent(fixture.root, runId)).toBeUndefined();
    const lifecycle = await readLifecycleArtifacts(fixture.root, runId);
    expect(lifecycle.lock).toBeUndefined();
    expect(lifecycle.events).toBeUndefined();
  });

  test("leaves a claimed run unchanged when the upstream submit fails", async () => {
    const fixture = await createFixture("submit-failure");
    const runId = "2026-08-31T090004Z-cli-upstream-failure";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);

    await expect(runSingle(fixture, runId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: true
    });

    expect(await readStatus(fixture.root, runId)).toMatchObject({
      status: "claimed",
      revision: 1,
      completed_at: null
    });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task"
    ]);
  });

  test("maps a running -> failed upstream sequence to a bounded local failure", async () => {
    const fixture = await createFixture("valid", {
      statusSequence: ["running", "failed"],
      recommendedPollAfterSeconds: 0
    });
    const runId = "2026-08-31T090006Z-cli-status-failure";
    await prepareRun(fixture, runId);
    const beforeTask = await readTaskArtifacts(fixture.root, runId);

    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = await runCodexTaskCli(cliArgs(fixture, runId), {
      cwd: process.cwd(),
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    });

    expect(code).toBe(1);
    expect(stderr).toEqual([]);
    expect(Buffer.byteLength(stdout.join("\n"), "utf8")).toBeLessThan(4_096);
    const result = JSON.parse(stdout.join("\n")) as Record<string, unknown>;
    expect(result).toEqual({
      repoId: "fixture",
      runId,
      status: "failed",
      stopReason: "failed",
      observations: 2,
      upstreamStatus: "failed"
    });
    const status = await readStatus(fixture.root, runId);
    expect(status).toMatchObject({
      status: "failed",
      revision: 3,
      result_found: false
    });
    expect(status.completed_at).not.toBeNull();
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "failed"
    ]);
    expect(await readTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    assertLifecycleHasNoControlPlaneIds(await readLifecycleArtifacts(fixture.root, runId));
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_submit_task",
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_get_operation_status"
    ]);
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(2);
  });

  test("rejects forbidden, unknown, and malformed CLI arguments without launching", async () => {
    const fixture = await createFixture("valid");
    const runId = "2026-08-31T090005Z-cli-arguments";
    const cases = [
      {
        args: [...cliArgs(fixture, runId), "--cwd", fixture.root],
        message: "Unknown option: --cwd"
      },
      {
        args: [...cliArgs(fixture, runId), "--root", fixture.root],
        message: "Unknown option: --root"
      },
      {
        args: [...cliArgs(fixture, runId), "--command", "echo"],
        message: "Unknown option: --command"
      },
      {
        args: [...cliArgs(fixture, runId), "--unknown"],
        message: "Unknown option: --unknown"
      },
      {
        args: cliArgs(fixture, "not-a-run-id"),
        message: "Invalid value for --run."
      }
    ];

    for (const testCase of cases) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const code = await runCodexTaskCli(testCase.args, {
        cwd: process.cwd(),
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line)
      });

      expect(code).toBe(2);
      expect(stdout).toEqual([]);
      expect(stderr.join("\n")).toContain(testCase.message);
      expect(stderr.join("\n")).toContain("Usage: run-codex-task");
    }
    expect(await readLaunches(fixture.launchLogPath)).toHaveLength(0);
  });

  test("keeps runner execution out of the public MCP tool surface", async () => {
    const fixture = await createFixture("valid");
    const server = createMcpServer({ registry: fixture.registry });
    const client = new Client({ name: "single-run-entrypoint-test", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([
      server.connect(serverTransport),
      client.connect(clientTransport)
    ]);
    try {
      const listed = await client.listTools();
      const names = listed.tools.map(({ name }) => name);
      expect(new Set(names)).toEqual(new Set(toolCatalog.map((tool) => tool.name)));
      expect(names).not.toContain("run_codex_task");
      expect(names).not.toContain("repo_run_codex_task");
    } finally {
      await client.close();
      await server.close();
    }
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  configPath: string;
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
};

type FakeExecutableOptions = {
  statusSequence?: string[];
  recommendedPollAfterSeconds?: number;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(scenario = "valid", options: FakeExecutableOptions = {}): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "single-run-entrypoint-"));
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const config = {
    repos: [{ repo_id: "fixture", display_name: "Single-run fixture", root }],
    limits: {}
  };
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify(config, null, 2)}\n`, "utf8");
  const registry = await RootRegistry.fromConfig(config);
  const executable = await createFakeExecutable(tempRoot, scenario, options);
  return { root, registry, configPath, ...executable };
}

async function prepareRun(
  fixture: Fixture,
  runId: string,
  runner: "codex_app_server" | "codex_sdk" = "codex_app_server"
): Promise<void> {
  const manifest = await writeQueuedV3Run(fixture.root, runId, { runner });
  await writeFile(join(fixture.root, manifest.result_json_path), RESULT_FIXTURE, "utf8");
}

async function runSingle(
  fixture: Fixture,
  runId: string,
  repoId = "fixture"
) {
  return runSingleDelegation({
    configPath: fixture.configPath,
    repoId,
    runId,
    executablePath: fixture.executablePath,
    callTimeoutMs: 5_000
  });
}

function cliArgs(fixture: Fixture, runId: string): string[] {
  return [
    "--repo",
    "fixture",
    "--run",
    runId,
    "--control-plane",
    fixture.executablePath,
    "--config",
    fixture.configPath,
    "--call-timeout-ms",
    "5000"
  ];
}

async function createFakeExecutable(
  directory: string,
  scenario: string,
  options: FakeExecutableOptions
): Promise<{ executablePath: string; launchLogPath: string; callLogPath: string }> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  const env = [
    `FAKE_CONTROL_PLANE_SCENARIO=${scenario}`,
    `FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}`,
    `FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}`,
    ...(options.statusSequence === undefined ? [] : [
      `FAKE_CONTROL_PLANE_STATUS_SEQUENCE=${options.statusSequence.join(",")}`
    ]),
    ...(options.recommendedPollAfterSeconds === undefined ? [] : [
      `FAKE_CONTROL_PLANE_RECOMMENDED_POLL_AFTER_SECONDS=${String(options.recommendedPollAfterSeconds)}`
    ])
  ];

  if (process.platform === "win32") {
    const executablePath = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      ...env.map((entry) => {
        const separator = entry.indexOf("=");
        return `set "${entry.slice(0, separator)}=${entry.slice(separator + 1)}"`;
      }),
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, launchLogPath, callLogPath };
  }

  const executablePath = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `${env.map((entry) => {
      const separator = entry.indexOf("=");
      return `${entry.slice(0, separator)}=${shellQuote(entry.slice(separator + 1))}`;
    }).join(" ")} exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, launchLogPath, callLogPath };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await readStatusIfPresent(root, runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return status;
}

async function readStatusIfPresent(root: string, runId: string): Promise<AgentRunnerStatus | undefined> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  return status === undefined ? undefined : AgentRunnerStatusSchema.parse(status);
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function readTaskArtifacts(root: string, runId: string): Promise<Record<string, Buffer>> {
  const paths = runPaths(runId);
  return {
    prompt: await readFile(join(root, paths.prompt_path)),
    manifest: await readFile(join(root, paths.manifest_path)),
    result: await readFile(join(root, paths.result_json_path))
  };
}

async function readLifecycleArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = runPaths(runId);
  return {
    lock: await readOptional(join(root, paths.lock_path)),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path))
  };
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
}

async function readLaunches(path: string): Promise<string[]> {
  const raw = await readOptional(path);
  return raw === undefined ? [] : raw.split(/\r?\n/).filter(Boolean);
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

function assertLifecycleHasNoControlPlaneIds(lifecycle: Record<string, string | undefined>): void {
  const text = Object.values(lifecycle).filter((value): value is string => value !== undefined).join("\n");
  expect(text).not.toMatch(/operation-|gpt-repo:fixture:|canonical-project|thread-|turn-|workflow-/);
}
