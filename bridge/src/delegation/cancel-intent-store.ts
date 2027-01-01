import { z } from "zod";
import { runDirectory } from "../services/codex-run-paths.js";
import { clockDate } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import {
  AgentRunnerRunIdSchema, BoundedControlPlaneIdentitySchema, BoundedControlPlaneRepositoryIdSchema,
  TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus
} from "./artifact-contracts.js";
import { withRunUpdateMutex } from "./control-plane-state-store.js";
import { DelegationRunStore } from "./run-store.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";

const MAX_CANCEL_INTENT_BYTES = 16 * 1024;

/**
 * Upstream interrupt attempts one stop intent may spend. The bound is durable
 * (see `recordInterruptAttempt`), so a restarted lease holder resumes the same
 * count instead of restarting the budget.
 */
export const MAX_INTERRUPT_ATTEMPTS = 3;

/**
 * Bounded diagnostic code for a stop intent whose interrupt attempts were spent
 * without an acknowledgement. It is a code, never free text or a path.
 */
export const CANCEL_UNRESOLVED_WARNING = "RUNNER_CANCEL_UNRESOLVED";

export const CancelIntentStateSchema = z.enum(["requested", "acked", "unresolved"]);
export const CancelIntentReasonSchema = z.enum(["cancel_requested", "runtime_budget_exhausted"]);

export type CancelIntentReason = z.infer<typeof CancelIntentReasonSchema>;

const CancelIntentRecordSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  state: CancelIntentStateSchema,
  reason: CancelIntentReasonSchema,
  requested_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime(),
  operation_id: BoundedControlPlaneIdentitySchema.nullable(),
  command_id: BoundedControlPlaneIdentitySchema.nullable(),
  // Automatic budget expiry sends at most one interrupt, even across restart.
  single_attempt: z.literal(true).optional(),
  // Delivered-attempt evidence. Both fields are defaulted so every artifact
  // written before they existed keeps parsing unchanged.
  interrupt_attempts: z.number().int().min(0).default(0),
  acknowledged_at: z.string().max(64).datetime().nullable().default(null)
}).strict().refine(
  (record) => Date.parse(record.updated_at) >= Date.parse(record.requested_at),
  "Cancel intent timestamps must not move backwards."
).refine(
  (record) => (record.state === "acked") === (record.acknowledged_at !== null && record.command_id !== null),
  "An acknowledged cancel intent carries exactly one command acknowledgement."
);

/**
 * Durable, content-free stop intent for one Delegation run.
 *
 * `state` records how far the intent has been taken: a local cancel writes
 * `requested` only, `acked` records the upstream command identity for a
 * delivered stop, and `unresolved` records that the bounded attempt budget was
 * spent without an acknowledgement. Both terminal states are evidence about
 * transport, never about the upstream turn: only an observed upstream terminal
 * status ends the run.
 */
export type CancelIntentRecord = z.infer<typeof CancelIntentRecordSchema>;
type StoredCancelIntent = { path: string; record: CancelIntentRecord };

type CancelIntentRequestInput = {
  repoId: string;
  runId: string;
  reason: CancelIntentReason;
  operationId?: string | null;
  singleAttempt?: true;
};

type CancelIntentAcknowledgementInput = {
  commandId: string;
};

export class CancellationAlreadyTerminal extends RepoReaderError {
  constructor(readonly status: AgentRunnerStatus["status"]) {
    super("RUNNER_POLICY_BLOCKED", "The run is already terminal.");
  }
}

/** Private, content-free cancel checkpoint for one Delegation run. */
export class CancelIntentStore {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  // Both the lease holder and a separate cancel CLI use this private marker.
  // Only the intent/status publication belongs here, never a Plane call.
  async withSubmissionDecision<T>(
    runId: string, decide: () => Promise<T>, authorizeWrite?: (path: string, bytes: number) => void
  ): Promise<T> {
    await assertSafeRunDirectory(this.root, runDirectory(runId));
    return withRunUpdateMutex(this.root, cancelIntentPath(runId) + ".tmp-lock", decide, { waitMs: 1_000, authorizeWrite });
  }

  async read(repoId: string, runId: string): Promise<CancelIntentRecord | undefined> {
    return (await this.readActive(repoId, runId))?.record;
  }

  private async readActive(repoId: string, runId: string): Promise<StoredCancelIntent | undefined> {
    validateRepoId(repoId);
    const path = cancelIntentPath(runId);
    const record = await this.readAt(repoId, runId, path);
    if (record === undefined) return undefined;
    if (record.single_attempt && record.state === "unresolved") {
      const manualPath = manualCancelIntentPath(runId);
      const manual = await this.readAt(repoId, runId, manualPath);
      if (manual !== undefined) return { path: manualPath, record: manual };
    }
    return { path, record };
  }

  private async readAt(repoId: string, runId: string, path: string): Promise<CancelIntentRecord | undefined> {
    const raw = await readSafeRunArtifact(this.root, path, MAX_CANCEL_INTENT_BYTES);
    if (raw === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw invalidCancelIntent("Cancel intent artifact is malformed.");
    }
    const record = parseRecord(value);
    if (record.repo_id !== repoId || record.run_id !== runId) {
      throw invalidCancelIntent("Cancel intent identity does not match the selected run.");
    }
    return record;
  }

  /**
   * Record stop intent for one run. The first request wins: an intent that
   * already exists is returned unchanged. An operator can record one new
   * manual intent after an unresolved automatic intent, without rewriting it.
   */
  async requestCancel(
    input: CancelIntentRequestInput,
    authorizeWrite?: (path: string, bytes: number) => void
  ): Promise<CancelIntentRecord> {
    validateRepoId(input.repoId);
    if (!CancelIntentReasonSchema.safeParse(input.reason).success) {
      throw invalidCancelIntent("Cancel intent reason is not part of the recorded vocabulary.");
    }
    const operationId = input.operationId ?? null;
    if (operationId !== null && !BoundedControlPlaneIdentitySchema.safeParse(operationId).success) {
      throw invalidCancelIntent("Cancel intent operation identity is invalid.");
    }
    const timestamp = clockDate(this.now, invalidCancelIntent).toISOString();
    const record = parseRecord({
      schema_version: 1,
      repo_id: input.repoId,
      run_id: input.runId,
      state: "requested",
      reason: input.reason,
      requested_at: timestamp,
      updated_at: timestamp,
      operation_id: operationId,
      command_id: null,
      ...(input.singleAttempt ? { single_attempt: true } : {}),
      interrupt_attempts: 0,
      acknowledged_at: null
    });
    // A manual retry may create a different private file. Apply the caller's
    // grant to the actual path and serialized bytes before either write.
    const bytes = Buffer.byteLength(JSON.stringify(record, null, 2)) + 1;
    const path = cancelIntentPath(record.run_id);
    authorizeWrite?.(path, bytes);
    return this.withSubmissionDecision(input.runId, async () => {
      const status = await new DelegationRunStore(this.root).readStatus(input.runId);
      if (status && TERMINAL_RUNNER_STATUSES.has(status.status)) throw new CancellationAlreadyTerminal(status.status);
      const existing = await this.createOrRead(record, path);
      if (input.reason !== "cancel_requested" || !existing.single_attempt || existing.state !== "unresolved") return existing;
      const manual = manualCancelIntentPath(record.run_id);
      authorizeWrite?.(manual, bytes);
      return this.createOrRead(record, manual);
    }, authorizeWrite);
  }

  private async createOrRead(record: CancelIntentRecord, path: string): Promise<CancelIntentRecord> {
    if (await createExclusiveRunJson(this.root, path, record)) return record;
    const existing = await this.readAt(record.repo_id, record.run_id, path);
    if (existing === undefined) {
      throw invalidCancelIntent("Cancel intent already exists with unreadable content.");
    }
    return existing;
  }

  /**
   * Record one bounded attempt to deliver the stop upstream. The recorded
   * request is immutable: only `interrupt_attempts` and `updated_at` move, and
   * a non-`requested` intent is returned unchanged so a spent or acknowledged
   * intent is never charged twice.
   */
  async recordInterruptAttempt(repoId: string, runId: string): Promise<CancelIntentRecord> {
    const { path, record: current } = await this.readRequired(repoId, runId);
    if (current.state !== "requested") return current;
    return await this.writeTransition(path, parseRecord({
      ...current,
      interrupt_attempts: current.interrupt_attempts + 1,
      updated_at: this.monotonicTimestamp(current)
    }));
  }

  /**
   * Record the upstream command identity that acknowledged the stop. `acked` is
   * terminal for transport: a restarted consumer never sends a second interrupt
   * for this intent, and no acknowledgement is ever treated as termination.
   */
  async markAcknowledged(
    repoId: string,
    runId: string,
    acknowledgement: CancelIntentAcknowledgementInput
  ): Promise<CancelIntentRecord> {
    const { path, record: current } = await this.readRequired(repoId, runId);
    if (current.state !== "requested") return current;
    if (!BoundedControlPlaneIdentitySchema.safeParse(acknowledgement.commandId).success) {
      throw invalidCancelIntent("Cancel intent command identity is invalid.");
    }
    const timestamp = this.monotonicTimestamp(current);
    return await this.writeTransition(path, parseRecord({
      ...current,
      state: "acked",
      command_id: acknowledgement.commandId,
      acknowledged_at: timestamp,
      updated_at: timestamp
    }));
  }

  /**
   * Record that the bounded attempt budget is spent without an acknowledgement.
   * Further attempts are forbidden; the run stays observed until upstream
   * terminal evidence appears.
   */
  async markUnresolved(repoId: string, runId: string): Promise<CancelIntentRecord> {
    const { path, record: current } = await this.readRequired(repoId, runId);
    if (current.state !== "requested") return current;
    return await this.writeTransition(path, parseRecord({
      ...current,
      state: "unresolved",
      updated_at: this.monotonicTimestamp(current)
    }));
  }

  private async readRequired(repoId: string, runId: string): Promise<StoredCancelIntent> {
    const active = await this.readActive(repoId, runId);
    if (active === undefined) throw invalidCancelIntent("Cancel intent artifact is missing.");
    return active;
  }

  /** Replace the artifact in place; every other recorded field is untouched. */
  private async writeTransition(path: string, record: CancelIntentRecord): Promise<CancelIntentRecord> {
    await writeSafeRunJson(this.root, path, record);
    return record;
  }

  /** Never move `updated_at` backwards, whatever the injected clock reports. */
  private monotonicTimestamp(record: CancelIntentRecord): string {
    const current = clockDate(this.now, invalidCancelIntent);
    return current.getTime() < Date.parse(record.updated_at) ? record.updated_at : current.toISOString();
  }
}

export function cancelIntentPath(runId: string): string {
  return `${runDirectory(runId)}/runner.cancel.json`;
}

function manualCancelIntentPath(runId: string): string {
  return `${runDirectory(runId)}/runner.cancel.manual.json`;
}

function parseRecord(value: unknown): CancelIntentRecord {
  const parsed = CancelIntentRecordSchema.safeParse(value);
  if (!parsed.success) {
    throw invalidCancelIntent("Cancel intent artifact is malformed.");
  }
  return parsed.data;
}

function validateRepoId(repoId: string): void {
  if (!BoundedControlPlaneRepositoryIdSchema.safeParse(repoId).success) {
    throw invalidCancelIntent("Invalid cancel intent repository identity.");
  }
}

function invalidCancelIntent(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", message, {
    diagnostics: { category: "cancel_intent" }
  });
}
