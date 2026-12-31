import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import {
  CodexControlPlaneAdapter,
  controlPlaneClientRequestId,
  type CodexControlPlaneAdapterOptions
} from "../src/runner/codex-control-plane-adapter.js";

const RUN_ONE = "2026-08-27T010203Z-stage-one";
const RUN_TWO = "2026-08-27T010204Z-stage-one";
const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const adapters: CodexControlPlaneAdapter[] = [];
const tempPaths: string[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(adapters.splice(0).map((adapter) => adapter.close()));
  await Promise.all(tempPaths.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("CodexControlPlaneAdapter", () => {
  it("starts a readable JavaScript entrypoint via Node without requiring an executable shim", async () => {
    const { adapter } = await createAdapter("valid", { executablePath: fixturePath });
    await adapter.connect();
    expect(await adapter.health()).toMatchObject({ overallStatus: "healthy", serverName: "codex-control-plane-mcp" });
  });

  it("connects once to the configured executable in forced client mode and closes repeatedly", async () => {
    const { adapter } = await createAdapter("valid", {
      executionMode: "worker",
      args: ["--unrestricted"],
      env: { CODEX_MCP_EXECUTION_MODE: "inline" },
      command: "not-the-configured-executable",
      shell: true
    });

    await Promise.all([adapter.connect(), adapter.connect()]);
    const health = await adapter.health();

    expect(health).toMatchObject({
      serverName: "codex-control-plane-mcp",
      contractVersion: "1",
      overallStatus: "healthy",
      pollRecommended: false
    });
    expect(health).not.toHaveProperty("futureHealthField");
    await adapter.close();
    await adapter.close();
  });

  it("coalesces concurrent reconnects that wait for shutdown", async () => {
    const { adapter, launchLogPath } = await createAdapter("valid");
    await adapter.connect();

    const closing = adapter.close();
    await Promise.all([closing, adapter.connect(), adapter.connect()]);
    await adapter.health();

    const launches = (await readFile(launchLogPath, "utf8")).trim().split(/\r?\n/);
    expect(launches).toHaveLength(2);
  });

  it("rejects malformed health identity and contract fields", async () => {
    const { adapter } = await createAdapter("malformed-health");
    await adapter.connect();

    await expect(adapter.health()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  it.each(["worker-legacy", "worker-contradiction"])("fails closed on %s admission reports", async scenario => {
    const { adapter } = await createAdapter(scenario);
    await adapter.connect();
    await expect(adapter.workerAdmission(2_000)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "schema", tool: "codex_get_worker_status" }
    });
  });

  it("caps the admission RPC by the remaining wait, not the normal call timeout", async () => {
    const { adapter } = await createAdapter("worker-timeout");
    await adapter.connect();
    const started = performance.now();
    await expect(adapter.workerAdmission(100)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      diagnostics: { category: "timeout", tool: "codex_get_worker_status" }
    });
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  it("preflights only the configured approved repository root", async () => {
    const { adapter, root } = await createAdapter("valid");
    await adapter.connect();

    const preflight = await adapter.preflight();

    expect(preflight).toMatchObject({ ok: true, status: "ok", cwd: root, projectId: "canonical-project" });
    expect(preflight).not.toHaveProperty("futurePreflightField");
  });

  it("accepts a redacted public cwd while sending the exact approved root", async () => {
    const { adapter, root, callLogPath } = await createAdapter("preflight-redacted-cwd");
    await adapter.connect();

    const preflight = await adapter.preflight();
    expect(preflight).toMatchObject({
      ok: true,
      status: "ok",
      cwd: "<agent-safe-path-reference>",
      projectId: "canonical-project",
      pollRecommended: false
    });

    const calls = (await readFile(callLogPath, "utf8"))
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line) as { name: string; args: Record<string, unknown> });
    expect(calls.find(({ name }) => name === "codex_preflight_project_run")).toEqual({
      name: "codex_preflight_project_run",
      args: {
        project_id: root,
        cwd: root,
        workflow_kind: "write",
        live_probe: false
      }
    });
  });

  it("rejects malformed preflight responses", async () => {
    const { adapter } = await createAdapter("malformed-preflight");
    await adapter.connect();

    await expect(adapter.preflight()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  it("rejects unavailable and non-directory approved roots before connecting", async () => {
    const tempRoot = await createTempDirectory("gpt-repo-control-plane-invalid-root-");
    tempPaths.push(tempRoot);
    const missingRoot = join(tempRoot, "missing");
    const fileRoot = join(tempRoot, "not-a-directory");
    await writeFile(fileRoot, "not a directory\n", "utf8");

    for (const root of [missingRoot, fileRoot]) {
      const adapter = new CodexControlPlaneAdapter({
        runner: "codex_app_server",
        executablePath: join(tempRoot, "unused-executable"),
        repository: { repoId: "repo-one", root },
        callTimeoutMs: 5_000
      });
      adapters.push(adapter);

      await expect(adapter.connect()).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED"
      } satisfies Partial<RepoReaderError>);
    }
  });

  it("submits a new-thread operation with deterministic repo/run identity and authoritative prompt path", async () => {
    const { adapter, callLogPath } = await createAdapter("valid", {}, "repo-one");
    await adapter.connect();

    const first = await adapter.submit(RUN_ONE, { timeout_seconds: 900 });
    const retry = await adapter.submit(RUN_ONE);
    const differentRun = await adapter.submit(RUN_TWO);

    expect(first.operationType).toBe("start_chat");
    expect(first.clientRequestId).toBe(`gpt-repo:repo-one:${RUN_ONE}`);
    expect(retry.operationId).toBe(first.operationId);
    expect(retry.clientRequestId).toBe(first.clientRequestId);
    expect(differentRun.clientRequestId).not.toBe(first.clientRequestId);
    expect(differentRun.operationId).not.toBe(first.operationId);
    const [firstCall, retryCall] = (await readFile(callLogPath, "utf8")).trim().split("\n").map(line => JSON.parse(line));
    expect(firstCall).toMatchObject({ name: "codex_submit_task" });
    expect(firstCall.args).not.toHaveProperty("timeout_seconds");
    expect(firstCall.args).not.toHaveProperty("worker_admission");
    // Keep the worker's project-wide write lock on both submit and retry.
    expect(firstCall.args).not.toHaveProperty("resource_keys");
    expect(retryCall.args).toEqual(firstCall.args);
  });

  it("changes deterministic identity when the approved repository changes", async () => {
    const first = await createAdapter("valid", {}, "repo-one");
    const second = await createAdapter("valid", {}, "repo-two");
    await Promise.all([first.adapter.connect(), second.adapter.connect()]);

    const [firstOperation, secondOperation] = await Promise.all([
      first.adapter.submit(RUN_ONE),
      second.adapter.submit(RUN_ONE)
    ]);

    expect(firstOperation.clientRequestId).not.toBe(secondOperation.clientRequestId);
    expect(controlPlaneClientRequestId("repo-one", RUN_ONE)).toBe(firstOperation.clientRequestId);
  });

  it("polls a bounded operation status and tolerates additive upstream fields", async () => {
    const { adapter } = await createAdapter("valid");
    await adapter.connect();
    const submitted = await adapter.submit(RUN_ONE);

    const status = await adapter.getStatus(submitted.operationId);

    expect(status).toMatchObject({
      operationId: submitted.operationId,
      clientRequestId: submitted.clientRequestId,
      status: "queued",
      phase: "queued",
      pollRecommended: true
    });
    expect(status).not.toHaveProperty("additiveOperationField");
    expect(status.queueState).not.toHaveProperty("additiveQueueField");
  });

  it("rejects operation status without required identity", async () => {
    const { adapter } = await createAdapter("malformed-status");
    await adapter.connect();
    const submitted = await adapter.submit(RUN_ONE);

    await expect(adapter.getStatus(submitted.operationId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  it("rejects operation status without required state", async () => {
    const { adapter } = await createAdapter("malformed-status-state");
    await adapter.connect();
    const submitted = await adapter.submit(RUN_ONE);

    await expect(adapter.getStatus(submitted.operationId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  it("classifies observable upstream not-found errors", async () => {
    const { adapter } = await createAdapter("valid");
    await adapter.connect();

    await expect(adapter.getStatus("missing")).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_NOT_FOUND"
    } satisfies Partial<RepoReaderError>);
  });

  it("classifies observable upstream invalid-request errors", async () => {
    const { adapter } = await createAdapter("valid");
    await adapter.connect();

    await expect(adapter.getStatus("invalid")).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST"
    } satisfies Partial<RepoReaderError>);
  });

  it("distinguishes database contention during initialization from an SDK timeout", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter } = await createAdapter("startup-sqlite-busy");
    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED", retryable: true,
      diagnostics: { category: "sqlite_busy", upstream_code: "CODEX_STATE_BUSY", lock_wait_ms: 315, db_retry_count: 2 }
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("Untrusted");
    expect(log.mock.calls.map(([line]) => JSON.parse(line).event)).not.toContain("plane_process_exit");
  });

  it("retains evidence of a child exiting during initialization", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter } = await createAdapter("startup-exit");
    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED", diagnostics: { category: "process_exit" }
    });
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "plane_process_exit", phase: "connecting" })
    );
  });

  it("reports invalid stdio frames without attributing late or ambiguous frames to other calls", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter } = await createAdapter("bad-worker-frames");
    await adapter.connect();
    for (const category of ["mcp_protocol", "mcp_protocol", "timeout"]) {
      await expect(adapter.workerAdmission(250)).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_CALL_FAILED", diagnostics: { category }
      });
    }
    await Promise.all([
      expect(adapter.workerAdmission(250)).rejects.toMatchObject({ diagnostics: { category: "timeout" } }),
      expect(adapter.health()).resolves.toMatchObject({ overallStatus: "healthy" })
    ]);
    expect(JSON.stringify(log.mock.calls)).not.toContain("Untrusted");
  });

  it("reports protocol failures without logging SDK error messages or late responses", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter } = await createAdapter("late-protocol-error");
    await adapter.connect();
    for (let call = 0; call < 2; call++) {
      await expect(adapter.health()).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_CALL_FAILED", diagnostics: { category: "mcp_protocol" }
      });
    }
    const logs = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(logs.filter(row => row.event === "plane_protocol_error")).toHaveLength(1);
    expect(logs.at(-1)).toMatchObject({ event: "plane_rpc_failed", category: "mcp_protocol" });
    expect(JSON.stringify(logs)).not.toContain("Untrusted");
  });

  it("classifies other upstream MCP tool failures without exposing their message", async () => {
    const { adapter } = await createAdapter("valid");
    await adapter.connect();

    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    await expect(adapter.getStatus("busy")).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      retryable: true,
      message: "Codex control-plane MCP call failed.",
      diagnostics: { category: "upstream_error" }
    } satisfies Partial<RepoReaderError>);
    expect(JSON.parse(log.mock.calls.at(-1)![0])).toMatchObject({
      event: "plane_rpc_failed", operation_id: "busy", tool: "codex_get_operation_status", upstream_code: "CODEX_STATE_BUSY"
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain("State DB is busy.");
  });

  it("classifies executable startup failures without exposing process details", async () => {
    const { adapter, executablePath } = await createAdapter("valid");
    await rm(executablePath, { force: true });

    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED",
      message: "Could not start the Codex control-plane MCP process.",
      diagnostics: { category: "spawn" }
    } satisfies Partial<RepoReaderError>);
    await adapter.close();
  });

  it.skipIf(process.platform === "win32")("distinguishes denied execution from a missing script interpreter", async () => {
    const { adapter, executablePath } = await createAdapter("valid");
    await chmod(executablePath, 0o644);
    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED",
      diagnostics: { category: "permission_denied" }
    });

    await writeFile(executablePath, `#!${join(executablePath, "missing-interpreter")}\n`);
    await chmod(executablePath, 0o755);
    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED",
      diagnostics: { category: "spawn" }
    });
  });

  it.skipIf(process.platform === "win32")("waits for child shutdown after MCP protocol initialization fails", async () => {
    const { adapter, executablePath, launchLogPath } = await createAdapter("valid");
    const scriptPath = `${executablePath}.mjs`;
    await writeFile(scriptPath, `
      import { createInterface } from "node:readline";
      import { writeFileSync } from "node:fs";
      const lines = createInterface({ input: process.stdin });
      lines.once("line", (line) => {
        const { id } = JSON.parse(line);
        console.log(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
      });
      lines.once("close", () => {
        setTimeout(() => writeFileSync(${JSON.stringify(launchLogPath)}, "stopped"), 100);
      });
    `);
    await writeFile(executablePath, `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(scriptPath)}\n`);

    await expect(adapter.connect()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED",
      diagnostics: { category: "mcp_protocol" }
    });
    expect(await readFile(launchLogPath, "utf8")).toBe("stopped");
  });

  it("rejects a malformed summary when the raw interaction prompt is omitted", async () => {
    const { adapter } = await createAdapter("answer-worker-bad-summary");
    await adapter.connect();
    const submitted = await adapter.submit(RUN_ONE);
    await expect(adapter.listPendingInteractions(submitted.operationId)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { paths: ["interactions.0.promptSummary.sha256"] }
    });
  });

  it("establishes bounded pending-interaction, answer, and interrupt contracts", async () => {
    const { adapter } = await createAdapter("valid");
    await adapter.connect();
    const submitted = await adapter.submit(RUN_ONE);

    const pending = await adapter.listPendingInteractions(submitted.operationId);
    const answer = await adapter.answerInteraction({
      kind: "approval",
      interactionId: pending.interactions[0]!.interactionId,
      decisionPayload: {
        acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git status"] }
      }
    });
    const interrupt = await adapter.interrupt(submitted.operationId);

    expect(pending.returnedCount).toBe(2);
    expect(pending.interactions[0]).toMatchObject({
      status: "pending",
      terminal: false,
      availableDecisions: [
        { acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } },
        "decline"
      ]
    });
    expect(answer).toMatchObject({
      answered: true,
      responseRedacted: false,
      interaction: {
        interactionId: pending.interactions[0]!.interactionId,
        status: "answered"
      }
    });
    expect(interrupt).toMatchObject({ commandType: "codex_interrupt_turn", executionMode: "client" });
  });

  it.each(["codex_app_server", "pi_rpc"] as const)("inherits bounded settings in client mode for %s", async (runner) => {
    const previousPermissionMode = process.env.CODEX_MCP_PERMISSION_MODE;
    const previousExecutionMode = process.env.CODEX_MCP_EXECUTION_MODE;
    const previousInstructionsFile = process.env.CODEX_MCP_INSTRUCTIONS_FILE;
    const previousLogPath = process.env.CODEX_CONTROL_PLANE_MCP_LOG;
    const previousBridgeConfig = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
    const previousPiAgentDir = process.env.PI_CODING_AGENT_DIR;
    const previousPiSessionDir = process.env.PI_SESSION_DIR;
    process.env.CODEX_WORKSPACE_BRIDGE_CONFIG = "/tmp/bridge config.json";
    process.env.CODEX_MCP_PERMISSION_MODE = "inherit";
    process.env.CODEX_MCP_EXECUTION_MODE = "worker";
    process.env.CODEX_MCP_INSTRUCTIONS_FILE = "/tmp/unlisted-instructions.md";
    process.env.CODEX_CONTROL_PLANE_MCP_LOG = "/tmp/control plane logs/server.log";
    process.env.PI_CODING_AGENT_DIR = "/tmp/pi-agent";
    process.env.PI_SESSION_DIR = "/tmp/pi-sessions";
    try {
      const { adapter, environmentLogPath } = await createAdapter("valid", { runner });
      await adapter.connect();

      expect(JSON.parse(await readFile(environmentLogPath, "utf8"))).toEqual({
        executionMode: "client",
        permissionMode: "inherit",
        logPath: "/tmp/control plane logs/server.log",
        instructionsFile: null,
        bridgeConfig: "/tmp/bridge config.json",
        piAgentDir: runner === "pi_rpc" ? "/tmp/pi-agent" : null,
        piSessionDir: runner === "pi_rpc" ? "/tmp/pi-sessions" : null
      });
    } finally {
      setEnvironment("CODEX_MCP_PERMISSION_MODE", previousPermissionMode);
      setEnvironment("CODEX_WORKSPACE_BRIDGE_CONFIG", previousBridgeConfig);
      setEnvironment("CODEX_MCP_EXECUTION_MODE", previousExecutionMode);
      setEnvironment("CODEX_MCP_INSTRUCTIONS_FILE", previousInstructionsFile);
      setEnvironment("CODEX_CONTROL_PLANE_MCP_LOG", previousLogPath);
      setEnvironment("PI_CODING_AGENT_DIR", previousPiAgentDir);
      setEnvironment("PI_SESSION_DIR", previousPiSessionDir);
    }
  });

  it("marks an unexpected child exit and keeps close safe", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { adapter } = await createAdapter("unexpected-exit");
    await adapter.connect();
    await waitFor(300);

    await expect(adapter.health()).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED"
    } satisfies Partial<RepoReaderError>);
    expect(log.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ event: "plane_process_exit", phase: "connected" })
    );
    await adapter.close();
    await adapter.close();
  });
});

async function createAdapter(
  scenario: string,
  extraOptions: Record<string, unknown> = {},
  repoId = "repo-one"
): Promise<{
  adapter: CodexControlPlaneAdapter;
  root: string;
  executablePath: string;
  launchLogPath: string;
  environmentLogPath: string;
  callLogPath: string;
}> {
  const tempRoot = await createTempDirectory("gpt-repo-control-plane-");
  tempPaths.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const { executablePath, launchLogPath, environmentLogPath, callLogPath } = await createFakeExecutable(tempRoot, scenario);
  const options = {
    executablePath,
    runner: "codex_app_server",
    repository: { repoId, root },
    callTimeoutMs: 5_000,
    ...extraOptions
  } as CodexControlPlaneAdapterOptions;
  const adapter = new CodexControlPlaneAdapter(options);
  adapters.push(adapter);
  return { adapter, root, executablePath, launchLogPath, environmentLogPath, callLogPath };
}

async function createFakeExecutable(
  directory: string,
  scenario: string
): Promise<{
  executablePath: string;
  launchLogPath: string;
  environmentLogPath: string;
  callLogPath: string;
}> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const environmentLogPath = join(directory, `fake-control-plane-${scenario}.environment.json`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  if (process.platform === "win32") {
    const path = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      `set "FAKE_CONTROL_PLANE_SCENARIO=${scenario}"`,
      `set "FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}"`,
      `set "FAKE_CONTROL_PLANE_ENVIRONMENT_LOG=${environmentLogPath}"`,
      `set "FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}"`,
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(path, `${script}\r\n`, "utf8");
    return { executablePath: path, launchLogPath, environmentLogPath, callLogPath };
  }

  const path = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `FAKE_CONTROL_PLANE_SCENARIO=${shellQuote(scenario)} FAKE_CONTROL_PLANE_LAUNCH_LOG=${shellQuote(launchLogPath)} FAKE_CONTROL_PLANE_ENVIRONMENT_LOG=${shellQuote(environmentLogPath)} FAKE_CONTROL_PLANE_CALL_LOG=${shellQuote(callLogPath)} exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(path, `${script}\n`, "utf8");
  await chmod(path, 0o755);
  return { executablePath: path, launchLogPath, environmentLogPath, callLogPath };
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function setEnvironment(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

async function waitFor(milliseconds: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}
