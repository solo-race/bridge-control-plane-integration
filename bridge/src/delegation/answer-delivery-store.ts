import { writeExclusiveJson, isAlreadyExistsError } from "../runtime/fs-helpers.js";
import { RepoReaderError } from "../runtime/errors.js";
import { AgentRunnerRunIdSchema } from "./artifact-contracts.js";
import { assertSafeRunDirectory, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";

const MAX_ANSWER_DELIVERY_BYTES = 16 * 1024;

const ANSWER_DELIVERY_STATES = ["intent", "acknowledged", "consumed", "uncertain"] as const;
export type AnswerDeliveryState = typeof ANSWER_DELIVERY_STATES[number];

export type AnswerDeliveryRecord = {
  schema_version: 1;
  repo_id: string;
  run_id: string;
  turn_index: number;
  question_sha256: string;
  operation_id: string;
  thread_id: string;
  turn_id: string;
  interaction_id: string;
  worker_command_id?: string;
  state: AnswerDeliveryState;
  created_at: string;
  updated_at: string;
  diagnostic?: string;
};

export type AnswerDeliveryIntentInput = Omit<AnswerDeliveryRecord, "schema_version" | "state" | "created_at" | "updated_at" | "worker_command_id"> & {
  created_at?: string;
  updated_at?: string;
};

/** Private, content-free checkpoint for one exact upstream answer delivery. */
export class AnswerDeliveryStore {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  async read(repoId: string, runId: string): Promise<AnswerDeliveryRecord | undefined> {
    validateIdentity(repoId, runId);
    const raw = await readSafeRunArtifact(this.root, answerDeliveryPath(runId), MAX_ANSWER_DELIVERY_BYTES);
    if (raw === undefined) return undefined;
    let value: unknown;
    try {
      value = JSON.parse(raw) as unknown;
    } catch {
      throw invalidDelivery("Answer delivery artifact is malformed.");
    }
    const record = parseRecord(value);
    assertRecordIdentity(record, repoId, runId);
    return record;
  }

  /** Create the immutable target intent before any upstream answer call. */
  async createIntent(input: AnswerDeliveryIntentInput): Promise<AnswerDeliveryRecord> {
    validateIdentity(input.repo_id, input.run_id);
    const timestamp = input.created_at ?? input.updated_at ?? this.timestamp();
    const updatedAt = input.updated_at ?? timestamp;
    if (timestamp !== updatedAt) {
      throw invalidDelivery("Answer delivery intent timestamps must match when first created.");
    }
    const record = parseRecord({
      schema_version: 1,
      ...input,
      state: "intent",
      created_at: timestamp,
      updated_at: updatedAt
    });
    await assertSafeRunDirectory(this.root, runDirectory(record.run_id));
    const path = answerDeliveryPath(record.run_id);
    try {
      await writeExclusiveJson(`${this.root}/${path}`, record);
      return record;
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      const existing = await this.read(record.repo_id, record.run_id);
      if (existing === undefined) {
        throw invalidDelivery("Answer delivery intent already exists with unreadable content.");
      }
      if (sameTarget(existing, record)) {
        return existing;
      }
      if (
        existing.state !== "consumed"
        || record.turn_index !== existing.turn_index + 1
        || record.operation_id !== existing.operation_id
      ) {
        throw invalidDelivery("Answer delivery intent already exists for a different interaction.");
      }
      await writeSafeRunJson(this.root, path, record);
      return record;
    }
  }

  /** A queue receipt identifies what to poll after restart, not proof of delivery. */
  async recordCommand(intent: AnswerDeliveryRecord, commandId: string): Promise<void> {
    const current = await this.require(intent.repo_id, intent.run_id);
    if (!sameTarget(current, intent) || current.state !== "intent"
      || current.worker_command_id !== undefined && current.worker_command_id !== commandId) {
      throw invalidDelivery("Worker command does not match the current delivery intent.");
    }
    if (current.worker_command_id === undefined) {
      await this.write({ ...current, worker_command_id: commandId });
    }
  }

  async acknowledge(repoId: string, runId: string): Promise<AnswerDeliveryRecord> {
    return this.transition(repoId, runId, "acknowledged");
  }

  async consume(repoId: string, runId: string): Promise<AnswerDeliveryRecord> {
    return this.transition(repoId, runId, "consumed");
  }

  async markUncertain(repoId: string, runId: string, diagnostic: string): Promise<AnswerDeliveryRecord> {
    const current = await this.require(repoId, runId);
    if (current.state === "consumed") return current;
    if (current.state === "uncertain") return current;
    if (diagnostic.length < 1 || diagnostic.length > 500 || /[\0\r\n]/.test(diagnostic)) {
      throw invalidDelivery("Answer delivery diagnostic is invalid.");
    }
    return this.write({
      ...current,
      state: "uncertain",
      diagnostic
    });
  }

  private async transition(repoId: string, runId: string, nextState: Exclude<AnswerDeliveryState, "intent" | "uncertain">): Promise<AnswerDeliveryRecord> {
    const current = await this.require(repoId, runId);
    if (current.state === nextState || current.state === "consumed" && nextState === "acknowledged") return current;
    if (current.state === "uncertain") return current;
    if (nextState === "consumed" && current.state !== "acknowledged") {
      throw invalidDelivery("Answer delivery cannot be marked consumed before acknowledgement.");
    }
    if (nextState === "acknowledged" && current.state !== "intent") {
      throw invalidDelivery("Answer delivery acknowledgement has an invalid prior state.");
    }
    return this.write({
      ...current,
      state: nextState,
      diagnostic: undefined
    });
  }

  private async require(repoId: string, runId: string): Promise<AnswerDeliveryRecord> {
    const current = await this.read(repoId, runId);
    if (current === undefined) {
      throw invalidDelivery("Answer delivery intent is missing.");
    }
    return current;
  }

  private async write(record: AnswerDeliveryRecord): Promise<AnswerDeliveryRecord> {
    const next = parseRecord({
      ...record,
      updated_at: this.nextTimestamp(record.updated_at)
    });
    const serialized = `${JSON.stringify(next, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_ANSWER_DELIVERY_BYTES) {
      throw invalidDelivery("Answer delivery artifact exceeds its size limit.");
    }
    await writeSafeRunJson(this.root, answerDeliveryPath(next.run_id), next);
    return next;
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw invalidDelivery("Answer delivery clock returned an invalid timestamp.");
    }
    return value.toISOString();
  }

  private nextTimestamp(previous: string): string {
    const previousAt = Date.parse(previous);
    const currentAt = Date.parse(this.timestamp());
    if (!Number.isFinite(previousAt) || !Number.isFinite(currentAt)) {
      throw invalidDelivery("Answer delivery timestamps are invalid.");
    }
    return new Date(Math.max(previousAt + 1, currentAt)).toISOString();
  }
}

export function answerDeliveryPath(runId: string): string {
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw invalidDelivery("Invalid agent runner run id.");
  }
  return `${runDirectory(runId)}/runner.answer-delivery.json`;
}

function runDirectory(runId: string): string {
  const parsed = AgentRunnerRunIdSchema.safeParse(runId);
  if (!parsed.success) throw invalidDelivery("Invalid agent runner run id.");
  return `.chatgpt/codex-runs/${parsed.data}`;
}

function parseRecord(value: unknown): AnswerDeliveryRecord {
  if (!isRecord(value)
    || value.schema_version !== 1
    || typeof value.repo_id !== "string"
    || typeof value.run_id !== "string"
    || typeof value.turn_index !== "number"
    || !Number.isInteger(value.turn_index)
    || value.turn_index < 1
    || value.turn_index > 32
    || typeof value.question_sha256 !== "string"
    || !/^[a-f0-9]{64}$/.test(value.question_sha256)
    || !isControlPlaneId(value.operation_id)
    || !isControlPlaneId(value.thread_id)
    || !isControlPlaneId(value.turn_id)
    || !isControlPlaneId(value.interaction_id)
    || value.worker_command_id !== undefined && !isControlPlaneId(value.worker_command_id)
    || !isAnswerDeliveryState(value.state)
    || !isTimestamp(value.created_at)
    || !isTimestamp(value.updated_at)
    || Date.parse(value.updated_at) < Date.parse(value.created_at)
    || value.diagnostic !== undefined
      && (typeof value.diagnostic !== "string" || value.diagnostic.length < 1 || value.diagnostic.length > 500 || /[\0\r\n]/.test(value.diagnostic))
    || Object.keys(value).some((key) => ![
      "schema_version", "repo_id", "run_id", "turn_index", "question_sha256", "operation_id", "thread_id", "turn_id", "interaction_id", "worker_command_id", "state", "created_at", "updated_at", "diagnostic"
    ].includes(key))) {
    throw invalidDelivery("Answer delivery artifact is malformed.");
  }
  return value as unknown as AnswerDeliveryRecord;
}

function assertRecordIdentity(record: AnswerDeliveryRecord, repoId: string, runId: string): void {
  if (record.repo_id !== repoId || record.run_id !== runId) {
    throw invalidDelivery("Answer delivery identity does not match the selected run.");
  }
}

function sameTarget(left: AnswerDeliveryRecord, right: AnswerDeliveryRecord): boolean {
  return left.repo_id === right.repo_id
    && left.run_id === right.run_id
    && left.turn_index === right.turn_index
    && left.question_sha256 === right.question_sha256
    && left.operation_id === right.operation_id
    && left.thread_id === right.thread_id
    && left.turn_id === right.turn_id
    && left.interaction_id === right.interaction_id;
}

function validateIdentity(repoId: string, runId: string): void {
  if (typeof repoId !== "string" || repoId.length < 1 || repoId.length > 200 || /[\0\r\n]/.test(repoId)) {
    throw invalidDelivery("Invalid answer delivery repository identity.");
  }
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw invalidDelivery("Invalid answer delivery run identity.");
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isControlPlaneId(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= 1_024 && !/[\0\r\n]/.test(value);
}

function isAnswerDeliveryState(value: unknown): value is AnswerDeliveryState {
  return typeof value === "string" && (ANSWER_DELIVERY_STATES as readonly string[]).includes(value);
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && !Number.isNaN(Date.parse(value));
}

function invalidDelivery(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", message, {
    diagnostics: { category: "answer_delivery" }
  });
}
