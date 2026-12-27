import { json_loads_dict, parse_iso, type Payload } from "./common.js";
import { append_actions, type ObservedAction } from "./execution_evidence.js";
import { OPERATION_STARTABLE_STATUSES, TURN_COMPLETION_OBSERVED_STATUSES } from "./statuses.js";

// Quiet turns are queried, never interrupted. If the owner goes away, readers
// stop presenting its last observation as current even without a new DB write.
export const PROBE_AFTER_MS = 60_000;
export const PROBE_TIMEOUT_MS = 10_000;
const FRESH_FOR_MS = PROBE_AFTER_MS + 3 * PROBE_TIMEOUT_MS;

export type ExecutionEvent =
  | { kind: "progress" | "probe"; stage?: string; method?: string; actions?: ObservedAction[] }
  | { kind: "unknown"; reason: string; connection?: "disconnected" | "unresponsive" | "unknown" | "connected" }
  | { kind: "exit"; reason: string; exitCode: number | null; signal: string | null };

// Codex owns this on the tracked turn (also shared by steers); Pi has one
// attempt per operation. Never mix lease/worker heartbeats into these clocks.
export function execution_json(row: Payload | null, event: ExecutionEvent, at: string): string {
  const previous = json_loads_dict(row?.execution_json);
  if (event.kind === "exit") return JSON.stringify({
    ...previous, reason: previous.reason ?? event.reason, reasonAt: previous.reasonAt ?? at,
    connection: "disconnected", process: { state: "exited", exitCode: event.exitCode, signal: event.signal, exitedAt: at },
  });
  if (event.kind === "unknown") return JSON.stringify({
    ...previous, reason: event.reason, reasonAt: at, connection: event.connection ?? "unknown",
    process: { state: event.connection && event.connection !== "unknown" ? "running" : "unknown" },
  });
  return JSON.stringify({
    evidence: append_actions(previous.evidence, event.actions, at),
    lastObservedAt: at, lastProgressAt: event.kind === "progress" ? at : previous.lastProgressAt,
    stage: event.stage ?? previous.stage ?? "waiting_for_model", method: event.method ?? event.kind,
    process: { state: "running" }, connection: "connected",
  });
}

export function execution_observation(row: Payload | null, status: string, terminalAt?: string | null): Payload {
  const record = json_loads_dict(row?.execution_json);
  const terminal = TURN_COMPLETION_OBSERVED_STATUSES.has(status);
  const starting = OPERATION_STARTABLE_STATUSES.has(status) && !record.reason && !record.lastObservedAt;
  const lost = status === "unknown_after_app_server_exit" || status === "orphaned";
  const observed = parse_iso(record.lastObservedAt);
  const stale = observed === null || Date.now() - observed > FRESH_FOR_MS;
  const reason = terminal || starting ? null : record.reason ?? (lost ? "outcome_unknown"
    : observed === null ? "no_runtime_observation" : stale ? "observation_stale" : null);
  const state = terminal ? "terminal" : starting ? "not_started" : reason ? "unknown" : "current";
  // A probe failure describes the handle at that instant, not forever.
  // A confirmed process exit, unlike a running observation, cannot go stale.
  const processAt = parse_iso(record.reasonAt) ?? observed;
  const outdated = record.process?.state !== "exited" && (processAt === null || Date.now() - processAt > FRESH_FOR_MS);
  // A snapshot may report a completion time earlier than its local receipt.
  const lastObservedAt = (parse_iso(terminalAt) ?? 0) > (observed ?? 0) ? terminalAt : record.lastObservedAt;
  return {
    state, recordedStatus: status, currentStatus: state === "unknown" || starting ? null : status,
    lastObservedAt: lastObservedAt ?? null,
    lastProgressAt: record.lastProgressAt ?? null, method: record.method ?? null,
    stage: terminal ? "settled" : status.startsWith("waiting_for_") ? status : record.stage ?? null,
    process: outdated ? { state: "unknown" } : record.process ?? { state: "unknown" },
    connection: outdated ? "unknown" : record.connection ?? "unknown",
    reason, reasonAt: reason ? record.reasonAt ?? null : null,
    recoveryAction: !reason ? null : lost ? "inspect_diagnostics" : "poll_operation_status",
  };
}
