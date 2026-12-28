import { mkdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { sha256 } from "../runtime/sha256.js";
import {
  AgentInteractionQuestionSchema,
  AgentInteractionReplySchema,
  AgentRunnerSessionSchema,
  type AgentInteractionQuestion,
  type AgentInteractionReply,
  type AgentRunnerSession
} from "./artifact-contracts.js";
import { clockDate } from "./clock.js";
import { runDirectory } from "../services/codex-run-paths.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { isArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";

const MAX_INTERACTION_BYTES = 128 * 1024;

export class DelegationInteractionStore {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  async readSession(repoId: string, runId: string): Promise<AgentRunnerSession | undefined> {
    const artifact = await this.readArtifact(runId, sessionPath(runId), AgentRunnerSessionSchema);
    if (!artifact) return undefined;
    const { value } = artifact;
    assertBinding(value.repo_id, value.run_id, repoId, runId);
    return value;
  }

  async writeSession(input: Omit<AgentRunnerSession, "schema_version" | "updated_at" | "active_runtime_ms"> & { updated_at?: string; active_runtime_ms?: number }): Promise<AgentRunnerSession> {
    const session = AgentRunnerSessionSchema.parse({
      schema_version: 1,
      ...input,
      updated_at: input.updated_at ?? clockDate(this.now, interactionError).toISOString()
    });
    await writeSafeRunJson(this.root, sessionPath(session.run_id), session).catch(mapUnsafeInteraction);
    return session;
  }

  async readQuestion(repoId: string, runId: string, turnIndex: number): Promise<{ question: AgentInteractionQuestion; sha256: string } | undefined> {
    const path = interactionPaths(runId, turnIndex).question_path;
    const artifact = await this.readArtifact(runId, path, AgentInteractionQuestionSchema);
    if (!artifact) return undefined;
    const { value: question, raw } = artifact;
    assertInteractionBinding(question, repoId, runId, turnIndex);
    return { question, sha256: sha256(raw) };
  }

  async writeQuestion(input: Omit<AgentInteractionQuestion, "schema_version" | "created_at"> & { created_at?: string }): Promise<{ question: AgentInteractionQuestion; sha256: string }> {
    const question = AgentInteractionQuestionSchema.parse({
      schema_version: 1,
      ...input,
      created_at: input.created_at ?? clockDate(this.now, interactionError).toISOString()
    });
    const path = interactionPaths(question.run_id, question.turn_index).question_path;
    if (!await this.createInteraction(question.run_id, path, question)) {
      const existing = await this.readQuestion(question.repo_id, question.run_id, question.turn_index);
      if (!existing || !isDeepStrictEqual(existing.question, question)) {
        throw interactionError("Question artifact already exists with different content.");
      }
      return existing;
    }
    return { question, sha256: sha256(`${JSON.stringify(question, null, 2)}\n`) };
  }

  async readReply(repoId: string, runId: string, turnIndex: number): Promise<AgentInteractionReply | undefined> {
    const artifact = await this.readArtifact(runId, interactionPaths(runId, turnIndex).reply_path, AgentInteractionReplySchema);
    if (!artifact) return undefined;
    const reply = artifact.value;
    assertInteractionBinding(reply, repoId, runId, turnIndex);
    return reply;
  }

  async writeReply(input: Omit<AgentInteractionReply, "schema_version" | "created_at"> & { created_at?: string }): Promise<AgentInteractionReply> {
    const reply = AgentInteractionReplySchema.parse({
      schema_version: 1,
      ...input,
      created_at: input.created_at ?? clockDate(this.now, interactionError).toISOString()
    });
    const path = interactionPaths(reply.run_id, reply.turn_index).reply_path;
    if (!await this.createInteraction(reply.run_id, path, reply)) {
      throw new RepoReaderError("RUNNER_REPLY_ALREADY_EXISTS", "A reply already exists for this agent turn.");
    }
    return reply;
  }

  private async readArtifact<T>(runId: string, path: string, schema: { parse(value: unknown): T }) {
    try {
      const runDir = runDirectory(runId);
      const dir = posix.dirname(path);
      await assertSafeRunDirectory(this.root, runDir);
      if (dir !== runDir) await assertSafeRunDirectory(this.root, dir);
      const raw = await readSafeRunArtifact(this.root, path, MAX_INTERACTION_BYTES);
      return raw === undefined ? undefined : { raw, value: schema.parse(JSON.parse(raw)) };
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      if (!isArtifactReadError(error)) throw error;
      throw interactionError("Agent interaction artifact is malformed, oversized, or unsafe.");
    }
  }

  private async createInteraction(runId: string, path: string, value: AgentInteractionQuestion | AgentInteractionReply) {
    const dir = posix.dirname(path);
    await assertSafeRunDirectory(this.root, runDirectory(runId)).catch(mapUnsafeInteraction);
    await mkdir(join(this.root, dir), { recursive: true });
    await assertSafeRunDirectory(this.root, dir).catch(mapUnsafeInteraction);
    return createExclusiveRunJson(this.root, path, value);
  }
}

function mapUnsafeInteraction(error: unknown): never {
  if (error instanceof RepoReaderError && error.code === "AGENT_RUN_ARTIFACT_INVALID") {
    throw interactionError("Agent interaction artifact target is unsafe.");
  }
  throw error;
}

export function interactionPaths(runId: string, turnIndex: number) {
  const dir = `${runDirectory(runId)}/interactions`;
  if (!Number.isInteger(turnIndex) || turnIndex < 1 || turnIndex > 32) {
    throw interactionError("Agent turn index is outside the supported range.");
  }
  const turn = String(turnIndex).padStart(4, "0");
  return { question_path: `${dir}/turn-${turn}.question.json`, reply_path: `${dir}/turn-${turn}.reply.json` };
}

function sessionPath(runId: string): string {
  return `${runDirectory(runId)}/runner.session.json`;
}

function assertBinding(actualRepo: string, actualRun: string, repoId: string, runId: string): void {
  if (actualRepo !== repoId || actualRun !== runId) throw interactionError("Agent interaction identity does not match the selected run.");
}

function assertInteractionBinding(
  value: { repo_id: string; run_id: string; turn_index: number },
  repoId: string,
  runId: string,
  turnIndex: number
): void {
  assertBinding(value.repo_id, value.run_id, repoId, runId);
  if (value.turn_index !== turnIndex) throw interactionError("Agent interaction turn does not match its artifact path.");
}

function interactionError(message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", message);
}
