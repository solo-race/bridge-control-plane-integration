import type { ControlPlaneOperation } from "../runner/control-plane-contracts.js";
import type { RepoReaderErrorCode } from "../runtime/errors.js";

/**
 * Bounded degraded-recovery policy for the Delegation runner (Stage 7D).
 *
 * A broken, busy, or restarting control plane is never terminal evidence, so a
 * transient failure keeps the run non-terminal and retries it. It is also never
 * allowed to retry forever: every retry lives inside one bounded recovery
 * episode, recorded on the run's durable attempt artifact, and the episode is
 * the one thing a process restart cannot reset.
 *
 * The decision table this module implements, and that the consumer and the
 * daemon apply:
 *
 * - authoritative `completed` - the existing finalization path;
 * - confirmed upstream failure (`failed`, `aborted`, `cancelled`, `canceled`,
 *   or `interrupted` with a recorded stop intent) - the existing lifecycle
 *   mapping;
 * - `orphaned` / `unknown_after_app_server_exit` - the existing `failed`
 *   mapping with its explicit uncertainty, and the recovery episode is *kept*:
 *   the app-server died, which is exactly the condition an episode records, so
 *   a bounded window is not cleared as if the upstream had answered;
 * - anything transient inside the window - non-terminal, retried per backoff;
 * - window expired, no terminal evidence, binding retained - `failed` with
 *   `RUNNER_RECOVERY_EXHAUSTED`, binding and episode retained.
 *
 * Everything here is pure: bounds, backoff arithmetic, deadline arithmetic, and
 * the guidance allowlist. The injected clock lives in the callers.
 */

/** First retry delay after one transient failure: the backoff's first step. */
export const RECOVERY_BACKOFF_BASE_MS = 2_000;

/** Ceiling of the doubling per-attempt backoff. */
export const RECOVERY_BACKOFF_CAP_MS = 60_000;

/**
 * The bounded window one recovery episode may span, measured from its first
 * transient failure. It is persisted as an absolute instant on the attempt
 * artifact so a restart can neither extend nor reset it: an episode that
 * outlives this window without authoritative evidence is exhausted.
 */
export const RECOVERY_WINDOW_MS = 15 * 60_000;

/** Terminal bounded code for a recovery episode that expired without evidence. */
export const RUNNER_RECOVERY_EXHAUSTED = "RUNNER_RECOVERY_EXHAUSTED";

/**
 * Bounded warning code for upstream guidance the runner records but never
 * executes. It is a code only: the action itself stays upstream's word.
 */
export const RUNNER_RECOVERY_GUIDANCE_REJECTED = "RUNNER_RECOVERY_GUIDANCE_REJECTED";

/**
 * The exact failure shapes the runner retries inside the recovery window. Each
 * one describes a transport-level condition - a control-plane process that did
 * not answer, exited, or never started - so none of them is a statement about
 * the work itself. Everything else, and especially a malformed response or a
 * rejected request, stays a failure of this pass only.
 */
export const TRANSIENT_RECOVERY_CODES: Readonly<Partial<Record<RepoReaderErrorCode, true>>> = {
  RUNNER_CONTROL_PLANE_CALL_FAILED: true,
  RUNNER_CONTROL_PLANE_PROCESS_EXITED: true,
  RUNNER_CONTROL_PLANE_STARTUP_FAILED: true
};

/**
 * The rejected-request code is transient only as a bounded busy/retryable
 * shape. A malformed request is never retried: the runner would send the same
 * bounded request again and earn the same rejection.
 */
const RETRYABLE_REQUEST_CODE: RepoReaderErrorCode = "RUNNER_CONTROL_PLANE_INVALID_REQUEST";

/**
 * Upstream busy codes that make a rejected request a retryable condition rather
 * than a malformed one. Upstream reports the bounded reason through
 * `diagnostics.upstream_code`.
 */
const BUSY_UPSTREAM_CODES: Readonly<Partial<Record<string, true>>> = {
  CODEX_BUSY: true,
  CODEX_STATE_BUSY: true
};

/** Upstream's explicit "nothing to do" vocabulary; never an unknown action. */
export const NO_RECOMMENDED_ACTION = "none";

/**
 * The observation actions the runner recognizes as guidance. This table is the
 * single source of truth for the allowlist, and every entry is passive: the
 * runner paces itself by it and it never repairs, restarts, or cleans up
 * anything. The exported list below is derived from it, so the two cannot drift
 * apart.
 */
const OBSERVATION_GUIDANCE_ACTION_SET: Readonly<Partial<Record<string, true>>> = {
  observe_operation: true,
  poll_operation_status: true,
  poll_turn_status: true,
  wait_for_background_worker: true,
  wait_for_resource_lock: true,
  wait_for_worker_slot: true,
  read_final_report: true,
  inspect_diagnostics: true
};

/** The allowlist as ordered data, for callers that report or compare with it. */
export const OBSERVATION_GUIDANCE_ACTIONS: readonly string[] = Object.keys(OBSERVATION_GUIDANCE_ACTION_SET);

/** The bounded recovery fields of one runner attempt record. */
export type RecoveryEpisodeRecord = {
  recovery_attempts: number;
  recovery_deadline_at?: string | undefined;
  recovery_next_attempt_at?: string | undefined;
  recovery_last_code?: string | undefined;
};

/** The durable episode after one more transient failure. */
export type RecoveryEpisodeStep = {
  recovery_attempts: number;
  recovery_deadline_at: string;
  recovery_next_attempt_at: string;
  recovery_last_code: string;
};

/** The bounded evidence one failed control-plane exchange carries. */
export type RecoveryFailureEvidence = {
  code: RepoReaderErrorCode;
  retryable: boolean;
  diagnostics?: Record<string, unknown> | undefined;
};

/** One classified guidance action: recognized observation actions only. */
export type GuidanceDescription = {
  action: string;
  recognized: boolean;
};

/** Longest bounded code the attempt artifact may carry. */
const MAX_CODE_LENGTH = 200;

/**
 * The bounded transient shape of one control-plane failure, or `undefined` when
 * the failure is not retryable inside the recovery window.
 *
 * The three transport codes are transient by construction and the error object
 * cannot narrow them; `retryable` and the busy upstream code can only widen the
 * set, by promoting a rejected request whose upstream reason was a bounded busy
 * condition. A code-only caller (the daemon, which sees no error object) uses
 * {@link isTransientRecoveryCode} and therefore never promotes a rejected
 * request.
 */
export function transientRecoveryCode(evidence: RecoveryFailureEvidence): RepoReaderErrorCode | undefined {
  if (evidence.code === RETRYABLE_REQUEST_CODE) {
    const upstreamCode = evidence.diagnostics?.upstream_code;
    const busy = typeof upstreamCode === "string" && BUSY_UPSTREAM_CODES[upstreamCode] === true;
    return evidence.retryable === true || busy ? evidence.code : undefined;
  }
  return TRANSIENT_RECOVERY_CODES[evidence.code] === true ? evidence.code : undefined;
}

/**
 * Code-only classification, for callers that hold just a bounded code. A
 * rejected request is not in the set: without its upstream reason it cannot be
 * told apart from a malformed one.
 */
export function isTransientRecoveryCode(code: RepoReaderErrorCode): boolean {
  return TRANSIENT_RECOVERY_CODES[code] === true;
}

/**
 * Delay before the attempt that follows `attempts` recorded transient failures:
 * a doubling backoff from {@link RECOVERY_BACKOFF_BASE_MS}, capped at
 * {@link RECOVERY_BACKOFF_CAP_MS}.
 */
export function nextAttemptDelayMs(attempts: number): number {
  // A count that is not a number cannot describe an episode: it backs off
  // maximally instead of scheduling an eager retry.
  if (!Number.isFinite(attempts)) return RECOVERY_BACKOFF_CAP_MS;
  if (attempts < 1) return RECOVERY_BACKOFF_BASE_MS;
  // The cap dominates well before this exponent, so clamping it keeps the
  // exponentiation in exact integer range for any recorded count.
  const exponent = Math.min(Math.trunc(attempts) - 1, 32);
  return Math.min(RECOVERY_BACKOFF_BASE_MS * 2 ** exponent, RECOVERY_BACKOFF_CAP_MS);
}

/**
 * The durable episode after one more transient failure. The deadline is taken
 * from the record whenever it exists, so only the episode's first failure can
 * set it and later failures can never move it.
 */
export function advanceRecoveryEpisode(
  record: RecoveryEpisodeRecord,
  options: { now: Date; code: string }
): RecoveryEpisodeStep {
  const recorded = Number.isFinite(record.recovery_attempts) ? Math.max(0, Math.trunc(record.recovery_attempts)) : 0;
  const attempts = recorded + 1;
  const nowMs = options.now.getTime();
  return {
    recovery_attempts: attempts,
    recovery_deadline_at: record.recovery_deadline_at ?? new Date(nowMs + RECOVERY_WINDOW_MS).toISOString(),
    recovery_next_attempt_at: new Date(nowMs + nextAttemptDelayMs(attempts)).toISOString(),
    recovery_last_code: options.code.length > MAX_CODE_LENGTH ? options.code.slice(0, MAX_CODE_LENGTH) : options.code
  };
}

/**
 * Whether the bounded recovery window has run out. Only a recorded, parseable
 * deadline can expire: an episode without one (or with an unreadable one) is
 * never treated as exhausted.
 */
export function isRecoveryExpired(record: RecoveryEpisodeRecord, now: Date | number): boolean {
  const remainingMs = compareInstant(record.recovery_deadline_at, now);
  return remainingMs !== undefined && remainingMs <= 0;
}

/**
 * Whether the next recovery attempt is still in the future, so this pass must
 * not launch anything for the run.
 */
export function isRecoveryDeferred(record: RecoveryEpisodeRecord, now: Date | number): boolean {
  const remainingMs = compareInstant(record.recovery_next_attempt_at, now);
  return remainingMs !== undefined && remainingMs > 0;
}

/**
 * Classify an upstream guidance action. `recognized` is true only for the
 * passive observation actions the runner may pace itself by; every other action
 * - `repair_*`, `restart_*`, `mark_orphaned_after_exit`,
 * `cleanup_prompt_submissions`, and anything unforeseen - is recorded as
 * unrecognized and is never executed.
 */
export function describeGuidance(action: string): GuidanceDescription {
  return { action, recognized: OBSERVATION_GUIDANCE_ACTION_SET[action] === true };
}

/**
 * Whether a guidance action must be reported as rejected. Upstream's explicit
 * "nothing recommended" answer is not an unknown action, so it is silent.
 */
export function isRejectedGuidanceAction(action: string | undefined): boolean {
  if (action === undefined || action === NO_RECOMMENDED_ACTION) return false;
  return !describeGuidance(action).recognized;
}

/**
 * Whether a successfully observed upstream status ends the recovery episode.
 * Every answer but the app-server's own death is proof that the control plane
 * is reachable again, so the episode - and with it the deadline that could
 * exhaust the run - is over. `orphaned` and `unknown_after_app_server_exit` are
 * that death, which is the condition an episode exists to record: they are
 * mapped to their own terminal, and the bounded window stays as evidence.
 */
export function observationEndsRecoveryEpisode(status: ControlPlaneOperation["status"]): boolean {
  return status !== "orphaned" && status !== "unknown_after_app_server_exit";
}

function compareInstant(recordedAt: string | undefined, now: Date | number): number | undefined {
  if (recordedAt === undefined) return undefined;
  const recordedMs = Date.parse(recordedAt);
  const nowMs = now instanceof Date ? now.getTime() : now;
  if (!Number.isFinite(recordedMs) || !Number.isFinite(nowMs)) return undefined;
  return recordedMs - nowMs;
}
