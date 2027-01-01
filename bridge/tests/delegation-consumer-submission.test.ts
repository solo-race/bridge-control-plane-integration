import { chmod, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerEvent,
  type AgentRunnerLock,
  type AgentRunnerStatus
} from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import * as artifacts from "../src/delegation/safe-artifact.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationFailureStore } from "../src/delegation/failure-store.js";
import { CancelIntentStore } from "../src/delegation/cancel-intent-store.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { requestLocalCancellation } from "../src/runner/cancel-codex-run.js";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { ConsumerSession } from "../src/runner/delegation-session.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { runnerWrites, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const fixturePath = fileURLToPath(new URL("./fixtures/fake-control-plane-server.mjs", import.meta.url));
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer submitClaimed", () => {
  test.each([
    ["legacy-policy", { sandbox: "danger-full-access" }, "sandbox"],
    ["legacy-policy", { approval_policy: "never" }, "approval_policy"],
    ["downgrade-policy", { sandbox: "workspace-write" }, "sandbox"]
  ] as const)("does not dispatch to a Plane that cannot confirm the requested policy (%s, %j)", async (scenario, request, field) => {
    const fixture = await createFixture(scenario);
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-old-policy" };
    await writeQueuedV3Run(fixture.root, input.runId, request);
    const consumer = createConsumer(fixture);
    await consumer.claim(input);
    expect(await consumer.submitClaimed(input)).toMatchObject({ submissionStopReason: "terminal", status: { status: "failed" } });
    expect((await readCalls(fixture.callLogPath)).map(call => call.name)).toEqual(["codex_health_summary", "codex_preflight_project_run"]);
    expect((await readEvents(fixture.root, input.runId)).at(-1)?.summary).toBe("RUNNER_PERMISSION_UNCONFIRMED: " + field);
    expect(await new DelegationAttemptStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
    expect(await new ControlPlaneStateStore(fixture.root).read(input.repoId, input.runId))
      .toMatchObject({ project_id: null, operation_id: null });
  });

  test.each(["never", "on-request"] as const)("checks explicit permissions instead of disallowed defaults (%s)", async approval_policy => {
    const fixture = await createFixture("preflight-allowlist");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-preflight-policy" };
    const request = { sandbox: "workspace-write", approval_policy } as const;
    await writeQueuedV3Run(fixture.root, input.runId, request);
    const consumer = createConsumer(fixture);
    await consumer.claim(input);
    const result = await consumer.submitClaimed(input);
    const calls = await readCalls(fixture.callLogPath);
    expect(calls[1]).toMatchObject({ name: "codex_preflight_project_run", args: { ...request, live_probe: false } });
    if (approval_policy === "never") {
      expect(result.status.status).toBe("running");
      expect(calls.at(-1)).toMatchObject({ name: "codex_submit_task", args: request });
    } else {
      expect(result).toMatchObject({ submissionStopReason: "terminal", status: { status: "failed" } });
      expect(calls).toHaveLength(2);
      expect((await readEvents(fixture.root, input.runId)).at(-1)?.summary).toBe("CODEX_PERMISSION_DENIED: approval_policy");
      expect((await new DelegationFailureStore(fixture.root).read(input.repoId, input.runId))?.last_failure).toMatchObject({
        tool: "codex_preflight_project_run", category: "permission_denied", upstream_code: "CODEX_PERMISSION_DENIED", retry_count: 0
      });
      expect(await new DelegationAttemptStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
      expect(await new ControlPlaneStateStore(fixture.root).read(input.repoId, input.runId))
        .toMatchObject({ project_id: null, operation_id: null });
    }
  });

  test.each([false, true])("does not retry a denied permission or settle a prior uncertain submit (replay=%s)", async replay => {
    const fixture = await createFixture("submit-denied");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-denied" };
    const request = { sandbox: "danger-full-access", approval_policy: "never" } as const;
    await writeQueuedV3Run(fixture.root, input.runId, request);
    let clock = Date.now();
    const consumer = createConsumer(fixture, () => new Date(clock));
    await consumer.claim(input);
    clock += 12_345;
    if (replay) {
      await new ControlPlaneStateStore(fixture.root).create({
        repo_id: input.repoId, run_id: input.runId, provider: "codex_app_server", project_id: "canonical-project"
      });
      await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST", retryable: false,
        diagnostics: { category: "permission_denied", upstream_code: "CODEX_PERMISSION_DENIED", field: "sandbox" }
      });
      expect(await readStatus(fixture.root, input.runId)).toMatchObject({ status: "claimed", completed_at: null });
    } else {
      await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
        submissionStopReason: "terminal", status: { status: "failed" }
      });
      expect((await readEvents(fixture.root, input.runId)).at(-1)?.summary).toBe("CODEX_PERMISSION_DENIED: sandbox");
    }
    const summary = (await new AgentRunsService(fixture.root, new PathSandbox(fixture.root))
      .read({ repo_id: input.repoId, run_id: input.runId })).run;
    expect(summary).toMatchObject({
      runner: request,
      last_failure: { tool: "codex_submit_task", category: "permission_denied", upstream_code: "CODEX_PERMISSION_DENIED", retry_count: 0 }
    });
    expect(summary).not.toHaveProperty("operation_id");
    if (!replay) expect(summary?.runtime?.active_runtime_ms).toBe(12_345);
    expect(summary?.control_plane?.runtimePolicy).toBeUndefined();
    expect(JSON.stringify(summary)).not.toContain("/private/config");
    const submits = (await readCalls(fixture.callLogPath)).filter(call => call.name === "codex_submit_task");
    expect(submits).toHaveLength(1);
    expect(submits[0]!.args).toMatchObject({ ...request, worker_admission: replay ? "existing_only" : "require_compatible" });
    expect(await readOptional(fixture.idempotencyStatePath)).toBeUndefined();
  });

  test.each(["no_live_worker", "stale_heartbeat", "config_fingerprint_mismatch", "worker_unavailable"])(
    "rejects %s before creating a submit target, without spending a research attempt", async (reason) => {
      const fixture = await createFixture("worker-deny-" + reason);
      const runId = "2026-08-28T130100Z-no-compatible-worker";
      await writeQueuedV3Run(fixture.root, runId, { max_runtime_ms: 1_000 });
      const consumer = createConsumer(fixture);
      const input = { repoId: "fixture", runId };
      await consumer.claim(input);
      await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
        submissionStopReason: "terminal", status: { status: "failed" }
      });
      const calls = await readCalls(fixture.callLogPath);
      expect(calls.slice(2)).toEqual([{ name: "codex_get_worker_status", args: { runner: "codex_app_server" } }]);
      expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId))
        .toMatchObject({ project_id: null, operation_id: null });
      expect(await new DelegationAttemptStore(fixture.root).read("fixture", runId)).toBeUndefined();
      expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure).toMatchObject({
        tool: "codex_get_worker_status", category: "worker_admission", worker_reason: reason, retry_count: 0
      });
      expect((await readEvents(fixture.root, runId)).at(-1)?.summary).toBe("CODEX_WORKER_UNAVAILABLE: " + reason);
    }
  );

  test.each([
    ["cancel_requested", "interrupted"],
    ["runtime_budget_exhausted", "timed_out"]
  ] as const)("a %s recorded during terminal rejection wins the status and event", async (reason, expected) => {
    const fixture = await createFixture("submit-project-not-found");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-reject-stop" };
    const consumer = await claimRun(fixture, input.runId);
    // Finish the real intent write during the terminal writer's lease/status
    // validation, after Plane rejected the request and before status publication.
    const read = ConsumerSession.prototype.readSelectedStatus;
    const spy = vi.spyOn(ConsumerSession.prototype, "readSelectedStatus")
      .mockImplementation(async function (this: ConsumerSession, selected, allowTerminal) {
        const current = await read.call(this, selected, allowTerminal);
        if (!allowTerminal) {
          await new CancelIntentStore(fixture.root).requestCancel({ ...input, reason });
        }
        return current;
      });
    try {
      const result = await consumer.submitClaimed(input);
      expect(await new CancelIntentStore(fixture.root).read(input.repoId, input.runId)).toMatchObject({ reason });
      expect(result).toMatchObject({ submissionStopReason: "stopped", status: { status: expected } });
      expect(result).not.toHaveProperty("admissionFailure");
      expect(await readStatus(fixture.root, input.runId)).toMatchObject({ status: expected, revision: 2 });
      const events = await readEvents(fixture.root, input.runId);
      expect(events.map(event => event.event_type)).toEqual(["claimed", expected]);
      expect(events.at(-1)?.summary).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test("a cancellation that read claimed before terminal rejection cannot publish a late intent", async () => {
    const fixture = await createFixture("submit-project-not-found");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-reject-first" };
    const consumer = await claimRun(fixture, input.runId);
    // Start the CLI after the decision, but hold the actual status write
    // until the CLI has tried to publish. No sleeps or race-by-retry.
    let contended!: () => void;
    const waiting = new Promise<void>(resolve => { contended = resolve; });
    const create = artifacts.createExclusiveRunJson;
    const marker = vi.spyOn(artifacts, "createExclusiveRunJson").mockImplementation(async (...args) => {
      const created = await create(...args);
      if (!created && args[1].endsWith(".tmp-lock")) contended();
      return created;
    });
    let cancellation: ReturnType<typeof requestLocalCancellation> | undefined;
    const write = DelegationRunStore.prototype.writeStatus;
    const writer = vi.spyOn(DelegationRunStore.prototype, "writeStatus")
      .mockImplementationOnce(async function (this: DelegationRunStore, next) {
        cancellation = requestLocalCancellation(fixture.root, { repo_id: input.repoId, run_id: input.runId });
        await Promise.race([waiting, cancellation]);
        return write.call(this, next);
      });
    try {
      await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
        submissionStopReason: "terminal", status: { status: "failed" }
      });
      await expect(cancellation).resolves.toMatchObject({ status: "failed", cancel_state: "already_terminal" });
      expect(await new CancelIntentStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
      expect((await readEvents(fixture.root, input.runId)).map(event => event.event_type)).toEqual(["claimed", "failed"]);
    } finally {
      writer.mockRestore();
      marker.mockRestore();
    }
  });

  test("allows a worker starting up during admission and submits exactly once", async () => {
    const fixture = await createFixture("worker-starting");
    const runId = "2026-08-28T130100Z-worker-arrives";
    const consumer = await claimRun(fixture, runId);
    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).resolves.toMatchObject({
      operation: { status: "queued", queueState: { queuedReason: "waiting_for_worker" } }
    });
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary", "codex_preflight_project_run", "codex_get_worker_status", "codex_get_worker_status", "codex_submit_task"
    ]);
    expect(await new DelegationFailureStore(fixture.root).read("fixture", runId)).toBeUndefined();
  });

  test("honors a cancellation during a timed-out worker probe before recording a failure", async () => {
    const fixture = await createFixture("worker-timeout");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-cancel-admission" };
    const consumer = await claimRun(fixture, input.runId);
    const submission = consumer.submitClaimed(input);
    await vi.waitFor(async () => {
      expect((await readCalls(fixture.callLogPath)).at(-1)?.name).toBe("codex_get_worker_status");
    }, { timeout: 10_000 });
    await new CancelIntentStore(fixture.root).requestCancel({ ...input, reason: "cancel_requested" });
    await expect(submission).resolves.toMatchObject({
      submissionStopReason: "stopped", status: { status: "interrupted" }
    });
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary", "codex_preflight_project_run", "codex_get_worker_status"
    ]);
    expect(await new DelegationAttemptStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
    expect(await new DelegationFailureStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
  });

  test("honors cancellation during admission backoff before probing a recovered worker", async () => {
    const fixture = await createFixture("worker-db-unlocked");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-stop-between-probes" };
    const consumer = await claimRun(fixture, input.runId);
    const submission = consumer.submitClaimed(input);
    const failures = new DelegationFailureStore(fixture.root);
    await vi.waitFor(async () => {
      expect((await failures.read(input.repoId, input.runId))?.last_failure).toMatchObject({
        category: "sqlite_busy", retry_count: 0
      });
    }, { timeout: 10_000, interval: 10 });
    await new CancelIntentStore(fixture.root).requestCancel({ ...input, reason: "cancel_requested" });
    await expect(submission).resolves.toMatchObject({
      submissionStopReason: "stopped", status: { status: "interrupted" }
    });
    expect((await readCalls(fixture.callLogPath)).slice(2).map(call => call.name)).toEqual(["codex_get_worker_status"]);
    expect(await new DelegationAttemptStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
  });

  test.each([["worker-timeout-once", "timeout"], ["worker-db-unlocked", "sqlite_busy"]])(
    "retries the read-only worker probe after %s and submits just once", async (scenario, category) => {
      const fixture = await createFixture(scenario);
      const runId = "2026-08-28T130100Z-admission-retry";
      const consumer = await claimRun(fixture, runId);
      await expect(consumer.submitClaimed({ repoId: "fixture", runId })).resolves.toMatchObject({
        operation: { operationId: "operation-1" }
      });
      expect((await readCalls(fixture.callLogPath)).slice(2).map(({ name }) => name)).toEqual([
        "codex_get_worker_status", "codex_get_worker_status", "codex_submit_task"
      ]);
      expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure).toMatchObject({
        tool: "codex_get_worker_status", category, retry_count: 0,
        ...(category === "sqlite_busy" ? { lock_wait_ms: 315, db_retry_count: 2 } : {})
      });
    }
  );

  test.each([["worker-timeout", "timeout"], ["worker-db-locked", "sqlite_busy"], ["worker-legacy", "schema"]])(
    "bounds admission retries for %s without a submission checkpoint", async (scenario, category) => {
      const fixture = await createFixture(scenario);
      const input = { repoId: "fixture", runId: "2026-08-28T130100Z-admission-limit" };
      await writeQueuedV3Run(fixture.root, input.runId, { max_runtime_ms: 4_000 });
      const consumer = createConsumer(fixture);
      await consumer.claim(input);
      const probe = vi.spyOn(CodexControlPlaneAdapter.prototype, "workerAdmission");
      try {
        await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
          submissionStopReason: "terminal", admissionFailure: "RUNNER_WORKER_CHECK_FAILED", status: { status: "failed" }
        });
        const calls = probe.mock.calls;
        if (category === "schema") expect(calls).toHaveLength(1);
        else expect(calls.length).toBeGreaterThan(1);
        if (category === "timeout") {
          // Polling and recording the first failure leave less than a full
          // second for the next call under the same two-second deadline.
          expect(calls).toHaveLength(2);
          expect(calls[0]![0]).toBe(1_000);
          expect(calls[1]![0]).toBeLessThan(1_000);
        }
        expect((await new DelegationFailureStore(fixture.root).read(input.repoId, input.runId))?.last_failure).toMatchObject({
          tool: "codex_get_worker_status", category, retry_count: calls.length - 1
        });
        expect((await readCalls(fixture.callLogPath)).slice(2).map(({ name }) => name))
          .toEqual(calls.map(() => "codex_get_worker_status"));
      } finally {
        probe.mockRestore();
      }
      expect(await new ControlPlaneStateStore(fixture.root).read(input.repoId, input.runId))
        .toMatchObject({ project_id: null, operation_id: null });
      expect(await new DelegationAttemptStore(fixture.root).read(input.repoId, input.runId)).toBeUndefined();
    }
  );

  test("reports a worker lost at the transactional recheck, not the raw error message", async () => {
    const fixture = await createFixture("worker-lost-at-submit");
    const runId = "2026-08-28T130100Z-worker-lost";
    const consumer = await claimRun(fixture, runId);
    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).resolves.toMatchObject({
      submissionStopReason: "terminal", status: { status: "failed" }
    });
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure).toMatchObject({
      tool: "codex_submit_task", category: "worker_admission", worker_reason: "stale_heartbeat", upstream_code: "CODEX_WORKER_UNAVAILABLE"
    });
    expect((await readEvents(fixture.root, runId)).at(-1)?.summary).toBe("CODEX_WORKER_UNAVAILABLE: stale_heartbeat");
    expect(await readOptional(fixture.idempotencyStatePath)).toBeUndefined();
  });

  test.each([["worker-legacy", "schema"], ["worker-contradiction", "schema"], ["worker-timeout", "timeout"]])(
    "fails a new submission closed on %s without reporting worker incompatibility", async (scenario, category) => {
      const fixture = await createFixture(scenario);
      const runId = "2026-08-28T130100Z-worker-protocol";
      await writeQueuedV3Run(fixture.root, runId, { max_runtime_ms: 1_000 });
      const consumer = createConsumer(fixture);
      await consumer.claim({ repoId: "fixture", runId });
      const probe = vi.spyOn(CodexControlPlaneAdapter.prototype, "workerAdmission");
      try {
        await expect(consumer.submitClaimed({ repoId: "fixture", runId })).resolves.toMatchObject({
          submissionStopReason: "terminal", status: { status: "failed" }
        });
        expect(probe.mock.calls[0]![0]).toBeLessThanOrEqual(500);
      } finally {
        probe.mockRestore();
      }
      const failure = (await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure;
      expect(failure).toMatchObject({ tool: "codex_get_worker_status", category, retry_count: 0 });
      expect(failure).not.toHaveProperty("worker_reason");
      expect((await readCalls(fixture.callLogPath)).some(({ name }) => name === "codex_submit_task")).toBe(false);
    }
  );

  test("does not replay an uncertain checkpoint on a legacy server that ignores existing_only", async () => {
    const fixture = await createFixture("worker-legacy");
    const runId = "2026-08-28T130100Z-worker-old-server";
    const consumer = await claimRun(fixture, runId);
    const state = await new ControlPlaneStateStore(fixture.root).create({
      repo_id: "fixture", run_id: runId, provider: "codex_app_server", project_id: "canonical-project"
    });
    await expect(consumer.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID", diagnostics: { tool: "codex_get_worker_status", category: "schema" }
    });
    expect((await readCalls(fixture.callLogPath)).some(({ name }) => name === "codex_submit_task")).toBe(false);
    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toEqual(state);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", completed_at: null });
  });

  test("a busy probe cannot settle a cancellation against an uncertain submit checkpoint", async () => {
    const fixture = await createFixture("worker-db-unlocked");
    const input = { repoId: "fixture", runId: "2026-08-28T130100Z-admission-uncertain" };
    const consumer = await claimRun(fixture, input.runId);
    await new ControlPlaneStateStore(fixture.root).create({
      repo_id: input.repoId, run_id: input.runId, provider: "codex_app_server", project_id: "canonical-project"
    });
    await new CancelIntentStore(fixture.root).requestCancel({ ...input, reason: "cancel_requested" });
    await expect(consumer.reconcileSubmission(input)).rejects.toMatchObject({
      retryable: true, diagnostics: { tool: "codex_get_worker_status", category: "sqlite_busy" }
    });
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary", "codex_get_worker_status"
    ]);
    expect(await readStatus(fixture.root, input.runId)).toMatchObject({ status: "claimed", completed_at: null });
    expect(await new ControlPlaneStateStore(fixture.root).read(input.repoId, input.runId))
      .toMatchObject({ project_id: "canonical-project", operation_id: null });
  });

  test.each(["submit-db-unlocked", "submit-db-locked"])("limits a proven rolled-back submit to one identical retry (%s)", async scenario => {
    const fixture = await createFixture(scenario);
    const runId = "2026-08-28T130001Z-busy-submit";
    const consumer = await claimRun(fixture, runId);
    const result = await consumer.submitClaimed({ repoId: "fixture", runId });
    const calls = (await readCalls(fixture.callLogPath)).filter(call => call.name === "codex_submit_task");
    expect(calls).toHaveLength(2);
    expect(calls[1]!.args).toEqual(calls[0]!.args);
    expect(calls[1]!.args.worker_admission).toBe("require_compatible");
    const locked = scenario === "submit-db-locked";
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure).toEqual({
      tool: "codex_submit_task", category: "sqlite_busy", upstream_code: "CODEX_STATE_BUSY",
      lock_wait_ms: 315, db_retry_count: 2, occurred_at: expect.any(String), retry_count: locked ? 1 : 0
    });
    if (locked) {
      expect(result).toMatchObject({ submissionStopReason: "terminal", status: { status: "failed" } });
      expect((await readEvents(fixture.root, runId)).at(-1)?.summary).toBe("CODEX_STATE_BUSY: not_committed");
      expect(await readOptional(fixture.idempotencyStatePath)).toBeUndefined();
    } else {
      expect(result).toMatchObject({ operation: { operationId: "operation-1" } });
    }
  });

  test.each(["submit-db-unknown", "submit-db-locked"])("never retries without rollback evidence for every attempt (%s)", async scenario => {
    const fixture = await createFixture(scenario);
    const runId = "2026-08-28T130001Z-busy-uncertain";
    const consumer = await claimRun(fixture, runId);
    const recovering = scenario === "submit-db-locked";
    if (recovering) await new ControlPlaneStateStore(fixture.root).create({
      repo_id: "fixture", run_id: runId, provider: "codex_app_server", project_id: "canonical-project"
    });
    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED", diagnostics: { category: "sqlite_busy" }
    });
    const calls = (await readCalls(fixture.callLogPath)).filter(call => call.name === "codex_submit_task");
    expect(calls.map(call => call.args.worker_admission)).toEqual([recovering ? "existing_only" : "require_compatible"]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", completed_at: null });
  });

  test("recovers a lost acknowledgement on the busy retry despite newly denied defaults", async () => {
    const fixture = await createFixture("submit-db-unlocked-lost-ack");
    const runId = "2026-08-28T130001Z-busy-lost-ack";
    const consumer = await claimRun(fixture, runId);
    const input = { repoId: "fixture", runId };
    await expect(consumer.submitClaimed(input)).rejects.toMatchObject({ code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED" });
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", completed_at: null });
    await expect(consumer.reconcileSubmission(input)).resolves.toMatchObject({ operation: { operationId: "operation-1" } });
    const history = await readCalls(fixture.callLogPath);
    expect(history.filter(call => call.name === "codex_preflight_project_run")).toHaveLength(1);
    const calls = history.filter(call => call.name === "codex_submit_task");
    expect(calls.map(call => call.args.worker_admission)).toEqual(["require_compatible", "require_compatible", "existing_only"]);
    expect(calls[1]!.args).toEqual(calls[0]!.args);
    expect(calls[2]!.args).toEqual({ ...calls[0]!.args, worker_admission: "existing_only" });
    expect(JSON.parse(await readFile(fixture.idempotencyStatePath, "utf8")).operations).toHaveLength(1);
  });

  test("a cancellation during a proven failed write prevents the busy retry", async () => {
    const fixture = await createFixture("submit-db-unlocked");
    const runId = "2026-08-28T130001Z-busy-stop";
    const consumer = await claimRun(fixture, runId);
    const input = { repoId: "fixture", runId };
    const submit = CodexControlPlaneAdapter.prototype.submit;
    const spy = vi.spyOn(CodexControlPlaneAdapter.prototype, "submit")
      .mockImplementationOnce(async function (this: CodexControlPlaneAdapter, ...args) {
        try {
          return await submit.apply(this, args);
        } finally {
          await new CancelIntentStore(fixture.root).requestCancel({ ...input, reason: "cancel_requested" });
        }
      });
    try {
      await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
        submissionStopReason: "stopped", status: { status: "interrupted" }
      });
      expect(spy).toHaveBeenCalledTimes(1);
      expect(await readOptional(fixture.idempotencyStatePath)).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
  });

  test.each(["process_exit", "not_connected"])("rejects only a first submission known not to have been dispatched (%s)", async category => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130001Z-before-dispatch";
    const consumer = await claimRun(fixture, runId);
    const error = new RepoReaderError(category === "process_exit" ? "RUNNER_CONTROL_PLANE_PROCESS_EXITED" : "RUNNER_CONTROL_PLANE_CALL_FAILED",
      "Untrusted process error.", {
        diagnostics: { tool: "codex_submit_task", category, ...(category === "process_exit" ? { dispatched: false } : {}) }
      });
    const spy = vi.spyOn(CodexControlPlaneAdapter.prototype, "submit").mockRejectedValueOnce(error);
    try {
      await expect(consumer.submitClaimed({ repoId: "fixture", runId })).resolves.toMatchObject({
        submissionStopReason: "terminal", status: { status: "failed" }
      });
    } finally {
      spy.mockRestore();
    }
    expect((await readEvents(fixture.root, runId)).at(-1)?.summary).toBe("RUNNER_SUBMIT_NOT_DISPATCHED: " + error.code);
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure)
      .toMatchObject({ category, tool: "codex_submit_task", retry_count: 0 });
    expect((await readCalls(fixture.callLogPath)).some(call => call.name === "codex_submit_task")).toBe(false);
  });

  test("records a first-contact failure without inventing a tool or storing the executable path", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130001Z-startup-failure";
    const consumer = await claimRun({ ...fixture, executablePath: join(fixture.root, "missing-plane") }, runId);
    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects
      .toMatchObject({ code: "RUNNER_CONTROL_PLANE_STARTUP_FAILED" });
    const record = await new DelegationFailureStore(fixture.root).read("fixture", runId);
    expect(record?.last_failure).toEqual({
      tool: null, category: "spawn", upstream_code: null, occurred_at: expect.any(String), retry_count: 0
    });
    expect(JSON.stringify(record)).not.toContain("missing-plane");
  });

  test("keeps only safe diagnostic fields and does not let a bad failure record mask the next retry", async () => {
    const fixture = await createFixture("submit-failure");
    const runId = "2026-08-28T130001Z-safe-failure";
    const consumer = await claimRun(fixture, runId);
    const input = { repoId: "fixture", runId };
    const error = new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "/private/path", {
      retryable: true,
      diagnostics: {
        tool: "codex_submit_task", category: "upstream_error", upstream_code: "AKIA" + "Z".repeat(16),
        upstream_message: "/private/path", paths: ["/private/path"]
      }
    });
    const submit = vi.spyOn(CodexControlPlaneAdapter.prototype, "submit").mockRejectedValueOnce(error);
    try {
      await expect(consumer.submitClaimed(input)).rejects.toBe(error);
    } finally {
      submit.mockRestore();
    }
    const record = await new DelegationFailureStore(fixture.root).read("fixture", runId);
    expect(record?.last_failure).toEqual({
      tool: "codex_submit_task", category: "upstream_error", upstream_code: null,
      occurred_at: expect.any(String), retry_count: 0
    });
    await writeFile(join(fixture.root, runPaths(runId).run_dir, "runner.failure.json"), "{");
    await expect(consumer.submitClaimed(input)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED", diagnostics: { upstream_code: "CODEX_STATE_BUSY" }
    });
    expect(await new DelegationAttemptStore(fixture.root).read("fixture", runId)).toMatchObject({ recovery_attempts: 2 });
  });

  test.each([
    ["resume-completed", "completed", "completed"],
    ["resume-completed", "blocked_verification", "running"],
    ["resume-completed", "failed", null],
    ["resume-lost-ack", "completed", "completed"]
  ] as const)("continues the exact completed thread (%s, local: %s, cached: %s)", async (scenario, verdict, cached) => {
    const fixture = await createFixture(scenario);
    const repoId = "fixture";
    const sourceId = "2026-08-28T130100Z-resume-source";
    const runId = "2026-08-28T130101Z-resume-next";
    const first = await claimRun(fixture, sourceId);
    const original = await first.submitClaimed({ repoId, runId: sourceId });
    if ("submissionStopReason" in original) throw new Error("Source submission unexpectedly stopped");
    const stateStore = new ControlPlaneStateStore(fixture.root);
    // Seed the local terminal evidence for this submission-focused test; the
    // existing result-finalization suites cover the production terminal writer.
    await stateStore.update(repoId, sourceId, { last_external_status: cached });
    const runs = new DelegationRunStore(fixture.root);
    await runs.writeStatus({
      ...original.status, status: verdict, completed_at: new Date().toISOString(),
      revision: original.status.revision + 1
    });
    await first.close();
    const sourceBefore = await stateStore.read(repoId, sourceId);
    expect(sourceBefore?.thread_name).toEqual(expect.stringContaining("[2026-08-28 13:01:00Z]"));
    const statusBefore = await runs.readStatus(sourceId);
    const runnerOptions = {
      model: "provider/resume-model", reasoning_effort: "high", sandbox: "workspace-write", approval_policy: "never"
    } as const;
    await writeQueuedV3Run(fixture.root, runId, {
      runner: "codex_app_server", resume_from_run_id: sourceId, ...runnerOptions
    });
    let consumer = createConsumer(fixture);
    await consumer.claim({ repoId, runId });
    if (scenario === "resume-lost-ack") {
      await expect(consumer.submitClaimed({ repoId, runId })).rejects.toBeDefined();
      expect(await stateStore.read(repoId, runId)).toMatchObject({ operation_id: null, resume_thread_id: "thread-resume" });
      await consumer.close();
      consumer = createConsumer(fixture);
      await consumer.reconcileSubmission({ repoId, runId });
    } else {
      await consumer.submitClaimed({ repoId, runId });
    }
    expect(await stateStore.read(repoId, runId)).toMatchObject({
      operation_type: "send_message", resume_from_run_id: sourceId,
      resume_thread_id: "thread-resume", operation_id: "operation-2",
      thread_name: sourceBefore?.thread_name,
      client_request_id: "gpt-repo:fixture:" + runId
    });
    const calls = (await readCalls(fixture.callLogPath)).filter(({ name, args }) =>
      name === "codex_submit_task" && args.client_request_id === "gpt-repo:fixture:" + runId);
    expect(calls).toHaveLength(scenario === "resume-lost-ack" ? 2 : 1);
    for (const call of calls) {
      expect(call.args).toMatchObject({
        operation_type: "send_message", thread_mode: "continue_thread", chat_id: "thread-resume", ...runnerOptions
      });
      expect(call.args).not.toHaveProperty("title");
    }
    expect(await stateStore.read(repoId, sourceId)).toEqual(sourceBefore);
    expect(await runs.readStatus(sourceId)).toEqual(statusBefore);
  });

  test.each([
    ["resume-completed", "running", false],
    ["operation-status-running", "blocked_verification", true]
  ] as const)("rejects a continuation when upstream or local execution is still running (%s, local: %s)", async (scenario, local, shouldReadUpstream) => {
    const fixture = await createFixture(scenario);
    const repoId = "fixture";
    const sourceId = "2026-08-28T130102Z-resume-not-completed";
    const runId = "2026-08-28T130103Z-resume-invalid";
    const first = await claimRun(fixture, sourceId);
    const original = await first.submitClaimed({ repoId, runId: sourceId });
    if ("submissionStopReason" in original) throw new Error("Source submission unexpectedly stopped");
    await new ControlPlaneStateStore(fixture.root).update(repoId, sourceId, { last_external_status: "completed" });
    await new DelegationRunStore(fixture.root).writeStatus({
      ...original.status,
      status: local,
      completed_at: local === "running" ? null : new Date().toISOString(),
      revision: original.status.revision + 1
    });
    await first.close();
    const createContinuation = () => writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server", resume_from_run_id: sourceId });
    if (local === "running") {
      await expect(createContinuation()).rejects.toMatchObject({ diagnostics: { reason: "invalid_resume_source" } });
      expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_get_operation_status")).toHaveLength(0);
      return;
    }
    await createContinuation();
    const consumer = createConsumer(fixture);
    await consumer.claim({ repoId, runId });
    await expect(consumer.submitClaimed({ repoId, runId })).rejects.toMatchObject({
      code: "RUNNER_POLICY_BLOCKED",
      diagnostics: { reason: "invalid_resume_source" }
    });
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_get_operation_status")).toHaveLength(shouldReadUpstream ? 1 : 0);
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1); // Only the source was submitted.
  });
  test("C1 submits one start_chat new_thread with a stable request identity", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130000Z-submit-success";
    await writeAppServerRun(fixture.root, runId);
    const consumer = createConsumer(fixture);

    await consumer.claim({ repoId: "fixture", runId });
    const submitted = await consumer.submitClaimed({ repoId: "fixture", runId });

    expect(submitted).toMatchObject({
      repoId: "fixture",
      runId,
      root: fixture.registry.get("fixture").root,
      status: { status: "running" },
      operation: {
        operationType: "start_chat",
        clientRequestId: `gpt-repo:fixture:${runId}`,
        projectId: "canonical-project"
      }
    });

    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");
    expect(submitCalls).toHaveLength(1);
    expect(submitCalls[0]!.args).toMatchObject({
      operation_type: "start_chat",
      thread_mode: "new_thread",
      client_request_id: `gpt-repo:fixture:${runId}`
    });
  });

  test("C2 transitions claimed to running with one started event", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130001Z-submit-lifecycle";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const consumer = createConsumer(fixture);

    await consumer.claim({ repoId: "fixture", runId });
    const claimed = await readStatus(fixture.root, runId);
    await consumer.submitClaimed({ repoId: "fixture", runId });

    const running = await readStatus(fixture.root, runId);
    expect(running).toMatchObject({
      repo_id: "fixture",
      run_id: runId,
      runner: "codex_app_server",
      status: "running",
      revision: claimed.revision + 1,
      prompt_path: manifest.prompt_path,
      result_json_path: manifest.result_json_path,
      completed_at: null,
      result_found: false
    });
    expect(running.started_at).toBe(claimed.started_at);
    expect(await readEvents(fixture.root, runId)).toHaveLength(2);
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
  });

  test.each([
    { model: "provider/custom-model", reasoning_effort: "high" },
    { model: "provider/custom-model" },
    { reasoning_effort: "none" },
    { sandbox: "danger-full-access", approval_policy: "on-request" },
    { sandbox: "workspace-write" },
    { approval_policy: "on-failure" }
  ] as const)("submits only explicit Codex settings when starting a new thread (%j)", async (runnerOptions) => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130004Z-submit-model-settings";
    await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server", ...runnerOptions });
    const consumer = createConsumer(fixture);

    await consumer.claim({ repoId: "fixture", runId });
    await consumer.submitClaimed({ repoId: "fixture", runId });

    const calls = await readCalls(fixture.callLogPath);
    const submit = calls.find(({ name }) => name === "codex_submit_task");
    expect(submit?.args).toMatchObject({ operation_type: "start_chat", thread_mode: "new_thread", ...runnerOptions });
    const preflight = calls.find(({ name }) => name === "codex_preflight_project_run");
    for (const key of ["sandbox", "approval_policy"]) {
      if (key in runnerOptions) expect(preflight?.args[key]).toBe(submit?.args[key]);
      else expect(preflight?.args).not.toHaveProperty(key);
    }
    for (const key of ["model", "reasoning_effort", "sandbox", "approval_policy"]) {
      if (!(key in runnerOptions)) expect(submit?.args).not.toHaveProperty(key);
    }
  });

  test("C3 sends the canonical root and exact prompt-reference message", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130002Z-submit-arguments";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const consumer = createConsumer(fixture);

    await consumer.claim({ repoId: "fixture", runId });
    await consumer.submitClaimed({ repoId: "fixture", runId });

    const calls = await readCalls(fixture.callLogPath);
    const preflight = calls.find(({ name }) => name === "codex_preflight_project_run");
    const submit = calls.find(({ name }) => name === "codex_submit_task");
    const canonicalRoot = fixture.registry.get("fixture").root;
    const promptPath = codexRunPaths(runId).promptPath;
    const prompt = await readFile(join(fixture.root, promptPath), "utf8");
    const expectedMessage = `Read and execute ${promptPath}. Stay within the assigned permissions and exclusions. Use only the current checkout. Never create or manage worktrees.`;

    expect(calls.map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_get_worker_status",
      "codex_submit_task"
    ]);
    expect(preflight?.args).toEqual({
      project_id: canonicalRoot,
      cwd: canonicalRoot,
      workflow_kind: "write",
      live_probe: false
    });
    expect(submit?.args).toEqual({
      operation_type: "start_chat",
      worker_admission: "require_compatible",
      thread_mode: "new_thread",
      client_request_id: `gpt-repo:fixture:${runId}`,
      project_id: canonicalRoot,
      cwd: canonicalRoot,
      agent_id: "gpt-repo:fixture",
      title: manifest.title + " [2026-08-28 13:00:02Z]",
      message: expectedMessage
    });
    expect(expectedMessage).not.toContain(prompt);
    expect(JSON.stringify(submit?.args)).not.toContain("authorization_scope");
    expect(JSON.stringify(submit?.args)).not.toContain("config.local.json");
  });

  test("C4 rejects a claimed run not owned by this consumer before starting the control plane", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130003Z-submit-foreign-claim";
    await writeAppServerRun(fixture.root, runId);
    const owner = createConsumer(fixture);
    await owner.claim({ repoId: "fixture", runId });
    const foreign = createConsumer(fixture);

    await expect(foreign.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: { reason: "claim_not_owned" }
    });

    expect(await readLaunches(fixture.launchLogPath)).toEqual([]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C5 rejects an unclaimed run before starting the control plane", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130004Z-submit-unclaimed";
    await writeAppServerRun(fixture.root, runId);
    const consumer = createConsumer(fixture);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: { reason: "claim_not_owned" }
    });

    expect(await readLaunches(fixture.launchLogPath)).toEqual([]);
    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
  });

  test("C5b rejects a foreign lock before starting the control plane", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130005Z-submit-foreign-lock";
    await writeAppServerRun(fixture.root, runId);
    const lock = await writeValidLock(fixture.root, runId);
    const lockPath = join(fixture.root, runPaths(runId).lock_path);
    const before = await readRequired(lockPath);
    const consumer = createConsumer(fixture);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE"
    });

    expect(await readRequired(lockPath)).toBe(before);
    expect(await readLock(fixture.root, runId)).toEqual(lock);
    expect(await readLaunches(fixture.launchLogPath)).toEqual([]);
    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
  });

  test("C6 allows schema-valid degraded health to reach preflight and submit", async () => {
    const fixture = await createFixture("degraded-health");
    const runId = "2026-08-28T130005Z-submit-degraded-health";
    const consumer = await claimRun(fixture, runId);

    const submitted = await consumer.submitClaimed({ repoId: "fixture", runId });

    expect(submitted.status).toMatchObject({
      status: "running",
      revision: 2
    });
    const calls = await readCalls(fixture.callLogPath);
    expect(calls.map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_get_worker_status",
      "codex_submit_task"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "running", revision: 2 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started"
    ]);
  });

  test("C6b rejects broken health before preflight or submit", async () => {
    const fixture = await createFixture("broken-health");
    const runId = "2026-08-28T130006Z-submit-broken-health";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      diagnostics: { category: "health" }
    });

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary", "codex_get_worker_status"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test.each(["broken-health-no-worker", "preflight-no-worker"])("%s rejects only unsubmitted work within the admission budget", async scenario => {
    const fixture = await createFixture(scenario);
    const runId = "2026-08-28T130006Z-no-binary";
    await writeQueuedV3Run(fixture.root, runId, { max_runtime_ms: 1_000 });
    const consumer = createConsumer(fixture);
    const input = { repoId: "fixture", runId };
    await consumer.claim(input);
    await expect(consumer.submitClaimed(input)).resolves.toMatchObject({
      submissionStopReason: "terminal", admissionFailure: "CODEX_WORKER_UNAVAILABLE", status: { status: "failed" }
    });
    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary", ...(scenario === "preflight-no-worker" ? ["codex_preflight_project_run"] : []), "codex_get_worker_status"
    ]);
    expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId))
      .toMatchObject({ project_id: null, operation_id: null });
    expect(await new DelegationAttemptStore(fixture.root).read("fixture", runId)).toBeUndefined();
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure).toMatchObject({
      tool: "codex_get_worker_status", category: "worker_admission", worker_reason: "no_live_worker", retry_count: 0
    });
  });

  test.each([{ project_id: "canonical-project" }, { operation_id: "legacy-bound-operation" }])(
    "broken health with no worker cannot reject a potentially live checkpoint (%j)", async checkpoint => {
      const fixture = await createFixture("broken-health-no-worker");
      const runId = "2026-08-28T130006Z-no-binary-recovery";
      const consumer = await claimRun(fixture, runId);
      const state = await new ControlPlaneStateStore(fixture.root).create({
        repo_id: "fixture", run_id: runId, provider: "codex_app_server", ...checkpoint
      });
      await expect(consumer.reconcileSubmission({ repoId: "fixture", runId })).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_CALL_FAILED", diagnostics: { category: "health" }
      });
      expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual(["codex_health_summary"]);
      expect(await new ControlPlaneStateStore(fixture.root).read("fixture", runId)).toEqual({
        ...state, observation: { communicationFailureAt: expect.any(String) }, observation_revision: 1, updated_at: expect.any(String)
      });
      expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", completed_at: null });
    }
  );

  test("C6c allows degraded health but preserves the preflight readiness gate", async () => {
    const fixture = await createFixture("degraded-preflight-not-ready");
    const runId = "2026-08-28T130007Z-submit-degraded-preflight";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      diagnostics: { category: "preflight" }
    });

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_get_worker_status"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C7 stops on malformed health without submitting", async () => {
    const fixture = await createFixture("malformed-health");
    const runId = "2026-08-28T130006Z-submit-malformed-health";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "schema", tool: "codex_health_summary" }
    });
    expect((await new DelegationFailureStore(fixture.root).read("fixture", runId))?.last_failure)
      .toMatchObject({ tool: "codex_health_summary", category: "schema", upstream_code: null, retry_count: 0 });
    expect(await new DelegationAttemptStore(fixture.root).read("fixture", runId)).toBeUndefined();

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual(["codex_health_summary"]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C8 stops on a preflight root mismatch without submitting", async () => {
    const fixture = await createFixture("preflight-root-mismatch");
    const runId = "2026-08-28T130007Z-submit-preflight-root-mismatch";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "schema", tool: "codex_preflight_project_run" }
    });

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C9 stops on a schema-valid preflight that is not ready", async () => {
    const fixture = await createFixture("preflight-not-ready");
    const runId = "2026-08-28T130008Z-submit-preflight-not-ready";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
      message: "Codex control-plane repository preflight is not ready: Codex account is not authenticated.",
      diagnostics: { category: "preflight" }
    });

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_get_worker_status"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C10 stops on malformed preflight without submitting", async () => {
    const fixture = await createFixture("malformed-preflight");
    const runId = "2026-08-28T130009Z-submit-malformed-preflight";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "schema", tool: "codex_preflight_project_run" }
    });

    expect((await readCalls(fixture.callLogPath)).map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run"
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C11 leaves a claimed run unchanged when submit response is malformed", async () => {
    const fixture = await createFixture("malformed-submit");
    const runId = "2026-08-28T130010Z-submit-malformed-submit";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    });

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C12 retries a failed submit with the same request identity and no started event", async () => {
    const fixture = await createFixture("submit-failure");
    const runId = "2026-08-28T130011Z-submit-retry";
    const consumer = await claimRun(fixture, runId);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
        code: "RUNNER_CONTROL_PLANE_CALL_FAILED",
        retryable: true
      });
    }

    const submitCalls = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task");
    expect(submitCalls).toHaveLength(2);
    expect(submitCalls.map(({ args }) => args.client_request_id)).toEqual([
      `gpt-repo:fixture:${runId}`,
      `gpt-repo:fixture:${runId}`
    ]);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C13 rejects an operation bound to a different project", async () => {
    const fixture = await createFixture("submit-project-mismatch");
    const runId = "2026-08-28T130012Z-submit-project-mismatch";
    const consumer = await claimRun(fixture, runId);

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
      diagnostics: { category: "project_identity" }
    });

    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
    expect(await readStatus(fixture.root, runId)).toMatchObject({ status: "claimed", revision: 1 });
    expect((await readEvents(fixture.root, runId)).map(({ event_type }) => event_type)).toEqual(["claimed"]);
  });

  test("C14 keeps control-plane operation identities out of status and events", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130013Z-submit-public-identities";
    const consumer = await claimRun(fixture, runId);

    await consumer.submitClaimed({ repoId: "fixture", runId });

    const status = await readStatus(fixture.root, runId);
    const events = await readEvents(fixture.root, runId);
    const serialized = JSON.stringify({ status, events });
    expect(serialized).not.toContain("operation-");
    expect(serialized).not.toContain(`gpt-repo:fixture:${runId}`);
    expect(serialized).not.toContain("canonical-project");
    expect(serialized).not.toContain("thread-");
    expect(serialized).not.toContain("turn-");
    expect(serialized).not.toContain("workflow-");
  });

  test("C15 preserves task artifacts and performs no polling or interaction calls", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130014Z-submit-artifact-integrity";
    const manifest = await writeAppServerRun(fixture.root, runId);
    await writeFile(join(fixture.root, manifest.result_json_path), "result fixture bytes\n", "utf8");
    const before = await snapshotTaskArtifacts(fixture.root, runId);
    const consumer = createConsumer(fixture);

    await consumer.claim({ repoId: "fixture", runId });
    await consumer.submitClaimed({ repoId: "fixture", runId });

    const after = await snapshotTaskArtifacts(fixture.root, runId);
    expect(Buffer.compare(after.prompt, before.prompt)).toBe(0);
    expect(Buffer.compare(after.manifest, before.manifest)).toBe(0);
    expect(Buffer.compare(after.resultJson, before.resultJson)).toBe(0);

    const calls = await readCalls(fixture.callLogPath);
    expect(calls.map(({ name }) => name)).toEqual([
      "codex_health_summary",
      "codex_preflight_project_run",
      "codex_get_worker_status",
      "codex_submit_task"
    ]);
    expect(calls.some(({ name }) => name === "codex_get_operation_status")).toBe(false);
    expect(calls.some(({ name }) => name === "codex_list_pending_interactions")).toBe(false);
    expect(calls.some(({ name }) => name === "codex_answer_pending_interaction")).toBe(false);
    expect(calls.some(({ name }) => name === "codex_interrupt_turn")).toBe(false);
  });

  test("C16 rejects a second post-success submission without a second upstream call or event", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T130015Z-submit-duplicate";
    const consumer = await claimRun(fixture, runId);

    await consumer.submitClaimed({ repoId: "fixture", runId });
    const beforeStatus = await readStatus(fixture.root, runId);
    const beforeEvents = await readEvents(fixture.root, runId);
    const beforeSubmitCount = (await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task").length;

    await expect(consumer.submitClaimed({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE"
    });

    expect(await readStatus(fixture.root, runId)).toEqual(beforeStatus);
    expect(await readEvents(fixture.root, runId)).toEqual(beforeEvents);
    expect((await readCalls(fixture.callLogPath)).filter(({ name }) => name === "codex_submit_task")).toHaveLength(beforeSubmitCount);
  });
});

type Fixture = {
  root: string;
  registry: RootRegistry;
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
  idempotencyStatePath: string;
};

type CallLogEntry = {
  name: string;
  args: Record<string, unknown>;
};

async function createFixture(scenario = "valid"): Promise<Fixture> {
  const tempRoot = await createTempDirectory("delegation-consumer-submit-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Submission fixture", root, writes: runnerWrites }]
  });
  const executable = await createFakeExecutable(tempRoot, scenario);
  return { root, registry, ...executable };
}

function createConsumer(fixture: Fixture, now?: () => Date): DelegationConsumer {
  const consumer = new DelegationConsumer({
    now,
    registry: fixture.registry,
    controlPlane: {
      executablePath: fixture.executablePath,
      callTimeoutMs: 5_000
    }
  });
  consumers.push(consumer);
  return consumer;
}

async function writeAppServerRun(
  root: string,
  runId: string
): Promise<Awaited<ReturnType<typeof writeQueuedV3Run>>> {
  return writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
}

async function claimRun(fixture: Fixture, runId: string): Promise<DelegationConsumer> {
  await writeAppServerRun(fixture.root, runId);
  const consumer = createConsumer(fixture);
  await consumer.claim({ repoId: "fixture", runId });
  return consumer;
}

async function createFakeExecutable(
  directory: string,
  scenario: string
): Promise<{
  executablePath: string;
  launchLogPath: string;
  callLogPath: string;
  idempotencyStatePath: string;
}> {
  const launchLogPath = join(directory, `fake-control-plane-${scenario}.launches`);
  const callLogPath = join(directory, `fake-control-plane-${scenario}.calls.jsonl`);
  const idempotencyStatePath = join(directory, `fake-control-plane-${scenario}.idempotency.json`);
  if (process.platform === "win32") {
    const executablePath = join(directory, `fake-control-plane-${scenario}.cmd`);
    const script = [
      "@echo off",
      `set "FAKE_CONTROL_PLANE_SCENARIO=${scenario}"`,
      `set "FAKE_CONTROL_PLANE_LAUNCH_LOG=${launchLogPath}"`,
      `set "FAKE_CONTROL_PLANE_CALL_LOG=${callLogPath}"`,
      `set "FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${idempotencyStatePath}"`,
      `"${process.execPath}" "${fixturePath}"`
    ].join("\r\n");
    await writeFile(executablePath, `${script}\r\n`, "utf8");
    return { executablePath, launchLogPath, callLogPath, idempotencyStatePath };
  }

  const executablePath = join(directory, `fake-control-plane-${scenario}`);
  const script = [
    "#!/bin/sh",
    `FAKE_CONTROL_PLANE_SCENARIO=${shellQuote(scenario)} FAKE_CONTROL_PLANE_LAUNCH_LOG=${shellQuote(launchLogPath)} FAKE_CONTROL_PLANE_CALL_LOG=${shellQuote(callLogPath)} FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE=${shellQuote(idempotencyStatePath)} exec ${shellQuote(process.execPath)} ${shellQuote(fixturePath)}`
  ].join("\n");
  await writeFile(executablePath, `${script}\n`, "utf8");
  await chmod(executablePath, 0o755);
  return { executablePath, launchLogPath, callLogPath, idempotencyStatePath };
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

async function writeValidLock(root: string, runId: string): Promise<AgentRunnerLock> {
  const lock = AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: "fixture",
    run_id: runId,
    owner_id: "foreign-submit-owner",
    lease_token: "550e8400-e29b-41d4-a716-446655440000",
    pid: null,
    hostname: null,
    acquired_at: "2026-08-28T13:00:00.000Z",
    updated_at: "2026-08-28T13:00:00.000Z"
  });
  await writeFile(
    join(root, runPaths(runId).lock_path),
    `${JSON.stringify(lock, null, 2)}\n`,
    "utf8"
  );
  return lock;
}

async function readLock(root: string, runId: string): Promise<AgentRunnerLock | undefined> {
  const raw = await readOptional(join(root, runPaths(runId).lock_path));
  return raw === undefined ? undefined : AgentRunnerLockSchema.parse(JSON.parse(raw));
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

async function readRequired(path: string): Promise<string> {
  return readFile(path, "utf8");
}

function isNotFound(error: unknown): boolean {
  return error instanceof Error
    && "code" in error
    && error.code === "ENOENT";
}

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}
