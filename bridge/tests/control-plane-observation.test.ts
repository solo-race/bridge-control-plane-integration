import { describe, expect, test } from "vitest";
import {
  ControlPlaneOperationResponseSchema,
  ControlPlanePendingInteractionsResponseSchema,
  ControlPlanePreflightResponseSchema,
  controlPlaneObservation
} from "../src/runner/control-plane-contracts.js";
import { validatePendingInteractions } from "../src/runner/pending-interaction-observation.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { AgentRunsResultSchema } from "../src/contracts/agent-runs.contract.js";
import { publicAgentRunObservation } from "../src/services/agent-run-observation.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const runId = "2026-12-20T120000Z-observation";
const at = "2026-12-20T12:01:03.123000+00:00";
const metadata = {
  ok: true, operationId: "public-op", clientRequestId: `gpt-repo:fixture:${runId}`, operationType: "start_chat",
  status: "unknown_after_app_server_exit", phase: "unknown_after_app_server_exit", projectId: "private-project",
  chatId: "private-chat", threadId: "private-thread", turnId: "private-turn", workflowId: null,
  nextRecommendedAction: "inspect_diagnostics", recommendedPollAfterSeconds: 0, pollRecommended: false
};
const facts = {
  executionObservation: {
    state: "unknown", recordedStatus: metadata.status, currentStatus: null, lastObservedAt: at,
    lastProgressAt: at, method: "item/commandExecution/outputDelta", stage: "executing_tool",
    process: { state: "exited", exitCode: null, signal: "SIGKILL", exitedAt: at },
    connection: "disconnected", reason: "app_server_exit", reasonAt: at
  },
  reconciliationState: {
    trustedTerminal: false, terminalEvidenceSource: null, terminalEvidenceRecovered: false,
    terminalEventAt: null, statusCorrected: true
  },
  interruptState: { requestedAt: at, unconfirmedAt: at }
};
const current = {
  state: "current", recordedStatus: "running", currentStatus: "running",
  stage: "executing_tool", lastObservedAt: at, lastProgressAt: at, process: { state: "running" },
  connection: "connected", reason: null
} as const;

describe("Plane operation status observations", () => {
  test("requires explicit pre-turn evidence bound to a failed operation, not message text", () => {
    const rejection = { code: "CODEX_SEND_FAILED", method: "thread/resume" };
    const state = { trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEventAt: at,
      preTurnRejection: rejection };
    const operation = { ...metadata, phase: "failed", status: "failed", turnId: null, reconciliationState: state };
    expect(ControlPlaneOperationResponseSchema.parse(operation).reconciliationState).toEqual(state);
    for (const change of [
      { runner: "pi_rpc" }, { status: "completed" }, { turnId: metadata.turnId },
      { reconciliationState: { ...state, preTurnRejection: undefined } },
      { reconciliationState: { ...state, preTurnRejection: { ...rejection, method: "turn/start" } } },
      { reconciliationState: { ...state, trustedTerminal: false } },
      { reconciliationState: { ...state, terminalEvidenceSource: null } }
    ]) expect(ControlPlaneOperationResponseSchema.safeParse({ ...operation, ...change }).success).toBe(false);
    const generic = ControlPlaneOperationResponseSchema.parse({
      ...operation, reconciliationState: { trustedTerminal: false }, lastError: "CODEX_PERMISSION_DENIED"
    });
    expect(publicAgentRunObservation("failed", controlPlaneObservation(generic), new Date(at)).activity).toBe("outcome_unknown");
  });

  test("keeps dispatch, bound turn and settlement clocks distinct without trusting a supplied timing projection", () => {
    const timing = (turnStatus: unknown) => ControlPlaneOperationResponseSchema.parse({
      ...metadata, status: "completed", createdAt: at, startedAt: null, completedAt: at,
      reconciliationState: { trustedTerminal: true }, turnStatus, timing: { dispatchedAt: at, turnStartedAt: at }
    }).timing;
    const turn = { threadId: metadata.threadId, turnId: metadata.turnId, startedAt: at, completedAt: null, timestampCorrected: true };
    expect(timing(turn)).toEqual({
      createdAt: at, dispatchedAt: null, completedAt: at, turnStartedAt: at, turnCompletedAt: null, timestampCorrected: true
    });
    for (const unbound of [null, { ...turn, threadId: "other" }, { ...turn, turnId: "other" }, { ...turn, turnId: null }]) {
      expect(timing(unbound)).toEqual({
        createdAt: at, dispatchedAt: null, completedAt: at, turnStartedAt: null, turnCompletedAt: null
      });
    }
    expect(ControlPlaneOperationResponseSchema.parse({
      ...metadata, runner: "pi_rpc", threadId: null, turnId: null,
      turnStatus: { threadId: null, turnId: null, startedAt: at }
    })).not.toHaveProperty("timing");
    expect(() => timing({ ...turn, startedAt: "not a date" })).toThrow();
  });

  test("reports problems only for the assigned worker, never its identity or a false live turn", () => {
    const observed = (workerId: string | null, effectiveStatus: string | null | undefined, trustedTerminal = false) =>
      controlPlaneObservation(ControlPlaneOperationResponseSchema.parse({
        ...metadata, status: trustedTerminal ? "completed" : "queued", createdAt: at,
        workerState: { workerId, effectiveStatus, lastHeartbeatAt: at, hostname: "private" },
        queueState: { queueStatus: "queued", workerId: "private-worker" },
        reconciliationState: { trustedTerminal }
      }));
    const stalled = observed("private-worker", "stale");
    expect(stalled.workerState).toEqual({ effectiveStatus: "stale", lastHeartbeatAt: at });
    expect(JSON.stringify(stalled)).not.toContain("private");
    expect(publicAgentRunObservation("queued", stalled, new Date(at)).activity).toBe("not_started");
    expect(observed("private-worker", "running").workerState).toBeUndefined();
    expect(observed("private-worker", null).workerState).toBeUndefined();
    expect(observed(null, undefined).workerState).toBeUndefined();
    expect(observed("other", "stopped").workerState).toBeUndefined();
    expect(observed("private-worker", "exited", true).workerState).toBeUndefined();
    expect(() => observed("private-worker", "future_worker_status")).toThrow();
    expect(ControlPlaneOperationResponseSchema.safeParse({
      ...metadata, workerState: { workerId: null, effectiveStatus: null, lastHeartbeatAt: "not a date" }
    }).success).toBe(false);
  });

  test("preserves explicit, resolved and confirmed permissions separately through terminal reads", async () => {
    const { root } = await createRepoFixture();
    const input = { repo_id: "fixture", run_id: runId };
    await writeQueuedV3Run(root, runId, { sandbox: "danger-full-access" });
    const queued = {
      mode: "default", source: "codex", requestedSandbox: "danger-full-access", requestedApprovalPolicy: null,
      effectiveSandbox: "danger-full-access", effectiveApprovalPolicy: null,
      appliedSandbox: null, appliedApprovalPolicy: null, appliedSource: null, runtimePolicyAdjusted: false
    };
    const applied = { ...queued, appliedSandbox: "read-only", appliedApprovalPolicy: "on-request", appliedSource: "thread/start" };
    const store = new ControlPlaneStateStore(root);
    const policy = (runtimePolicy: unknown, runner = "codex_app_server") => controlPlaneObservation(
      ControlPlaneOperationResponseSchema.parse({ ...metadata, status: "failed", runtimePolicy, runner })
    );
    const service = new AgentRunsService(root, new PathSandbox(root));
    await store.create({
      ...input, provider: "codex_app_server", operation_id: metadata.operationId, project_id: metadata.projectId,
      last_external_status: "queued", observation: policy(queued)
    });
    expect((await service.read(input)).run?.control_plane?.runtimePolicy).toEqual(queued);
    await store.update({ ...input, last_external_status: "failed",
      observation: policy({ ...applied, writableRoots: ["/private/dir"], approvalPolicy: "never" }) });
    for (const run of [(await service.read(input)).run, (await service.read({ repo_id: "fixture" })).runs?.[0]]) {
      expect(run?.operation_id).toBe(metadata.operationId);
      expect(run?.control_plane?.runtimePolicy).toEqual(applied);
      expect(run?.runner.sandbox).toBe("danger-full-access");
      expect(JSON.stringify(run)).not.toContain("/private/dir");
    }
    expect(() => policy({ ...applied, appliedSource: null })).toThrow();
    expect(() => policy({ ...applied, appliedApprovalPolicy: "/private/dir" })).toThrow();
    expect(policy(applied, "pi_rpc")).toEqual({});
  });

  test("accepts old Plan-only policy and preflight shapes without inferring grants", () => {
    const preflight = {
      ok: true, status: "ok", cwd: "/fixture", projectId: metadata.projectId,
      checks: [], nextRecommendedAction: "none", pollRecommended: false
    };
    const request = {
      mode: "plan", requestedSandbox: "read-only", effectiveSandbox: "workspace-write",
      requestedApprovalPolicy: "on-request", effectiveApprovalPolicy: "on-request", runtimePolicyAdjusted: true
    };
    const legacy = {
      ...request, sandboxFloor: "workspace-write", sandboxPolicyAdjusted: true, approvalPolicyAdjusted: false,
      adjustmentReason: "plan_mode_requires_workspace_write"
    };
    const normalized = {
      ...request, source: "configured", appliedSandbox: null, appliedApprovalPolicy: null, appliedSource: null
    };
    const inherited = {
      mode: "plan", source: "codex", requestedSandbox: null, effectiveSandbox: null,
      requestedApprovalPolicy: null, effectiveApprovalPolicy: null, runtimePolicyAdjusted: false
    };
    expect(ControlPlaneOperationResponseSchema.parse({
      ...metadata, runtimePolicy: {
        ...inherited, sandboxFloor: null, sandboxPolicyAdjusted: false, approvalPolicyAdjusted: false, adjustmentReason: null
      }
    }).runtimePolicy).toEqual({ ...inherited, appliedSandbox: null, appliedApprovalPolicy: null, appliedSource: null });
    expect(ControlPlanePreflightResponseSchema.parse(preflight)).not.toHaveProperty("runtimePolicy");
    expect(ControlPlaneOperationResponseSchema.parse({ ...metadata, runtimePolicy: legacy }).runtimePolicy).toEqual(normalized);
    expect(ControlPlanePreflightResponseSchema.parse({ ...preflight, runtimePolicy: normalized }).runtimePolicy).toEqual(normalized);
    for (const runtimePolicy of [
      null, {}, { ...legacy, effectiveSandbox: "future_sandbox" }, { ...legacy, appliedSandbox: "read-only" },
      { ...legacy, ...normalized, appliedSource: undefined }
    ]) {
      expect(ControlPlanePreflightResponseSchema.safeParse({ ...preflight, runtimePolicy }).success).toBe(false);
      expect(ControlPlaneOperationResponseSchema.safeParse({ ...metadata, runtimePolicy }).success).toBe(false);
    }
  });

  test("separates query mismatch, worker compatibility and slot pressure without publishing identities", () => {
    const observed = (compatible: boolean) => controlPlaneObservation(ControlPlaneOperationResponseSchema.parse({
      ...metadata, status: "queued", phase: "queued",
      ...(compatible ? { configRecoveryState: { state: "mismatch", workerConfigFingerprint: "private-query" } } : {}),
      queueState: {
        queueStatus: "queued", queuedReason: compatible ? "global_slot_limit" : "config_fingerprint_mismatch",
        workerId: "private-worker",
        workerCompatibility: {
          compatibleWorkerAvailable: compatible, reason: compatible ? "compatible_worker_available" : "config_fingerprint_mismatch",
          submitterConfigFingerprint: "private-submitter", liveWorkerConfigFingerprints: ["private-worker"]
        }
      }
    }));
    expect(observed(true)).toEqual({
      configRecoveryState: { state: "mismatch" },
      queueState: {
        queueStatus: "queued", queuedReason: "global_slot_limit",
        workerCompatibility: { compatibleWorkerAvailable: true, reason: "compatible_worker_available" }
      }
    });
    expect(observed(false)).toEqual({
      queueState: {
        queueStatus: "queued", queuedReason: "config_fingerprint_mismatch",
        workerCompatibility: { compatibleWorkerAvailable: false, reason: "config_fingerprint_mismatch" }
      }
    });
  });

  test("keeps actual queue and command diagnostics without dropping invalid known evidence", () => {
    const queueState = { queueStatus: "queued", queuedReason: "retry_after_worker_error" };
    const receipt = {
      operationId: metadata.operationId, commandId: "command", status: "failed", commandType: "codex_interrupt_turn",
      delivery: { reason: "target_changed" }, result: { requestAccepted: false }
    };
    const operation = { ...metadata, queueState, controls: { commands: [receipt], steers: [], truncated: false } };
    expect(ControlPlaneOperationResponseSchema.parse(operation)).toMatchObject({
      queueState, controls: operation.controls
    });
    for (const change of [
      { queueState: { ...queueState, queueStatus: "unrecognized" } },
      { queueState: { ...queueState, queuedReason: "unrecognized" } },
      { queueState: { ...queueState, workerCompatibility: { compatibleWorkerAvailable: "yes", reason: "compatible_worker_available" } } },
      { queueState: { ...queueState, workerCompatibility: { compatibleWorkerAvailable: true, reason: "no_live_worker" } } },
      { configRecoveryState: { state: "unrecognized" } },
      { controls: { ...operation.controls, commands: [{ ...receipt, delivery: { reason: "unrecognized" } }] } },
      { sessionResult: { produced: "yes", source: "assistant" } }
    ]) expect(ControlPlaneOperationResponseSchema.safeParse({ ...operation, ...change }).success).toBe(false);
  });

  test("binds normalized pending identities without accepting incomplete or uncounted questions", () => {
    const operation = ControlPlaneOperationResponseSchema.parse(metadata);
    const input = {
      ok: true, operationId: operation.operationId, workflowId: null, threadId: operation.threadId,
      turn_id: operation.turnId, returnedCount: 1,
      interactions: [{
        interactionId: "first", operation_id: operation.operationId, method: "user_input", kind: "user_input",
        threadId: operation.threadId, turn_id: operation.turnId, status: "pending", terminal: false,
        prompt: "Choose", questions: []
      }]
    };
    const pending = ControlPlanePendingInteractionsResponseSchema.parse(input);
    for (const fields of [{ turn_id: undefined, turnId: undefined }, { turn_id: "other", turnId: operation.turnId }]) {
      expect(ControlPlaneOperationResponseSchema.safeParse({ ...metadata, ...fields }).success).toBe(false);
      expect(ControlPlanePendingInteractionsResponseSchema.safeParse({ ...input, ...fields }).success).toBe(false);
      expect(ControlPlanePendingInteractionsResponseSchema.safeParse({
        ...input, interactions: [{ ...input.interactions[0], ...fields }]
      }).success).toBe(false);
    }
    expect(validatePendingInteractions({ operation, pending }).interactions[0]?.identity.turnId).toBe(operation.turnId);
    for (const [change, reason] of [
      [{ returnedCount: 0 }, "malformed"],
      [{ operationId: null }, "malformed"],
      [{ turnId: null }, "ambiguous"],
      [{ interactions: [{ ...pending.interactions[0]!, threadId: null }] }, "malformed"]
    ] satisfies [Partial<typeof pending>, string][]) {
      expect(() => validatePendingInteractions({ operation, pending: { ...pending, ...change } }))
        .toThrow(expect.objectContaining({ diagnostics: { category: "pending_interaction", reason } }));
    }
  });

  test("projects only bound final prose and whitelisted action evidence, not raw commands or another turn", () => {
    const action = { kind: "command", outcome: "succeeded", exitCode: 0, test: "pnpm test", durationMs: 15, observedAt: at };
    const terminal = {
      ...metadata, status: "completed",
      sessionResult: { produced: true, source: "assistant" },
      executionEvidence: { truncated: false, actions: [{ ...action, output: "private" }] },
      finalReport: { threadId: metadata.threadId, turnId: metadata.turnId, text: "Done.", truncated: false, structured: { private: true } }
    };
    const projected = ControlPlaneOperationResponseSchema.parse(terminal);
    expect(projected.finalReport).toEqual({ text: "Done.", truncated: false });
    expect(projected.sessionResult).toEqual(terminal.sessionResult);
    expect(projected.executionEvidence).toEqual({ truncated: false, actions: [action] });
    expect(ControlPlaneOperationResponseSchema.parse({
      ...terminal, executionEvidence: { truncated: false, actions: [
        { ...action, command: "git diff", test: null },
        { ...action, command: null, test: "corepack pnpm test" }
      ] }
    }).executionEvidence?.actions).toEqual([
      { ...action, command: "git diff", test: null }, { ...action, command: null, test: "corepack pnpm test" }
    ]);
    for (const invalid of [{ command: "git show private" }, { test: "cat secrets" }]) {
      expect(ControlPlaneOperationResponseSchema.safeParse({
        ...terminal, executionEvidence: { truncated: false, actions: [{ ...action, ...invalid }] }
      }).success).toBe(false);
    }
    for (const change of [{ threadId: "other" }, { turnId: "other" }, { status: "running" }]) {
      expect(ControlPlaneOperationResponseSchema.parse({ ...terminal, ...change })).not.toHaveProperty("finalReport");
    }
  });

  test.each(["codex_app_server", "pi_rpc"] as const)("round-trips only the bounded %s fields through durable state", async (runner) => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, runId, {
      runner
    });
    const operation = ControlPlaneOperationResponseSchema.parse({
      ...metadata, runner, ...facts,
      executionObservation: { ...facts.executionObservation, output: "private tool output", recoveryAction: "inspect_diagnostics" },
      interruptState: { ...facts.interruptState, raw_request: "private request" },
      reconciliationState: { ...facts.reconciliationState, threadId: "private-thread" }
    });
    expect(controlPlaneObservation(operation)).toEqual(facts);
    const store = new ControlPlaneStateStore(root);
    await store.create({ repo_id: "fixture", run_id: runId, provider: runner });
    await store.bindSubmission("fixture", runId, {
      operation_id: operation.operationId, project_id: metadata.projectId,
      last_external_status: operation.status, observation: controlPlaneObservation(operation)
    });
    expect((await new ControlPlaneStateStore(root).read("fixture", runId))?.observation).toEqual(facts);
    const service = new AgentRunsService(root, new PathSandbox(root), { now: () => new Date("2027-03-10T11:00:00Z") });
    const run = AgentRunsResultSchema.parse(await service.read({ repo_id: "fixture", run_id: runId })).run;
    expect(run?.control_plane).toEqual({ ...facts, activity: "process_exited" });
    expect(run?.operation_id).toBe(metadata.operationId);
    expect(JSON.stringify(run)).not.toContain("private-");
  });

  test.each(["/private/operation", "sk-" + "x".repeat(25), "a".repeat(129)])(
    "omits an unsafe main operation identifier", async operation_id => {
      const { root } = await createRepoFixture();
      await writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
      const input = { repo_id: "fixture", run_id: runId };
      await new ControlPlaneStateStore(root).create({
        ...input, provider: "codex_app_server", operation_id, project_id: metadata.projectId, last_external_status: "running"
      });
      const result = await new AgentRunsService(root, new PathSandbox(root)).read(input);
      expect(result.run?.operation_id).toBeUndefined();
      expect(result.warnings).toContain("AGENT_RUN_OPERATION_ID_OMITTED");
      expect(JSON.stringify(result)).not.toContain(operation_id);
    }
  );

  test.each(["waiting_for_model", "executing_tool", "generating", "background", "settling"])(
    "distinguishes fresh %s observations from expired activity without a new poll", (stage) => {
      const snapshot = { executionObservation: { ...current, stage } };
      const fresh = publicAgentRunObservation("running", snapshot, new Date(Date.parse(at) + 90_000));
      expect(fresh).toEqual({ ...snapshot, activity: stage });
      const stale = publicAgentRunObservation("running", snapshot, new Date(Date.parse(at) + 90_001));
      expect(stale).toMatchObject({
        activity: "outcome_unknown",
        executionObservation: {
          state: "unknown", recordedStatus: "running", currentStatus: null, stage, lastObservedAt: at,
          reason: "observation_stale", process: { state: "unknown" }, connection: "unknown"
        }
      });
      expect(snapshot.executionObservation.state).toBe("current");
    }
  );

  test("treats status-only, communication loss, unknown outcome, approval and terminal evidence separately", () => {
    const now = new Date(at);
    expect(publicAgentRunObservation("running", {}, now).activity).toBe("outcome_unknown");
    expect(publicAgentRunObservation("running", { executionObservation: { ...current, currentStatus: null } }, now))
      .toMatchObject({ activity: "outcome_unknown", executionObservation: { state: "unknown" } });
    expect(publicAgentRunObservation("running", { executionObservation: { ...current, lastObservedAt: null } }, now))
      .toMatchObject({ activity: "outcome_unknown", executionObservation: { currentStatus: null } });
    for (const status of ["waiting_for_approval", "waiting_for_user_input"] as const) {
      expect(publicAgentRunObservation(status, {
        executionObservation: { ...current, recordedStatus: status, currentStatus: status }
      }, now).activity).toBe(status);
    }
    const probe = {
      ...current, state: "unknown", currentStatus: null, lastObservedAt: "2026-12-20T11:00:00Z",
      connection: "unresponsive", reason: "turn_probe_timeout", reasonAt: at
    } as const;
    expect(publicAgentRunObservation("running", { executionObservation: probe }, now).activity).toBe("communication_failed");
    expect(publicAgentRunObservation("running", { executionObservation: probe }, new Date(Date.parse(at) + 95_000)))
      .toMatchObject({ activity: "outcome_unknown", executionObservation: { reason: probe.reason, connection: "unknown" } });
    expect(publicAgentRunObservation("running", { executionObservation: current, communicationFailureAt: now.toISOString() }, now))
      .toMatchObject({ activity: "communication_failed", executionObservation: { state: "unknown", currentStatus: null } });
    expect(publicAgentRunObservation("unknown_after_app_server_exit", {}, now).activity).toBe("outcome_unknown");
    expect(publicAgentRunObservation("unknown", {
      executionObservation: { ...current, currentStatus: "unknown" }
    }, now)).toMatchObject({ activity: "outcome_unknown", executionObservation: { state: "unknown" } });
    expect(publicAgentRunObservation("completed", {
      executionObservation: { state: "terminal", currentStatus: "completed" },
      reconciliationState: { trustedTerminal: false }
    }, now).activity).toBe("outcome_unknown");
    expect(publicAgentRunObservation("failed", {
      executionObservation: { ...current, state: "terminal", currentStatus: "failed", recordedStatus: "failed",
        process: { state: "exited", exitCode: 1, exitedAt: at } }
    }, now)).toMatchObject({ activity: "process_exited", executionObservation: { process: { exitCode: 1 } } });
    expect(publicAgentRunObservation("completed", {
      executionObservation: { ...current, state: "terminal", currentStatus: "completed", recordedStatus: "completed" },
      reconciliationState: { trustedTerminal: true, terminalEvidenceSource: "turn_completed", terminalEventAt: at }
    }, new Date(Date.parse(at) + 300_000))).toMatchObject({
      activity: "settled", executionObservation: { state: "terminal", currentStatus: "completed", process: { state: "unknown" } }
    });
  });

  test("wakes detail and list waits on new observations, then expires stale activity despite a new state write", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
    const store = new ControlPlaneStateStore(root);
    const input = { repo_id: "fixture", run_id: runId };
    const observation = { executionObservation: current, interruptState: { requestedAt: at } };
    await store.create({
      ...input, provider: "codex_app_server", operation_id: metadata.operationId,
      project_id: metadata.projectId, last_external_status: "running", observation
    });
    let now = new Date(at);
    const service = new AgentRunsService(root, new PathSandbox(root), {
      now: () => now, sleep: async () => { throw new Error("a snapshot change must wake the wait"); }
    });
    const detail = await service.read(input);
    const list = await service.read({ repo_id: "fixture" });
    expect(list.runs?.[0]?.control_plane).toEqual({ ...observation, activity: "executing_tool" });
    await store.update({ ...input, observation: {
      ...observation, interruptState: { requestedAt: at, acknowledgedAt: at }
    } });
    const updated = await service.read({ ...input, wait_after_revision: detail.revision });
    expect(updated.run?.control_plane?.interruptState?.acknowledgedAt).toBe(at);
    expect((await service.read({ repo_id: "fixture", wait_after_revision: list.revision })).revision).not.toBe(list.revision);
    now = new Date(Date.parse(at) + 90_001);
    const stale = await service.read({ ...input, wait_after_revision: updated.revision });
    expect(stale.run?.control_plane).toMatchObject({
      activity: "outcome_unknown", executionObservation: { state: "unknown", currentStatus: null }
    });
    expect(stale.revision).toBeGreaterThan(updated.revision!);
    expect((await store.read(input.repo_id, runId))?.observation?.executionObservation).toEqual(current);
  });

  test("accepts older Plane replies but rejects invalid timestamps and arbitrary diagnostic text", () => {
    expect(controlPlaneObservation(ControlPlaneOperationResponseSchema.parse(metadata))).toEqual({});
    for (const field of [{ lastObservedAt: "yesterday" }, { method: "cat /tmp/private" }, { reason: "sk-secret" }]) {
      expect(ControlPlaneOperationResponseSchema.safeParse({
        ...metadata, executionObservation: { ...facts.executionObservation, ...field }
      }).success).toBe(false);
    }
  });
});
