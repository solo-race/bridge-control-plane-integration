import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

const ACTIVE_STATUSES = [
  "queued",
  "starting_app_server",
  "starting_thread",
  "starting_review",
  "starting_turn",
  "accepted",
  "started",
  "running",
  "first_message_received"
] as const;

const FAILURE_STATUSES = [
  "failed",
  "aborted",
  "orphaned",
  "unknown_after_app_server_exit"
] as const;

/**
 * Upstream terminal statuses that end the run as a cancellation. `interrupted`
 * moved here from the failure list: an interrupted turn was stopped rather than
 * broken, and with no recorded stop intent its honest local terminal is
 * `canceled`. A recorded intent selects `canceled` or `timed_out` by its
 * recorded reason, which `delegation-consumer-cancel.test.ts` covers.
 */
const CANCELED_STATUSES = ["cancelled", "canceled", "interrupted"] as const;

afterEach(async () => {
  await Promise.all(consumers.splice(0).map(async (consumer) => {
    const closable = consumer as DelegationConsumer & { close?: () => Promise<void> };
    await closable.close?.();
  }));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer lifecycle mapping", () => {
  test.each(ACTIVE_STATUSES)("keeps the local run unchanged for active upstream status %s", async (operationStatus) => {
    const fixture = await createFixture(`operation-status-${operationStatus}`);
    const runId = runIdFor("active", operationStatus);
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    expect(observed.operation.status).toBe(operationStatus);
    expect(observed.status.status).toBe("running");
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectObservationCalls(await readCalls(fixture.callLogPath), beforeCalls.length);
  });

  test("projects upstream waiting_for_user_input before publishing awaiting_input", async () => {
    const fixture = await createFixture("operation-status-waiting_for_user_input");
    const runId = runIdFor("waiting", "waiting_for_user_input");
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    const after = await readStatus(fixture.root, runId);
    const question = await new DelegationInteractionStore(fixture.root).readQuestion("fixture", runId, 1);
    expect(observed.operation.status).toBe("waiting_for_user_input");
    expect(after.status).toBe("awaiting_input");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.completed_at).toBeNull();
    expectPreservedStatusFields(after, before);
    expect(question?.question.questions).toHaveLength(1);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "input_requested"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expect((await readCalls(fixture.callLogPath)).slice(beforeCalls.length).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_get_operation_status",
      "codex_list_pending_interactions"
    ]);
  });

  test.each(["observeAndMapSubmitted", "reconcileSubmission"] as const)(
    "%s observes approval waits, but explicit question projection still fails closed", async (method) => {
    const fixture = await createFixture("operation-status-waiting_for_approval");
    const runId = runIdFor("waiting", "waiting_for_approval");
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);

    await expect(prepared.consumer[method]({ repoId: "fixture", runId })).resolves.toMatchObject({
      operation: { status: "waiting_for_approval" }, status: { status: "running" }
    });
    await expect(prepared.consumer.projectPendingInteractions({ repoId: "fixture", runId })).rejects.toMatchObject({
      diagnostics: { category: "question_projection", reason: "unsupported_type" }
    });

    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toMatchObject({
      last_external_status: "waiting_for_approval"
    });
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(beforeLifecycle);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test.each(FAILURE_STATUSES)("maps upstream %s to failed with a terminal timestamp", async (operationStatus) => {
    const fixture = await createFixture(`operation-status-${operationStatus}`);
    const runId = runIdFor("failure", operationStatus);
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    const after = await readStatus(fixture.root, runId);
    expect(observed.operation.status).toBe(operationStatus);
    expect(after.status).toBe("failed");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.completed_at).not.toBeNull();
    expectPreservedStatusFields(after, before);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "failed"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectObservationCalls(await readCalls(fixture.callLogPath), beforeCalls.length);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test.each(CANCELED_STATUSES)("maps upstream %s to canceled with one canceled event", async (operationStatus) => {
    const fixture = await createFixture(`operation-status-${operationStatus}`);
    const runId = runIdFor("canceled", operationStatus);
    const prepared = await prepareSubmitted(fixture, runId);
    const before = await readStatus(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    const after = await readStatus(fixture.root, runId);
    expect(observed.operation.status).toBe(operationStatus);
    expect(after.status).toBe("canceled");
    expect(after.revision).toBe(before.revision + 1);
    expect(after.completed_at).not.toBeNull();
    expectPreservedStatusFields(after, before);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "canceled"
    ]);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectObservationCalls(await readCalls(fixture.callLogPath), beforeCalls.length);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test("keeps a completed upstream operation locally running and records one adapter event", async () => {
    const fixture = await createFixture("operation-status-completed");
    const runId = "2026-08-28T150020Z-lifecycle-completed";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeLifecycle = await snapshotLifecycleArtifacts(fixture.root, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);
    const beforeCalls = await readCalls(fixture.callLogPath);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    const afterStatus = await readStatus(fixture.root, runId);
    const afterEvents = await readEvents(fixture.root, runId);
    expect(observed.operation.status).toBe("completed");
    expect(afterStatus.status).toBe("running");
    expect(afterStatus.revision).toBe(beforeStatus.revision);
    expect(afterStatus.result_found).toBe(beforeStatus.result_found);
    expect(afterStatus.completed_at).toBe(beforeStatus.completed_at);
    expectPreservedStatusFields(afterStatus, beforeStatus);
    expect((await snapshotLifecycleArtifacts(fixture.root, runId)).lock).toBe(beforeLifecycle.lock);
    expect((await snapshotLifecycleArtifacts(fixture.root, runId)).status).toBe(beforeLifecycle.status);
    expect(afterEvents.map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event"
    ]);
    expect(afterEvents.filter(({ event_type }) => event_type === "adapter_event")).toHaveLength(1);
    expect(await snapshotTaskArtifacts(fixture.root, runId)).toEqual(beforeTask);
    expectObservationCalls(await readCalls(fixture.callLogPath), beforeCalls.length);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
  });

  test("does not duplicate the completed observation event on repetition", async () => {
    const fixture = await createFixture("operation-status-completed");
    const runId = "2026-08-28T150021Z-lifecycle-completed-repeat";
    const prepared = await prepareSubmitted(fixture, runId);
    const beforeTask = await snapshotTaskArtifacts(fixture.root, runId);

    await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });
    const afterFirst = await snapshotLifecycleArtifacts(fixture.root, runId);
    const callsAfterFirst = await readCalls(fixture.callLogPath);
    const eventsAfterFirst = await readEvents(fixture.root, runId);

    const observed = await prepared.consumer.observeAndMapSubmitted({ repoId: "fixture", runId });

    expect(observed.operation.status).toBe("completed");
    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(afterFirst);
    expect(await readEvents(fixture.root, runId)).toEqual(eventsAfterFirst);
    expect((await readCalls(fixture.callLogPath)).length).toBe(callsAfterFirst.length + 2);
    expectNoInteractionCalls(await readCalls(fixture.callLogPath));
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

type PreparedRun = {
  fixture: Fixture;
  consumer: DelegationConsumer;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(scenario = "valid"): Promise<Fixture> {
  const tempRoot = await mkdtemp(join(tmpdir(), "delegation-consumer-lifecycle-"));
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Lifecycle fixture", root }]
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

async function prepareSubmitted(fixture: Fixture, runId: string): Promise<PreparedRun> {
  const manifest = await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
  await writeFile(join(fixture.root, manifest.result_json_path), "RESULT fixture bytes, intentionally not parsed\n", "utf8");
  const consumer = createConsumer(fixture);
  await consumer.claim({ repoId: "fixture", runId });
  await consumer.submitClaimed({ repoId: "fixture", runId });
  return { fixture, consumer };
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

function runIdFor(group: string, status: string): string {
  return `2026-08-28T150030Z-lifecycle-${group}-${status.replaceAll("_", "-")}`;
}

function expectObservationCalls(calls: CallLogEntry[], beforeCount: number): void {
  expect(calls.slice(beforeCount).map(({ name }) => name)).toEqual([
    "codex_health_summary",
    "codex_get_operation_status"
  ]);
}

function expectNoInteractionCalls(calls: CallLogEntry[]): void {
  expect(calls.some(({ name }) => name === "codex_list_pending_interactions")).toBe(false);
  expect(calls.some(({ name }) => name === "codex_answer_pending_interaction")).toBe(false);
  expect(calls.some(({ name }) => name === "codex_interrupt_turn")).toBe(false);
}

function expectPreservedStatusFields(after: AgentRunnerStatus, before: AgentRunnerStatus): void {
  expect(after).toMatchObject({
    schema_version: before.schema_version,
    manifest_version: before.manifest_version,
    review_requirement: before.review_requirement,
    repo_id: before.repo_id,
    run_id: before.run_id,
    runner: before.runner,
    started_at: before.started_at,
    prompt_path: before.prompt_path,
    result_json_path: before.result_json_path,
    result_found: before.result_found,
    head_before: before.head_before,
    head_after: before.head_after,
    worktree_fingerprint_before: before.worktree_fingerprint_before,
    worktree_fingerprint_after: before.worktree_fingerprint_after,
    changed_paths: before.changed_paths,
    validation: before.validation,
    commit: before.commit,
    warnings: before.warnings
  });
}

async function readCalls(path: string): Promise<CallLogEntry[]> {
  const raw = await readOptional(path);
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line) as CallLogEntry);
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
  const lock = await readOptional(join(root, paths.lock_path));
  return {
    // The lease may be refreshed to persist upstream evidence; ownership and local lifecycle do not change.
    lock: lock === undefined ? undefined
      : JSON.stringify({ ...AgentRunnerLockSchema.parse(JSON.parse(lock)), updated_at: undefined }),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path))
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
  return error instanceof Error
    && "code" in error
    && error.code === "ENOENT";
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\"'\"'") + "'";
}
