import { chmod, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map(async (consumer) => {
    const closable = consumer as DelegationConsumer & { close?: () => Promise<void> };
    await closable.close?.();
  }));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer observeSubmitted", () => {
  test("D1 observes the exact bound operation without mapping lifecycle state", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140000Z-observe-success";
    const manifest = await writeAppServerRun(fixture.root, runId);
    await writeFile(join(fixture.root, manifest.result_json_path), "result fixture bytes\n", "utf8");
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const consumer = createConsumer(fixture);
    await consumer.claim({ repoId: "fixture", runId });
    await consumer.submitClaimed({ repoId: "fixture", runId });
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await consumer.observeSubmitted({ repoId: "fixture", runId });

    expect(observed).toMatchObject({
      repoId: "fixture",
      runId,
      root: fixture.registry.get("fixture").root
    });
    expect(observed.operation).toEqual(expectedOperation("operation-1", `gpt-repo:fixture:${runId}`));
    expect(observed.operation.clientRequestId).toBe(`gpt-repo:fixture:${runId}`);
    expect(observed.run.prompt_path).toBe(manifest.prompt_path);
    expect(observed.status.status).toBe("running");
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);

    const observationCalls = (await readCalls(fixture.callLogPath)).slice(beforeCalls.length);
    expect(observationCalls.map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_get_operation_status"
    ]);
    expect(observationCalls[0]!.args).toEqual({});
    expect(observationCalls[1]!.args).toEqual({ operation_id: "operation-1" });
    expect(JSON.stringify({ status: observed.status, events: await readEvents(fixture.root, runId) }))
      .not.toMatch(/operation-|gpt-repo:fixture:|canonical-project|thread-|turn-|workflow-/);
  });

  test("D2 rejects observation by a foreign consumer before launching the control plane", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140001Z-observe-foreign";
    await writeAppServerRun(fixture.root, runId);
    const owner = createConsumer(fixture);
    await owner.claim({ repoId: "fixture", runId });
    const foreign = createConsumer(fixture);

    await expect(foreign.observeSubmitted({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: { reason: "claim_not_owned" }
    });

    expect(await readLaunches(fixture.launchLogPath)).toEqual([]);
    expect(await readCalls(fixture.callLogPath)).toEqual([]);
  });

  test("D3 rejects a claimed run without a successful submit using operation binding", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T140002Z-observe-unsubmitted";
    await writeAppServerRun(fixture.root, runId);
    const consumer = createConsumer(fixture);
    await consumer.claim({ repoId: "fixture", runId });

    await expect(consumer.observeSubmitted({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_NOT_FOUND",
      diagnostics: { category: "operation_binding" }
    });

    expect(await readLaunches(fixture.launchLogPath)).toEqual([]);
    expect(await readCalls(fixture.callLogPath)).toEqual([]);
  });

  test.each([
    "status-client-request-mismatch",
    "status-project-mismatch",
    "status-operation-type-mismatch"
  ] as const)("D4 rejects a schema-valid status with a mismatched %s", async (scenario) => {
    const fixture = await createFixture(scenario);
    const runId = `2026-08-28T14000${3 + (scenario === "status-client-request-mismatch" ? 0 : scenario === "status-project-mismatch" ? 1 : 2)}Z-observe-mismatch`;
    const consumer = await claimAndSubmit(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);

    await expect(consumer.observeSubmitted({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "operation_identity" }
    });

    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "running" });
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_get_operation_status"))
      .toHaveLength(1);
  });

  test("D5 observes only valid pending interactions and strips provider extensions", async () => {
    const fixture = await createFixture("pending-valid");
    const runId = "2026-08-28T140006Z-observe-pending";
    const manifest = await writeAppServerRun(fixture.root, runId);
    await writeFile(join(fixture.root, manifest.result_json_path), "result fixture bytes\n", "utf8");
    const consumer = await claimAndSubmit(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);

    const observed = await consumer.observePendingInteractions({ repoId: "fixture", runId });

    expect(observed).toMatchObject({
      operationId: "operation-1",
      threadId: "thread-1",
      turnId: "turn-1",
      ignoredUnrelatedCount: 0
    });
    expect(observed).not.toHaveProperty("turnIndex");
    expect(observed.interactions).toHaveLength(2);
    expect(observed.interactions[0]).toMatchObject({
      interactionId: "interaction-approval",
      interactionType: "approval",
      identity: {
        operationId: "operation-1",
        threadId: "thread-1",
        turnId: "turn-1",
        interactionId: "interaction-approval"
      }
    });
    expect(observed.interactions[0]).not.toHaveProperty("identity.turnIndex");
    expect(observed.interactions[0]).not.toHaveProperty("additiveInteractionField");
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expect((await readCalls(fixture.callLogPath)).slice(-3).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_list_pending_interactions"
    ]);
  });

  test("D6 filters unrelated pending interactions without mutating the run", async () => {
    const fixture = await createFixture("pending-unrelated");
    const runId = "2026-08-28T140007Z-observe-unrelated";
    const consumer = await claimAndSubmit(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);

    const observed = await consumer.observePendingInteractions({ repoId: "fixture", runId });

    expect(observed.interactions.map(({ interactionId }) => interactionId)).toEqual([
      "interaction-approval",
      "interaction-input"
    ]);
    expect(observed.ignoredUnrelatedCount).toBe(1);
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
  });

  test.each([
    ["pending-stale-operation", "stale"],
    ["pending-stale-thread", "stale"],
    ["pending-stale-turn", "stale"],
    ["pending-malformed", "malformed"],
    ["pending-unsupported-type", "malformed"],
    ["pending-opaque-turn-mismatch", "stale"],
    ["pending-ambiguous", "ambiguous"]
  ] as const)("D7 rejects %s pending observations fail-closed", async (scenario, reason) => {
    const fixture = await createFixture(scenario);
    const suffix = String(8 + [
      "pending-stale-operation",
      "pending-stale-thread",
      "pending-stale-turn",
      "pending-malformed",
      "pending-unsupported-type",
      "pending-opaque-turn-mismatch",
      "pending-ambiguous"
    ].indexOf(scenario)).padStart(2, "0");
    const runId = `2026-08-28T1400${suffix}Z-observe-rejected`;
    const consumer = await claimAndSubmit(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    await expect(consumer.observePendingInteractions({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "pending_interaction", reason }
    });

    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect((await readCalls(fixture.callLogPath)).slice(beforeCalls.length).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_list_pending_interactions"
    ]);
  });

  test("D8 observes opaque turn identity after consumer restart", async () => {
    const fixture = await createFixture("pending-valid");
    const runId = "2026-08-28T140013Z-observe-restart";
    const manifest = await writeAppServerRun(fixture.root, runId);
    await writeFile(join(fixture.root, manifest.result_json_path), "result fixture bytes\n", "utf8");
    const first = createConsumer(fixture);
    await first.claim({ repoId: "fixture", runId });
    await first.submitClaimed({ repoId: "fixture", runId });
    await first.close();
    const restarted = createConsumer(fixture);
    await restarted.reconcileSubmission({ repoId: "fixture", runId });
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);

    const observed = await restarted.observePendingInteractions({ repoId: "fixture", runId });

    expect(observed.turnId).toBe("turn-1");
    expect(observed).not.toHaveProperty("turnIndex");
    expect(observed.interactions.every(({ identity }) => identity.turnId === "turn-1")).toBe(true);
    expect(observed.interactions).toHaveLength(2);
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(scenario = "valid"): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "delegation-consumer-observe-"));
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Observation fixture", root }]
  });
  const executable = await createFakeExecutable(tempRoot, scenario);
  return { root, registry, ...executable };
}

function createConsumer(fixture: Fixture): DelegationConsumer {
  const consumer = new DelegationConsumer({
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.executablePath,
      callTimeoutMs: 5_000
    }
  });
  consumers.push(consumer);
  return consumer;
}

async function claimAndSubmit(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  await writeAppServerRun(fixture.root, runId);
  const consumer = createConsumer(fixture);
  await consumer.claim({ repoId: "fixture", runId });
  await consumer.submitClaimed({ repoId: "fixture", runId });
  return consumer;
}

async function writeAppServerRun(
  root: string,
  runId: string
): Promise<Awaited<ReturnType<typeof writeQueuedV3Run>>> {
  return writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
}

async function createFakeExecutable(
  directory: string,
  scenario: string
): Promise<{ executablePath: string; launchLogPath: string; callLogPath: string }> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  if (process.platform === "win32") {
    const executablePath = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      `set "FAKE_CONTROL_PLANE_SCENARIO=${scenario}"`,
      `set "FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}"`,
      `set "FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}"`,
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, launchLogPath, callLogPath };
  }

  const executablePath = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `FAKE_CONTROL_PLANE_SCENARIO=${shellQuote(scenario)} FAKE_CONTROL_PLANE_LAUNCH_LOG=${shellQuote(launchLogPath)} FAKE_CONTROL_PLANE_CALL_LOG=${shellQuote(callLogPath)} exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, launchLogPath, callLogPath };
}

function expectedOperation(operationId: string, clientRequestId: string) {
  return {
    operationId,
    clientRequestId,
    runner: "codex_app_server",
    operationType: "start_chat",
    status: "queued",
    phase: "queued",
    projectId: "canonical-project",
    chatId: null,
    threadId: null,
    turnId: null,
    workflowId: null,
    queueState: {
      queueStatus: "queued",
      queuedReason: "waiting_for_worker",
      workerId: null
    },
    nextRecommendedAction: "wait_for_worker_slot",
    recommendedPollAfterSeconds: 2,
    pollRecommended: true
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

async function readStatus(root: string, runId: string): Promise<AgentRunnerStatus> {
  const status = await new DelegationRunStore(root).readStatus(runId);
  if (status === undefined) throw new Error(`Missing status for ${runId}.`);
  return AgentRunnerStatusSchema.parse(status);
}

async function readEvents(root: string, runId: string): Promise<AgentRunnerEvent[]> {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function snapshotLifecycleArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = runPaths(runId);
  return {
    lock: await readOptional(join(root, paths.lock_path)),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path)),
    controlPlane: await readOptional(join(root, paths.control_plane_path))
  };
}

async function snapshotTaskArtifacts(root: string, runId: string): Promise<{
  prompt: Buffer;
  manifest: Buffer;
  resultJson: Buffer;
}> {
  const paths = codexRunPaths(runId);
  return {
    prompt: await readFile(join(root, paths.promptPath)),
    manifest: await readFile(join(root, paths.manifestPath)),
    resultJson: await readFile(join(root, paths.resultJsonPath))
  };
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
