import { afterAll, describe, expect, test } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationRunStore } from "../src/delegation/run-store.js";
import { runPaths } from "../src/delegation/run-store.js";
import { createFakeControlPlane, type FakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";
import { ObservingConsumer as DelegationConsumer } from "./fixtures/observing-consumer.js";
import { RootRegistry } from "../src/services/root-registry.js";

const REPO_ID = "fixture";
const tempRoots: string[] = [];
const consumers: DelegationConsumer[] = [];

afterAll(async () => {
  for (const consumer of consumers) {
    await consumer.close().catch(() => undefined);
  }
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  controlPlane: FakeControlPlane;
};

async function createFixture(): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-budget-window-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: REPO_ID, display_name: "Budget window fixture", root, writes: runnerWrites }]
  });
  const controlPlane = await createFakeControlPlane({
    scenario: "operation-status-running",
    recommendedPollAfterSeconds: 0,
    directory: tempRoot
  });
  return { root, registry, controlPlane };
}

/**
 * Roll one submitted run's local artifacts back to the acknowledgement-to-binding
 * crash window: the upstream operation exists, but no local artifact binds the
 * run to it and the run is claimed again with its in-flight attempt checkpoint.
 * A submit checkpoint left `settled` is the separate inconsistent state the
 * reconciliation already refuses, so the crash window keeps it in flight.
 */
async function rewindToAckToBindingWindow(fixture: Fixture, runId: string): Promise<void> {
  const stateStore = new ControlPlaneStateStore(fixture.root);
  const state = await stateStore.read(REPO_ID, runId);
  if (state === undefined) throw new Error(`Missing control-plane state for ${runId}.`);
  await writeFile(
    join(fixture.root, runPaths(runId).control_plane_path),
    `${JSON.stringify({ ...state, operation_id: null, last_external_status: null })}\n`,
    "utf8"
  );
  const attempts = new DelegationAttemptStore(fixture.root);
  const attempt = await attempts.read(REPO_ID, runId);
  if (attempt === undefined) throw new Error(`Missing attempt checkpoint for ${runId}.`);
  await attempts.write({ ...attempt, state: "in_flight" });
  const store = new DelegationRunStore(fixture.root);
  const status = await store.readStatus(runId);
  if (status === undefined) throw new Error(`Missing runner status for ${runId}.`);
  await store.writeStatus({ ...status, status: "claimed", revision: 1, completed_at: null });
}

describe("delegation consumer budget window", () => {
  test("converges the submission window of a spent run onto its existing operation", async () => {
    const fixture = await createFixture();
    const runId = "2026-09-16T100000Z-budget-window";
    const manifest = await writeQueuedV3Run(fixture.root, runId, {
      runner: "codex_app_server",
      max_runtime_ms: 10_000
    });
    await writeFile(join(fixture.root, manifest.result_json_path), "RESULT fixture bytes\n", "utf8");

    const consumer = new DelegationConsumer({
      registry: fixture.registry,
      controlPlane: { executablePath: fixture.controlPlane.executablePath, callTimeoutMs: 5_000 }
    });
    consumers.push(consumer);
    await consumer.claim({ repoId: REPO_ID, runId });
    const submitted = await consumer.submitClaimed({ repoId: REPO_ID, runId });
    if ("submissionStopReason" in submitted) {
      throw new Error(`Expected a bound submission, but the run was closed pre-submit (${submitted.submissionStopReason}).`);
    }

    await rewindToAckToBindingWindow(fixture, runId);
    const claimed = await new DelegationRunStore(fixture.root).readStatus(runId);
    expect(claimed?.status).toBe("claimed");

    // The lease holder that submitted this run ends here: the window belongs to
    // whichever instance starts next, exactly as after a crash.
    await consumer.close();

    // The run's budget is spent, but its checkpoint proves a submit call may
    // have reached upstream: the window has to converge onto the operation it
    // already created, because nothing ends this run locally before that
    // operation is observed or interrupted.
    const spentClock = new DelegationConsumer({
      registry: fixture.registry,
      controlPlane: { executablePath: fixture.controlPlane.executablePath, callTimeoutMs: 5_000 },
      now: () => new Date(Date.now() + 3_600_000)
    });
    consumers.push(spentClock);

    const reconciled = await spentClock.reconcileSubmission({ repoId: REPO_ID, runId });
    if ("submissionStopReason" in reconciled) {
      throw new Error("Expected the submission window to converge, not to stop unbound.");
    }
    expect(reconciled.status.status).toBe("running");
    expect((await new ControlPlaneStateStore(fixture.root).read(REPO_ID, runId))?.operation_id).toBe("operation-1");

    // One logical operation: the convergence resubmits with the same client
    // request id and upstream answers with the operation it already created.
    const calls = await fixture.controlPlane.readCalls();
    const submits = calls.filter(({ name }) => name === "codex_submit_task");
    expect(submits.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:${REPO_ID}:${runId}`,
      `gpt-repo:${REPO_ID}:${runId}`
    ]);
    const durable = JSON.parse(await readFile(fixture.controlPlane.idempotencyStatePath, "utf8")) as {
      operation_sequence: number;
      operations: Array<{ operationId: string }>;
    };
    expect(durable.operation_sequence).toBe(1);
    expect(durable.operations.map(({ operationId }) => operationId)).toEqual(["operation-1"]);

    // The bound run is still observed: the spent budget never writes a terminal
    // claim of its own.
    const observed = await spentClock.observeAndMapSubmitted({ repoId: REPO_ID, runId });
    expect(observed.status.status).toBe("running");
    expect((await new DelegationRunStore(fixture.root).readStatus(runId))?.completed_at).toBeNull();
  });
});
