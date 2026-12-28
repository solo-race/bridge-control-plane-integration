import type { z } from "zod";
import { runDirectory } from "../services/codex-run-paths.js";
import { AgentRunnerAnswerDeliverySchema, BoundedControlPlaneRepositoryIdSchema } from "./artifact-contracts.js";
import { clockDate, nextTimestamp } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";

const MAX_ANSWER_DELIVERY_BYTES = 16 * 1024;

export type AnswerDeliveryRecord = z.infer<typeof AgentRunnerAnswerDeliverySchema>;

type AnswerDeliveryIntentInput = Omit<AnswerDeliveryRecord, "schema_version" | "state" | "created_at" | "updated_at" | "worker_command_id"> & {
  created_at?: string;
  updated_at?: string;
};

/** Private, content-free checkpoint for one exact upstream answer delivery. */
export class AnswerDeliveryStore {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  async read(repoId: string, runId: string): Promise<AnswerDeliveryRecord | undefined> {
    if (!BoundedControlPlaneRepositoryIdSchema.safeParse(repoId).success) {
      throw invalidDelivery("Invalid answer delivery repository identity.");
    }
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
    const timestamp = input.created_at ?? input.updated_at ?? clockDate(this.now, invalidDelivery).toISOString();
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
    assertSize(record);
    await assertSafeRunDirectory(this.root, runDirectory(record.run_id));
    const path = answerDeliveryPath(record.run_id);
    if (await createExclusiveRunJson(this.root, path, record)) return record;

    const existing = await this.read(record.repo_id, record.run_id);
    if (existing === undefined) {
      throw invalidDelivery("Answer delivery intent already exists with unreadable content.");
    }
    if (sameTarget(existing, record)) return existing;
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
    return this.write({
      ...current,
      state: "uncertain",
      diagnostic
    });
  }

  private async transition(repoId: string, runId: string, nextState: "acknowledged" | "consumed"): Promise<AnswerDeliveryRecord> {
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
      updated_at: nextTimestamp(record.updated_at, clockDate(this.now, invalidDelivery))
    });
    assertSize(next);
    await writeSafeRunJson(this.root, answerDeliveryPath(next.run_id), next);
    return next;
  }
}

function answerDeliveryPath(runId: string): string {
  return `${runDirectory(runId)}/runner.answer-delivery.json`;
}

function parseRecord(value: unknown): AnswerDeliveryRecord {
  const parsed = AgentRunnerAnswerDeliverySchema.safeParse(value);
  if (!parsed.success) throw invalidDelivery("Answer delivery artifact is malformed.");
  return parsed.data;
}

function assertSize(record: AnswerDeliveryRecord): void {
  if (Buffer.byteLength(JSON.stringify(record, null, 2)) + 1 > MAX_ANSWER_DELIVERY_BYTES) {
    throw invalidDelivery("Answer delivery artifact exceeds its size limit.");
  }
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

function invalidDelivery(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", message, {
    diagnostics: { category: "answer_delivery" }
  });
}
