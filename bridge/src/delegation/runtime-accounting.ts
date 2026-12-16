import type { AgentRunnerAttempt } from "./artifact-contracts.js";
import type { DelegationAttemptStore } from "./attempt-store.js";

/**
 * Run statuses whose wall-clock intervals are charged to the attempt. Paused,
 * pending, and unknown intervals are never charged; claiming and running are.
 * Keyed by the runner's status vocabulary, which the metadata fallback widens.
 */
export const CHARGEABLE_RUNTIME_STATUSES: Readonly<Partial<Record<string, true>>> = {
  claimed: true,
  running: true
};

/**
 * Runtime charged to one attempt: the persisted accumulated charge plus the
 * interval since its last anchor. The anchor never precedes `started_at`, so
 * intervals before the attempt started are never charged, and an invalid
 * timestamp charges only what has already been persisted.
 *
 * The result is the same whether the caller observes an in-flight or a settled
 * attempt; the chargeable interval itself is decided by the caller's effective
 * run status.
 */
export function attemptRuntimeChargeMs(attempt: AgentRunnerAttempt, nowMs: number): number {
  const anchorMs = attemptAnchorMs(attempt);
  if (anchorMs === undefined || !Number.isFinite(nowMs)) return attempt.runtime_active_ms;
  return attempt.runtime_active_ms + Math.max(0, nowMs - anchorMs);
}

export type AccrueAttemptRuntimeOptions = {
  now: Date;
  remainingMs: number | null;
};

/**
 * Persist the runtime charged since the attempt's last anchor, capped by the
 * remaining budget. The caller decides chargeability from the run status (see
 * {@link CHARGEABLE_RUNTIME_STATUSES}); this helper only requires the attempt to
 * exist. The attempt is returned unchanged, without a write, when it is missing,
 * when nothing new is chargeable, or when the budget is exhausted — so repeated
 * accruals are idempotent and a long offline interval can never charge more than
 * what is left. Every other durable field, including the original `started_at`,
 * is preserved.
 */
export async function accrueAttemptRuntime(
  store: DelegationAttemptStore,
  repoId: string,
  runId: string,
  options: AccrueAttemptRuntimeOptions
): Promise<AgentRunnerAttempt | undefined> {
  const attempt = await store.read(repoId, runId);
  if (attempt === undefined) return undefined;

  const nowMs = options.now.getTime();
  const anchorMs = attemptAnchorMs(attempt);
  if (anchorMs === undefined || !Number.isFinite(nowMs)) return attempt;

  const elapsedMs = Math.max(0, nowMs - anchorMs);
  const deltaMs = options.remainingMs === null
    ? elapsedMs
    : Math.min(elapsedMs, Math.max(0, Math.trunc(options.remainingMs)));
  if (deltaMs === 0) return attempt;

  return store.write({
    ...attempt,
    runtime_active_ms: attempt.runtime_active_ms + deltaMs,
    runtime_active_at: options.now.toISOString()
  });
}

export type AttemptRuntimeAnchorOptions = {
  now: Date;
  /** Drop the accumulated charge: the caller moved it into a durable checkpoint. */
  absorbed?: boolean;
};

/**
 * Move the attempt's charge anchor to `now` without charging anything, so an
 * interval that must stay uncharged (time parked in `awaiting_input`) is never
 * added to the next accrual. `absorbed` additionally clears the accumulated
 * charge, which the caller has already moved into a checkpoint: the same
 * interval is then never counted in both places. Everything else, including the
 * original `started_at`, is preserved.
 *
 * The anchor never moves backwards: the requested instant is floored at the
 * anchor it replaces, so a clock that steps backwards across such a transition
 * cannot put the anchor inside an interval that was already charged - or
 * already moved into a checkpoint - and have the next accrual charge it a
 * second time. An invalid requested clock keeps the historical behavior and
 * throws from `toISOString()` exactly as before.
 */
export async function reanchorAttemptRuntime(
  store: DelegationAttemptStore,
  repoId: string,
  runId: string,
  options: AttemptRuntimeAnchorOptions
): Promise<AgentRunnerAttempt | undefined> {
  const attempt = await store.read(repoId, runId);
  if (attempt === undefined) return undefined;
  const requestedMs = options.now.getTime();
  const currentMs = attemptAnchorMs(attempt);
  const anchor = new Date(currentMs === undefined ? requestedMs : Math.max(currentMs, requestedMs)).toISOString();
  const runtimeActiveMs = options.absorbed === true ? 0 : attempt.runtime_active_ms;
  if (attempt.runtime_active_at === anchor && attempt.runtime_active_ms === runtimeActiveMs) return attempt;
  return store.write({
    ...attempt,
    runtime_active_ms: runtimeActiveMs,
    runtime_active_at: anchor
  });
}

/**
 * Anchor of the currently uncharged interval. The persisted anchor is capped by
 * `started_at` so a shifted or corrupt timestamp cannot re-charge the interval
 * before the attempt started.
 */
function attemptAnchorMs(attempt: AgentRunnerAttempt): number | undefined {
  const startedAtMs = Date.parse(attempt.started_at);
  if (!Number.isFinite(startedAtMs)) return undefined;
  if (attempt.runtime_active_at === undefined) return startedAtMs;
  const anchorMs = Date.parse(attempt.runtime_active_at);
  if (!Number.isFinite(anchorMs)) return undefined;
  return Math.max(startedAtMs, anchorMs);
}
