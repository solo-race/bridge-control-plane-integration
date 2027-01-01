import { TERMINAL_RUNNER_STATUSES, type AgentRunnerEvent, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { CodexControlPlaneAdapter } from "./codex-control-plane-adapter.js";
import { matchesBoundOperation, type OperationBinding } from "./delegation-binding.js";
import type { ControlPlaneOperation } from "./control-plane-contracts.js";
import type { ConsumerSession } from "./delegation-session.js";
import type {
  DelegationRunSelectionInput,
  EligibleDelegationRun,
  SubmittedDelegationRun
} from "./delegation-consumer-types.js";

export type TerminalTransition = "completed" | "failed" | "interrupted" | "timed_out" | "unknown";

export { TERMINAL_OPERATION_STATUSES } from "./control-plane-contracts.js";

export function buildSubmittedObservation(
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

export async function connectHealthyAdapter(adapter: CodexControlPlaneAdapter): Promise<void> {
  await adapter.connect();
  if (adapter.runner === "pi_rpc") return;
  const health = await adapter.health();
  if (health.overallStatus === "broken") {
    throw controlPlaneCallFailed("health", "Codex control plane is not healthy.");
  }
}

export async function readBoundOperation(
  adapter: CodexControlPlaneAdapter,
  binding: OperationBinding
): Promise<ControlPlaneOperation> {
  const operation = await adapter.getStatus(binding.operationId);
  if (!matchesBoundOperation(operation, binding)) {
    throw controlPlaneOperationIdentityInvalid("codex_get_operation_status");
  }
  return operation;
}

export function buildObservedLifecycleStatus(
  status: AgentRunnerStatus,
  statusValue: TerminalTransition | "awaiting_input" | "running",
  timestamp: string
) {
  return {
    ...status,
    status: statusValue,
    revision: status.revision + 1,
    updated_at: timestamp,
    completed_at: TERMINAL_RUNNER_STATUSES.has(statusValue) ? timestamp : null
  };
}

export function controlPlaneStateSummary(operation: ControlPlaneOperation): string {
  const status = `control_plane_status=${operation.status}`;
  const rejection = operation.reconciliationState?.preTurnRejection;
  if (rejection) {
    const detail = rejection.code === "CODEX_PERMISSION_DENIED" ? rejection.field : rejection.method;
    return `${status}: ${rejection.code}${detail ? " " + detail : ""}`;
  }
  return operation.runner === "pi_rpc" && operation.status === "failed" && operation.lastError
    ? `${status}: ${operation.lastError}` : status;
}

export function controlPlaneCallFailed(category: "health" | "preflight", message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", message, {
    retryable: true,
    diagnostics: { category, tool: category === "health" ? "codex_health_summary" : "codex_preflight_project_run" }
  });
}

export function controlPlaneOperationIdentityInvalid(tool?: "codex_submit_task" | "codex_get_operation_status"): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned an operation identity that does not match its bound submission.",
    { diagnostics: { category: "operation_identity", tool } }
  );
}

/** A single lifecycle observation may be replayed, never recorded twice. */
export function lifecycleEventIndex(
  events: AgentRunnerEvent[],
  type: "input_received" | "input_requested" | "adapter_event",
  summary: string
): number {
  let match = -1;
  for (const [index, event] of events.entries()) {
    if (event.event_type !== type || event.summary !== summary) continue;
    if (match !== -1) {
      throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", `Duplicate ${type} lifecycle evidence was recorded.`, {
        diagnostics: { category: "lifecycle_evidence" }
      });
    }
    match = index;
  }
  return match;
}

export async function observeSubmitted(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput
): Promise<SubmittedDelegationRun> {
  return withSubmittedObservation(consumer, input, "read_only", async (observed) => observed);
}

/** Keep the adapter open until all work on this single observation has settled. */
export async function withSubmittedObservation<T>(
  consumer: ConsumerSession,
  input: DelegationRunSelectionInput,
  mode: "read_only" | "cache_status",
  handle: (observed: SubmittedDelegationRun, adapter: CodexControlPlaneAdapter) => Promise<T>
): Promise<T> {
  const context = await consumer.resolveSubmittedObservation(input, mode);
  const adapter = consumer.createAdapter(context);
  try {
    await connectHealthyAdapter(adapter);
    const operation = await readBoundOperation(adapter, context.binding);
    if (mode === "cache_status") await consumer.cacheExternalStatus(context.selected, operation);
    return await handle(buildSubmittedObservation(context.selected, context.status, operation), adapter);
  } finally {
    await adapter.close();
  }
}
