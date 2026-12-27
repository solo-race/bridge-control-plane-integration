import { hostname } from "node:os";
import { isDeepStrictEqual } from "node:util";
import {
  TERMINAL_RUNNER_STATUSES,
  type AgentRunnerControlPlaneState,
  type AgentRunnerStatus
} from "../delegation/artifact-contracts.js";
import { DelegationAttemptStore } from "../delegation/attempt-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { accrueAttemptRuntime, attemptRuntimeChargeMs, CHARGEABLE_RUNTIME_STATUSES } from "../delegation/runtime-accounting.js";
import { RunnerLockStore, type RunnerLockOwnership } from "../delegation/runner-lock-store.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { RootRegistry } from "../services/root-registry.js";
import { AgentRunRuntimeReader } from "../services/agent-run-runtime-reader.js";
import { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import {
  matchesSubmissionMode,
  runnerFor,
  statusBindingMismatch,
  type OperationBinding
} from "./delegation-binding.js";
import { controlPlaneObservation, type ControlPlaneOperation } from "./control-plane-contracts.js";
import type {
  DelegationRunSelectionInput,
  EligibleDelegationRun,
  DelegationConsumerControlPlaneOptions,
  DelegationConsumerOptions
} from "./delegation-consumer-types.js";
import { readBoundOperation, controlPlaneOperationIdentityInvalid } from "./delegation-observation.js";

type DelegationV3RunRecord = DelegationRunRecord & {
  manifest: DelegationRunManifestV3;
};

export type SubmittedOperationBinding = OperationBinding & {
  completionRecorded: boolean;
};

type SubmittedObservationContext = {
  binding: SubmittedOperationBinding;
  selected: EligibleDelegationRun;
  status: AgentRunnerStatus;
  controlPlane: DelegationConsumerControlPlaneOptions;
};

export class ConsumerSession {
  readonly registry: RootRegistry;
  private readonly controlPlane: DelegationConsumerOptions["controlPlane"];
  readonly now: () => Date;
  private readonly ownedRunLeases = new Map<string, RunnerLockOwnership>();
  private readonly submittedOperationBindings = new Map<string, SubmittedOperationBinding>();

  constructor(options: DelegationConsumerOptions) {
    this.registry = options.registry;
    this.controlPlane = options.controlPlane;
    this.now = options.now ?? (() => new Date());
  }

  /**
   * Acquire the run lease before reading mutable status for the explicit
   * single-run entrypoint. The returned status is authoritative for this
   * ownership interval and may safely drive the next action.
   */
  async selectOwnedForSingleRun(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const selected = await this.selectStatic(input);
    const hadLease = this.hasOwnedLease(selected);
    let acquiredLease = false;
    try {
      acquiredLease = await this.ensureRecoveryLease(selected);
      return await this.readSelectedStatus(selected, true);
    } catch (error) {
      if (acquiredLease && !hadLease) await this.releaseLeaseQuietly(selected);
      throw error;
    }
  }

  /** Release only the lease owned by this consumer for the selected run. */
  async releaseOwned(input: DelegationRunSelectionInput): Promise<void> {
    const key = ownershipKey(input.repoId, input.runId);
    this.submittedOperationBindings.delete(key);
    const lease = this.ownedRunLeases.get(key);
    if (lease === undefined) return;
    this.ownedRunLeases.delete(key);
    const repository = this.registry.get(input.repoId);
    await new RunnerLockStore(repository.root).release(lease);
  }

  /** Release all leases held by this consumer at a bounded invocation end. */
  async close(): Promise<void> {
    this.submittedOperationBindings.clear();
    let firstError: unknown;
    for (const [key, lease] of [...this.ownedRunLeases.entries()]) {
      this.ownedRunLeases.delete(key);
      try {
        const repository = this.registry.get(lease.repo_id);
        await new RunnerLockStore(repository.root).release(lease);
      } catch (error) {
        // A stale-owner handoff or another compliant release may have already
        // replaced this lease. Never attempt cleanup by path and do not mask a
        // benign ownership-loss condition.
        if (!isRunnerLockLost(error) && firstError === undefined) firstError = error;
      }
    }
    if (firstError !== undefined) throw firstError;
  }

  async ensureRecoveryLease(selected: EligibleDelegationRun): Promise<boolean> {
    const key = ownershipKey(selected.repoId, selected.runId);
    const existing = this.ownedRunLeases.get(key);
    const store = new RunnerLockStore(selected.root);
    if (existing !== undefined) {
      await this.refreshOwnedLease(selected);
      return false;
    }

    const lockHostname = hostname();
    const lease = await store.acquire({
      repo_id: selected.repoId,
      run_id: selected.runId,
      owner_id: `gpt-repo-runner:${process.pid}:${lockHostname}`.slice(0, 128),
      pid: process.pid,
      hostname: lockHostname
    });
    this.rememberLease(lease);
    return true;
  }

  private rememberLease(lease: RunnerLockOwnership): void {
    const key = ownershipKey(lease.repo_id, lease.run_id);
    this.ownedRunLeases.set(key, lease);
  }

  rememberBinding(repoId: string, runId: string, state: AgentRunnerControlPlaneState): void {
    const binding = bindingFromState(state);
    const key = ownershipKey(repoId, runId);
    const previous = this.submittedOperationBindings.get(key);
    this.submittedOperationBindings.set(key, {
      ...binding,
      completionRecorded: previous?.completionRecorded ?? false
    });
  }

  requireControlPlane(): DelegationConsumerControlPlaneOptions {
    const controlPlane = this.controlPlane;
    if (controlPlane === undefined) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Codex control-plane executable is not configured.",
        { diagnostics: { category: "configuration" } }
      );
    }
    return controlPlane;
  }

  async resolveSubmittedObservation(
    input: DelegationRunSelectionInput
  ): Promise<SubmittedObservationContext> {
    const key = ownershipKey(input.repoId, input.runId);
    if (!this.ownedRunLeases.has(key)) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }

    const selected = await this.select(input);
    const persisted = await new ControlPlaneStateStore(selected.root).read(selected.repoId, selected.runId);
    if (persisted !== undefined) assertSubmissionMode(selected, persisted);
    const binding = persisted === undefined || persisted.operation_id === null
      ? this.submittedOperationBindings.get(key)
      : bindingFromState(persisted);
    if (binding === undefined) {
      throw controlPlaneBindingMissing();
    }

    const status = selected.existingStatus;
    if (status === undefined || !["running", "awaiting_input"].includes(status.status)) {
      throw lockActive("existing_active_state", "Delegation run is not in the running state.");
    }
    const controlPlane = this.requireControlPlane();

    if (persisted !== undefined && persisted.operation_id !== null) {
      this.rememberBinding(selected.repoId, selected.runId, persisted);
    }
    return { binding, selected, status, controlPlane };
  }

  createAdapter(context: SubmittedObservationContext): CodexControlPlaneAdapter {
    return this.createAdapterFor(context.selected, context.controlPlane);
  }

  createAdapterFor(
    selected: EligibleDelegationRun,
    controlPlane: DelegationConsumerControlPlaneOptions
  ): CodexControlPlaneAdapter {
    return new CodexControlPlaneAdapter({
      executablePath: controlPlane.executablePath,
      runner: runnerFor(selected.run),
      repository: { repoId: selected.repoId, root: selected.root },
      ...(controlPlane.callTimeoutMs === undefined
        ? {}
        : { callTimeoutMs: controlPlane.callTimeoutMs })
    });
  }

  /** Attempt store bound to this consumer's clock: one clock for all budget math. */
  attemptsFor(root: string): DelegationAttemptStore {
    return new DelegationAttemptStore(root, this.now);
  }

  /** The budget reader the public status path uses; the daemon reuses it verbatim. */
  runtimeReaderFor(root: string, now = this.now): AgentRunRuntimeReader {
    return new AgentRunRuntimeReader(root, { now });
  }

  /**
   * Remaining runtime for one run, derived through the same reader as the
   * public status path so no second budget formula exists.
   */
  async remainingRuntimeMs(
    selected: EligibleDelegationRun,
    status: AgentRunnerStatus
  ): Promise<number | null> {
    const budget = await this.runtimeReaderFor(selected.root).read(selected.run, status, []);
    return budget.remaining_runtime_ms;
  }

  /** Charge through observation, not a delayed poll of a trusted terminal event. */
  async accrueRuntimeCharge(selected: EligibleDelegationRun, status: AgentRunnerStatus, terminalAt?: string | null): Promise<void> {
    if (CHARGEABLE_RUNTIME_STATUSES[status.status] !== true) return;
    const store = this.attemptsFor(selected.root);
    const attempt = await store.read(selected.repoId, selected.runId);
    if (attempt === undefined) return;

    const now = this.now();
    const end = terminalAt ? Date.parse(terminalAt) : NaN;
    const until = end >= Date.parse(attempt.started_at) && end < now.getTime() ? new Date(end) : now;
    // Cap accrual at what remained *before* this unpersisted interval. Use
    // the same instant for both reads so an offline gap never eats the cap.
    const budget = await this.runtimeReaderFor(selected.root, () => until).read(selected.run, status, []);
    const unchargedMs = attemptRuntimeChargeMs(attempt, until.getTime()) - attempt.runtime_active_ms;
    const remainingMs = budget.effective_max_runtime_ms === null
      ? null
      : Math.max(0, budget.effective_max_runtime_ms - (budget.active_runtime_ms - unchargedMs));
    await accrueAttemptRuntime(store, selected.repoId, selected.runId, { now: until, remainingMs });
  }

  async readAndCacheOperation(
    adapter: CodexControlPlaneAdapter,
    context: SubmittedObservationContext
  ): Promise<ControlPlaneOperation> {
    const operation = await readBoundOperation(adapter, context.binding);
    await this.cacheExternalStatus(context.selected, operation);
    return operation;
  }

  /** Record the identity-checked observation before local lifecycle or artifact processing. */
  async cacheExternalStatus(
    selected: EligibleDelegationRun,
    operation: ControlPlaneOperation,
    persisted?: AgentRunnerControlPlaneState
  ): Promise<AgentRunnerControlPlaneState | undefined> {
    const store = new ControlPlaneStateStore(selected.root);
    const current = persisted ?? await store.read(selected.repoId, selected.runId);
    if (current === undefined || current.operation_id !== operation.operationId) return;
    const observation = controlPlaneObservation(operation);
    // A tool call, new probe or interrupt can leave the lifecycle "running".
    if (current.project_id !== null && current.last_external_status === operation.status
      && isDeepStrictEqual(current.observation ?? {}, observation)) return current;
    await this.refreshOwnedLease(selected);
    return store.update(selected.repoId, selected.runId, {
      operation_id: operation.operationId,
      project_id: operation.projectId,
      last_external_status: operation.status,
      observation
    });
  }

  bindingFor(input: DelegationRunSelectionInput): SubmittedOperationBinding {
    return this.submittedOperationBindings.get(ownershipKey(input.repoId, input.runId))!;
  }

  async select(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const selected = await this.selectStatic(input);
    return this.readSelectedStatus(selected, false);
  }

  async selectStatic(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const repository = this.registry.get(input.repoId);
    const root = repository.root;
    const store = new DelegationRunStore(root);
    const run = await store.readRun(input.runId);

    assertEligibleRun(input, run);

    return {
      repoId: input.repoId,
      runId: input.runId,
      root,
      run
    };
  }

  async readSelectedStatus(
    selected: EligibleDelegationRun,
    allowTerminal: boolean
  ): Promise<EligibleDelegationRun> {
    const store = new DelegationRunStore(selected.root);
    const existingStatus = await store.readStatus(selected.runId);
    if (existingStatus !== undefined) {
      assertStatusBinding(
        { repoId: selected.repoId, runId: selected.runId },
        selected.run,
        existingStatus
      );
      if (TERMINAL_RUNNER_STATUSES.has(existingStatus.status) && !allowTerminal) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be selected because its existing runner status is terminal."
        );
      }
    }

    return {
      ...selected,
      ...(existingStatus === undefined ? {} : { existingStatus })
    };
  }

  hasOwnedLease(selected: DelegationRunSelectionInput): boolean {
    return this.ownedRunLeases.has(ownershipKey(selected.repoId, selected.runId));
  }

  async releaseLeaseQuietly(selected: EligibleDelegationRun): Promise<void> {
    try {
      await this.releaseOwned({ repoId: selected.repoId, runId: selected.runId });
    } catch {
      // Preserve the authoritative operation failure. The lease store still
      // enforces token-bound release and stale-owner recovery on the next run.
    }
  }

  async refreshOwnedLease(selected: EligibleDelegationRun): Promise<void> {
    const key = ownershipKey(selected.repoId, selected.runId);
    const existing = this.ownedRunLeases.get(key);
    if (existing === undefined) {
      throw lockActive("claim_not_owned", "Delegation run was not claimed by this consumer instance.");
    }
    const refreshed = await new RunnerLockStore(selected.root).refresh(existing);
    this.rememberLease(refreshed);
  }
}

export function bindingFromState(
  state: AgentRunnerControlPlaneState,
  projectIdOverride?: string
): SubmittedOperationBinding {
  const projectId = state.project_id ?? projectIdOverride;
  if (state.operation_id === null || projectId === undefined) {
    throw controlPlaneBindingMissing();
  }
  return {
    operationId: state.operation_id,
    clientRequestId: state.client_request_id,
    projectId,
    operationType: state.operation_type,
    ...(state.resume_thread_id === undefined ? {} : { resumeThreadId: state.resume_thread_id }),
    completionRecorded: false
  };
}

export function assertSubmissionMode(selected: EligibleDelegationRun, state: AgentRunnerControlPlaneState): void {
  if (!matchesSubmissionMode(selected.run, state)) {
    throw controlPlaneOperationIdentityInvalid();
  }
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
  if (requestedRunner.requested_runner !== "codex_app_server" && requestedRunner.requested_runner !== "pi_rpc") {
    throw policyBlocked("unsupported_runner", "Delegation run requested runner is not supported.");
  }
}

export function assertStatusBinding(
  input: DelegationRunSelectionInput,
  run: DelegationRunRecord,
  status: AgentRunnerStatus
): void {
  const mismatch = statusBindingMismatch(input, run, status);
  if (mismatch) {
    throw policyBlocked(mismatch, "Existing runner status is not bound to the selected Delegation v3 run.");
  }
}

export function policyBlocked(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED", message, { diagnostics: { reason } });
}

export function lockActive(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_ACTIVE", message, { diagnostics: { reason } });
}

export function controlPlaneBindingMissing(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_NOT_FOUND",
    "No durable control-plane operation is bound to the Delegation run.",
    { diagnostics: { category: "operation_binding" } }
  );
}

function ownershipKey(repoId: string, runId: string): string {
  return JSON.stringify([repoId, runId]);
}

function isRunnerLockLost(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_LOST";
}

export function isRunnerLockActive(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_ACTIVE";
}
