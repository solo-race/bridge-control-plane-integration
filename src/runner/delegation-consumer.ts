import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { open } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  AgentRunnerLockSchema,
  DEFAULT_AGENT_RUNNER_MAX_RUNTIME_MS,
  type AgentRunnerLock,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import {
  DelegationRunStore,
  type DelegationRunRecord
} from "../delegation/run-store.js";
import { assertSafeRunDirectory } from "../delegation/safe-artifact.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { RootRegistry } from "../services/root-registry.js";
import { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";

export type DelegationRunSelectionInput = {
  repoId: string;
  runId: string;
};

export type EligibleDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  existingStatus?: AgentRunnerStatus;
};

export type ClaimedDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
};

export type SubmittedDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  status: AgentRunnerStatus;
  operation: ControlPlaneOperation;
};

export type DelegationPollStopReason =
  | "completed_observed"
  | "awaiting_input"
  | "failed"
  | "canceled"
  | "poll_not_recommended"
  | "runtime_budget_exhausted";

export type PolledDelegationRun = SubmittedDelegationRun & {
  stopReason: DelegationPollStopReason;
  observations: number;
};

export type DelegationConsumerControlPlaneOptions = {
  executablePath: string;
  callTimeoutMs?: number;
};

export type DelegationConsumerOptions = {
  registry: RootRegistry;
  controlPlane?: DelegationConsumerControlPlaneOptions;
};

const TERMINAL_STATUSES = new Set<AgentRunnerStatus["status"]>([
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

type DelegationV3RunRecord = DelegationRunRecord & {
  manifest: DelegationRunManifestV3;
};

type SubmittedOperationBinding = {
  operationId: string;
  clientRequestId: string;
  projectId: string;
  completionRecorded: boolean;
};

type SubmittedObservationContext = {
  binding: SubmittedOperationBinding;
  selected: EligibleDelegationRun;
  status: AgentRunnerStatus;
  controlPlane: DelegationConsumerControlPlaneOptions;
};

type MappedObservation = {
  observed: SubmittedDelegationRun;
  stopReason?: Exclude<DelegationPollStopReason, "poll_not_recommended" | "runtime_budget_exhausted">;
};

export class DelegationConsumer {
  private readonly registry: RootRegistry;
  private readonly controlPlane: DelegationConsumerOptions["controlPlane"];
  private readonly ownedRunKeys = new Set<string>();
  private readonly submittedOperationBindings = new Map<string, SubmittedOperationBinding>();

  constructor(options: DelegationConsumerOptions) {
    this.registry = options.registry;
    this.controlPlane = options.controlPlane;
  }

  async claim(input: DelegationRunSelectionInput): Promise<ClaimedDelegationRun> {
    const selected = await this.select(input);
    const existingStatus = selected.existingStatus;
    if (existingStatus !== undefined && existingStatus.status !== "pending") {
      throw lockActive(
        "existing_active_state",
        "Delegation run already has an active runner state."
      );
    }

    const timestamp = new Date().toISOString();
    const lockHostname = hostname();
    const lock = AgentRunnerLockSchema.parse({
      schema_version: 1,
      repo_id: selected.repoId,
      run_id: selected.runId,
      owner_id: `gpt-repo-runner:${process.pid}:${lockHostname}`.slice(0, 128),
      lease_token: randomUUID(),
      pid: process.pid,
      hostname: lockHostname,
      acquired_at: timestamp,
      updated_at: timestamp
    });
    const store = new DelegationRunStore(selected.root);
    await assertSafeRunDirectory(selected.root, selected.run.run_dir);
    await createExclusiveLock(join(selected.root, selected.run.lock_path), lock);

    const status = await store.writeStatus(buildClaimedStatus(selected, existingStatus, timestamp));
    await store.appendEvent({
      repo_id: selected.repoId,
      run_id: selected.runId,
      event_type: "claimed",
      timestamp
    });
    this.ownedRunKeys.add(ownershipKey(selected.repoId, selected.runId));

    return {
      repoId: selected.repoId,
      runId: selected.runId,
      root: selected.root,
      run: selected.run,
      status
    };
  }

  async submitClaimed(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    if (!this.ownedRunKeys.has(ownershipKey(input.repoId, input.runId))) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.select(input);
    const existingStatus = selected.existingStatus;
    if (existingStatus === undefined || existingStatus.status !== "claimed") {
      throw lockActive("existing_active_state", "Delegation run is not in the claimed state.");
    }
    const controlPlane = this.controlPlane;
    if (controlPlane === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Codex control-plane executable is not configured.",
        { diagnostics: { category: "configuration" } }
      );
    }

    const adapter = new CodexControlPlaneAdapter({
      executablePath: controlPlane.executablePath,
      repository: { repoId: selected.repoId, root: selected.root },
      ...(controlPlane.callTimeoutMs === undefined ? {} : { callTimeoutMs: controlPlane.callTimeoutMs })
    });
    try {
      await adapter.connect();
      const health = await adapter.health();
      if (health.overallStatus !== "healthy") {
        throw controlPlaneCallFailed("health", "Codex control plane is not healthy.");
      }

      const preflight = await adapter.preflight();
      if (!preflight.ok || !["ok", "ready", "warning"].includes(preflight.status)) {
        throw controlPlaneCallFailed("preflight", "Codex control-plane repository preflight is not ready.");
      }

      const operation = await adapter.submit(selected.runId);
      if (operation.projectId === null || operation.projectId !== preflight.projectId) {
        throw controlPlaneResponseInvalid("project_identity");
      }

      const timestamp = new Date().toISOString();
      const store = new DelegationRunStore(selected.root);
      const status = await store.writeStatus(buildRunningStatus(existingStatus, timestamp));
      await store.appendEvent({
        repo_id: selected.repoId,
        run_id: selected.runId,
        event_type: "started",
        timestamp
      });
      this.submittedOperationBindings.set(ownershipKey(selected.repoId, selected.runId), {
        operationId: operation.operationId,
        clientRequestId: operation.clientRequestId,
        projectId: operation.projectId,
        completionRecorded: false
      });

      return {
        repoId: selected.repoId,
        runId: selected.runId,
        root: selected.root,
        run: selected.run,
        status,
        operation
      };
    } finally {
      await adapter.close();
    }
  }

  async observeSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    try {
      await connectHealthyAdapter(adapter);
      const operation = await readBoundOperation(adapter, context.binding);
      return buildSubmittedObservation(context.selected, context.status, operation);
    } finally {
      await adapter.close();
    }
  }

  async observeAndMapSubmitted(input: DelegationRunSelectionInput): Promise<SubmittedDelegationRun> {
    const observed = await this.observeSubmitted(input);
    return (await this.mapObservedOperation(observed)).observed;
  }

  async pollSubmitted(input: DelegationRunSelectionInput): Promise<PolledDelegationRun> {
    const pollStartedAt = Date.now();
    const context = await this.resolveSubmittedObservation(input);
    const adapter = this.createAdapter(context);
    let observations = 0;
    const maxRuntimeMs = context.selected.run.runner.max_runtime_ms ?? DEFAULT_AGENT_RUNNER_MAX_RUNTIME_MS;
    const startedAt = parseTimestamp(context.status.started_at) ?? pollStartedAt;
    let status = context.status;
    let operation: ControlPlaneOperation;

    try {
      await connectHealthyAdapter(adapter);
      operation = await readBoundOperation(adapter, context.binding);
      observations += 1;

      let mapped = await this.mapObservedOperation(
        buildSubmittedObservation(context.selected, status, operation)
      );
      let observed = mapped.observed;
      status = observed.status;

      if (mapped.stopReason !== undefined) {
        return { ...observed, stopReason: mapped.stopReason, observations };
      }

      while (true) {
        if (!operation.pollRecommended) {
          return { ...observed, stopReason: "poll_not_recommended", observations };
        }

        const remainingMs = maxRuntimeMs - Math.max(0, Date.now() - startedAt);
        if (remainingMs <= 0) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }

        const delayMs = operation.recommendedPollAfterSeconds * 1_000;
        if (delayMs >= remainingMs) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }
        if (delayMs > 0) {
          await delay(delayMs);
        }
        const remainingAfterDelayMs = maxRuntimeMs - Math.max(0, Date.now() - startedAt);
        if (remainingAfterDelayMs <= 0) {
          return { ...observed, stopReason: "runtime_budget_exhausted", observations };
        }

        operation = await readBoundOperation(adapter, context.binding);
        observations += 1;
        mapped = await this.mapObservedOperation(
          buildSubmittedObservation(context.selected, status, operation)
        );
        observed = mapped.observed;
        status = observed.status;
        if (mapped.stopReason !== undefined) {
          return { ...observed, stopReason: mapped.stopReason, observations };
        }
      }
    } finally {
      await adapter.close();
    }
  }

  private async resolveSubmittedObservation(
    input: DelegationRunSelectionInput
  ): Promise<SubmittedObservationContext> {
    const key = ownershipKey(input.repoId, input.runId);
    if (!this.ownedRunKeys.has(key)) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }
    const binding = this.submittedOperationBindings.get(key);
    if (binding === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_NOT_FOUND",
        "No in-memory control-plane operation is bound to the Delegation run.",
        { diagnostics: { category: "operation_binding" } }
      );
    }

    const selected = await this.select(input);
    const status = selected.existingStatus;
    if (status === undefined || status.status !== "running") {
      throw lockActive("existing_active_state", "Delegation run is not in the running state.");
    }
    const controlPlane = this.controlPlane;
    if (controlPlane === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Codex control-plane executable is not configured.",
        { diagnostics: { category: "configuration" } }
      );
    }

    return { binding, selected, status, controlPlane };
  }

  private createAdapter(context: SubmittedObservationContext): CodexControlPlaneAdapter {
    return new CodexControlPlaneAdapter({
      executablePath: context.controlPlane.executablePath,
      repository: { repoId: context.selected.repoId, root: context.selected.root },
      ...(context.controlPlane.callTimeoutMs === undefined
        ? {}
        : { callTimeoutMs: context.controlPlane.callTimeoutMs })
    });
  }

  private async mapObservedOperation(observed: SubmittedDelegationRun): Promise<MappedObservation> {
    switch (observed.operation.status) {
      case "queued":
      case "starting_app_server":
      case "starting_thread":
      case "starting_review":
      case "starting_turn":
      case "accepted":
      case "started":
      case "running":
      case "first_message_received":
        return { observed };
      case "waiting_for_approval":
      case "waiting_for_user_input":
        return {
          observed: await this.mapObservedLifecycle(observed, "awaiting_input", "input_requested"),
          stopReason: "awaiting_input"
        };
      case "failed":
      case "aborted":
      case "interrupted":
      case "orphaned":
      case "unknown_after_app_server_exit":
        return {
          observed: await this.mapObservedLifecycle(observed, "failed", "failed"),
          stopReason: "failed"
        };
      case "cancelled":
      case "canceled":
        return {
          observed: await this.mapObservedLifecycle(observed, "canceled", "canceled"),
          stopReason: "canceled"
        };
      case "completed": {
        const binding = this.submittedOperationBindings.get(ownershipKey(observed.repoId, observed.runId))!;
        if (binding.completionRecorded) {
          return { observed, stopReason: "completed_observed" };
        }
        const timestamp = new Date().toISOString();
        const store = new DelegationRunStore(observed.root);
        await store.appendEvent({
          repo_id: observed.repoId,
          run_id: observed.runId,
          event_type: "adapter_event",
          timestamp,
          summary: controlPlaneStateSummary(observed.operation)
        });
        binding.completionRecorded = true;
        return { observed, stopReason: "completed_observed" };
      }
      default:
        throw controlPlaneOperationStatusInvalid();
    }
  }

  private async mapObservedLifecycle(
    observed: SubmittedDelegationRun,
    statusValue: "awaiting_input" | "failed" | "canceled",
    eventType: "input_requested" | "failed" | "canceled"
  ): Promise<SubmittedDelegationRun> {
    const timestamp = new Date().toISOString();
    const store = new DelegationRunStore(observed.root);
    const status = await store.writeStatus(buildObservedLifecycleStatus(observed.status, statusValue, timestamp));
    await store.appendEvent({
      repo_id: observed.repoId,
      run_id: observed.runId,
      event_type: eventType,
      timestamp,
      summary: controlPlaneStateSummary(observed.operation)
    });
    return { ...observed, status };
  }

  async select(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const repository = this.registry.get(input.repoId);
    const root = repository.root;
    const store = new DelegationRunStore(root);
    const run = await store.readRun(input.runId);

    assertEligibleRun(input, run);

    const existingStatus = await store.readStatus(input.runId);
    if (existingStatus !== undefined) {
      assertStatusBinding(input, run, existingStatus);
      if (TERMINAL_STATUSES.has(existingStatus.status)) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be selected because its existing runner status is terminal."
        );
      }
    }

    return {
      repoId: input.repoId,
      runId: input.runId,
      root,
      run,
      ...(existingStatus === undefined ? {} : { existingStatus })
    };
  }
}

function buildSubmittedObservation(
  selected: EligibleDelegationRun,
  status: AgentRunnerStatus,
  operation: ControlPlaneOperation
): SubmittedDelegationRun {
  return {
    repoId: selected.repoId,
    runId: selected.runId,
    root: selected.root,
    run: selected.run,
    status,
    operation
  };
}

async function connectHealthyAdapter(adapter: CodexControlPlaneAdapter): Promise<void> {
  await adapter.connect();
  const health = await adapter.health();
  if (health.overallStatus !== "healthy") {
    throw controlPlaneCallFailed("health", "Codex control plane is not healthy.");
  }
}

async function readBoundOperation(
  adapter: CodexControlPlaneAdapter,
  binding: SubmittedOperationBinding
): Promise<ControlPlaneOperation> {
  const operation = await adapter.getStatus(binding.operationId);
  if (
    operation.clientRequestId !== binding.clientRequestId
    || operation.operationType !== "start_chat"
    || operation.projectId === null
    || operation.projectId !== binding.projectId
  ) {
    throw controlPlaneOperationIdentityInvalid();
  }
  return operation;
}

function parseTimestamp(value: string | null): number | undefined {
  if (value === null) return undefined;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? timestamp : undefined;
}

async function delay(milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return;
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function assertEligibleRun(
  input: DelegationRunSelectionInput,
  run: DelegationRunRecord
): asserts run is DelegationV3RunRecord {
  if (run.repo_id !== input.repoId) {
    throw policyBlocked(
      "repository_identity_mismatch",
      "Delegation run repository identity does not match the requested repository."
    );
  }
  if (run.run_id !== input.runId) {
    throw policyBlocked("run_identity_mismatch", "Delegation run identity does not match the requested run.");
  }
  if (run.manifest.schema_version !== 3) {
    throw policyBlocked(
      "legacy_manifest",
      "Only Delegation v3 runs can be selected by the Codex app-server consumer."
    );
  }

  const requestedRunner = run.manifest.task.runner;
  if (requestedRunner.mode !== "queued") {
    throw policyBlocked(
      "manual_run",
      "Only queued Delegation runs can be selected by the Codex app-server consumer."
    );
  }
  if (requestedRunner.requested_runner !== "codex_app_server") {
    throw policyBlocked("unsupported_runner", "Delegation run requested runner is not codex_app_server.");
  }
  if (run.runner.mode !== "queued" || run.runner.requested_runner !== "codex_app_server") {
    throw policyBlocked(
      "unsupported_runner",
      "Delegation run runner metadata is not bound to codex_app_server queued execution."
    );
  }
}

function assertStatusBinding(
  input: DelegationRunSelectionInput,
  run: DelegationV3RunRecord,
  status: AgentRunnerStatus
): void {
  if (status.repo_id !== input.repoId || status.run_id !== input.runId || status.runner !== "codex_app_server") {
    throw policyBlocked(
      "status_identity_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
  if (
    status.manifest_version !== 3
    || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path
    || status.result_json_path !== run.result_json_path
    || status.legacy_result_path !== undefined
  ) {
    throw policyBlocked(
      "status_binding_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
}

function policyBlocked(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED", message, { diagnostics: { reason } });
}

function buildClaimedStatus(
  selected: EligibleDelegationRun,
  existingStatus: AgentRunnerStatus | undefined,
  timestamp: string
) {
  const baseStatus = existingStatus ?? {
    schema_version: 2 as const,
    manifest_version: 3 as const,
    review_requirement: selected.run.manifest.schema_version === 3
      ? selected.run.manifest.review_requirement
      : "technical_only" as const,
    repo_id: selected.repoId,
    run_id: selected.runId,
    runner: "codex_app_server" as const,
    status: "pending" as const,
    revision: 0,
    started_at: null,
    updated_at: timestamp,
    completed_at: null,
    prompt_path: selected.run.prompt_path,
    result_json_path: selected.run.result_json_path,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing" as const, profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped" as const, commit_sha: null },
    warnings: []
  };

  return {
    ...baseStatus,
    schema_version: 2 as const,
    manifest_version: 3 as const,
    review_requirement: selected.run.manifest.schema_version === 3
      ? selected.run.manifest.review_requirement
      : "technical_only" as const,
    repo_id: selected.repoId,
    run_id: selected.runId,
    runner: "codex_app_server" as const,
    status: "claimed" as const,
    revision: existingStatus === undefined ? 1 : existingStatus.revision + 1,
    started_at: existingStatus?.started_at ?? timestamp,
    updated_at: timestamp,
    completed_at: null,
    prompt_path: selected.run.prompt_path,
    result_json_path: selected.run.result_json_path
  };
}

async function createExclusiveLock(path: string, lock: AgentRunnerLock): Promise<void> {
  try {
    const handle = await open(
      path,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) {
        throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner lock artifact is unsafe.");
      }
      await handle.writeFile(`${JSON.stringify(lock)}\n`, "utf8");
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (hasErrorCode(error, "EEXIST") || hasErrorCode(error, "ELOOP")) {
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }
    throw error;
  }
}

function lockActive(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_ACTIVE", message, { diagnostics: { reason } });
}

function ownershipKey(repoId: string, runId: string): string {
  return JSON.stringify([repoId, runId]);
}

function buildRunningStatus(status: AgentRunnerStatus, timestamp: string) {
  return {
    ...status,
    status: "running" as const,
    revision: status.revision + 1,
    updated_at: timestamp,
    completed_at: null
  };
}

function buildObservedLifecycleStatus(
  status: AgentRunnerStatus,
  statusValue: "awaiting_input" | "failed" | "canceled",
  timestamp: string
) {
  return {
    ...status,
    status: statusValue,
    revision: status.revision + 1,
    updated_at: timestamp,
    completed_at: statusValue === "awaiting_input" ? null : timestamp
  };
}

function controlPlaneStateSummary(operation: ControlPlaneOperation): string {
  return `control_plane_status=${operation.status}`;
}

function controlPlaneCallFailed(category: "health" | "preflight", message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", message, {
    retryable: true,
    diagnostics: { category }
  });
}

function controlPlaneResponseInvalid(category: "project_identity"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a project identity that does not match preflight.",
    { diagnostics: { category } }
  );
}

function controlPlaneOperationIdentityInvalid(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an operation identity that does not match its bound submission.",
    { diagnostics: { category: "operation_identity" } }
  );
}

function controlPlaneOperationStatusInvalid(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an unsupported operation status.",
    { diagnostics: { category: "schema", field: "status" } }
  );
}

function hasErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && (error as { code?: unknown }).code === code
  );
}
