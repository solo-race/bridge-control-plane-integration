import type { AgentRunSummary } from "../contracts/agent-runs.contract.js";
import type { AgentRunnerControlPlaneState } from "../delegation/artifact-contracts.js";
import { planeTerminalOutcome, TERMINAL_OPERATION_STATUSES } from "../runner/control-plane-contracts.js";

type Snapshot = NonNullable<AgentRunnerControlPlaneState["observation"]>;
type Status = AgentRunnerControlPlaneState["last_external_status"];
type PublicObservation = NonNullable<AgentRunSummary["control_plane"]>;

// Match Plane's probe interval plus three probe timeouts. A Bridge poll,
// supervisor heartbeat or state-file rewrite does not refresh this clock.
const FRESH_FOR_MS = 90_000;

function expired(snapshot: Snapshot, now: Date): boolean {
  const observation = snapshot.executionObservation;
  if (!observation || observation.process?.state === "exited") return false;
  const at = observation.state === "unknown" ? observation.reasonAt ?? observation.lastObservedAt : observation.lastObservedAt;
  const age = at ? now.getTime() - Date.parse(at) : NaN;
  return !Number.isFinite(age) || Math.abs(age) > FRESH_FOR_MS;
}

// Leave room between durable revisions for the read-time freshness change.
// Older artifacts without observations retain their lifecycle revision.
export function observationRevision(state: AgentRunnerControlPlaneState | undefined, now: Date): number {
  if (!state?.observation_revision || !state.observation) return 0;
  return 2 * state.observation_revision + Number(expired(state.observation, now));
}

export function publicAgentRunObservation(status: Status, snapshot: Snapshot, now: Date): PublicObservation {
  const observed = snapshot.executionObservation;
  const stale = expired(snapshot, now);
  const exited = observed?.process?.state === "exited";
  const disconnected = observed?.connection === "disconnected" || observed?.connection === "unresponsive";
  const failed = !!snapshot.communicationFailureAt || (!stale && disconnected);
  const terminal = status !== null && TERMINAL_OPERATION_STATUSES.has(status);
  const settled = terminal && planeTerminalOutcome(status, snapshot.reconciliationState?.trustedTerminal) !== "unknown";
  const current = observed?.state === "current" && observed.currentStatus !== null
    && (observed.currentStatus === undefined || observed.currentStatus === status)
    && !stale && !failed && !exited && !terminal;
  const result: PublicObservation = { ...snapshot, activity: "outcome_unknown" };
  if (observed) {
    const demote = observed.state === "current" && !current;
    result.executionObservation = {
      ...observed,
      ...(demote ? {
        state: "unknown",
        reason: observed.reason ?? (stale ? "observation_stale" : "outcome_unknown")
      } : {}),
      ...(!current && observed.state !== "terminal" ? { currentStatus: null } : {}),
      ...(!exited && (stale || snapshot.communicationFailureAt) ? {
        process: { state: "unknown" }, connection: "unknown"
      } : {})
    };
  }
  // Pi can record a failed operation and a confirmed process exit together.
  // The operation status is still available independently of the process fact.
  if (exited) result.activity = "process_exited";
  else if (settled) result.activity = "settled";
  else if (failed) result.activity = "communication_failed";
  else if (observed?.state === "not_started" || (!observed && status === "queued" && snapshot.queueState?.queueStatus === "queued")) {
    result.activity = "not_started";
  } else if (current) {
    const stage = status === "waiting_for_approval" || status === "waiting_for_user_input" ? status : observed.stage;
    switch (stage) {
      case "waiting_for_model":
      case "generating":
      case "executing_tool":
      case "background":
      case "waiting_for_approval":
      case "waiting_for_user_input":
      case "settling":
        result.activity = stage;
        break;
      default:
        result.activity = "active";
    }
  }
  return result;
}
