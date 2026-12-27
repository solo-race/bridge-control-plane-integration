import type { ControlPlaneRunner } from "../runner/control-plane-contracts.js";
import { AgentRunnerAttemptSchema, type AgentRunnerAttempt } from "./artifact-contracts.js";
import { readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { runDirectory } from "../services/codex-run-paths.js";
import { clockDate } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { ZodError } from "zod";

const MAX_ATTEMPT_BYTES = 64 * 1024;

export class DelegationAttemptStore {
  constructor(private readonly root: string, private readonly now: () => Date = () => new Date()) {}

  async read(repoId: string, runId: string): Promise<AgentRunnerAttempt | undefined> {
    const raw = await readSafeRunArtifact(this.root, attemptPath(runId), MAX_ATTEMPT_BYTES);
    if (raw === undefined) return undefined;
    let attempt: AgentRunnerAttempt;
    try {
      attempt = AgentRunnerAttemptSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError) {
        throw invalidAttempt();
      }
      throw error;
    }
    if (attempt.repo_id !== repoId || attempt.run_id !== runId) throw invalidAttempt();
    return attempt;
  }

  /**
   * Write one attempt record. The recovery episode is a defaulted field, so it
   * is accepted optionally here exactly like the runtime charge: callers that
   * spread a record they already read (runtime accrual, start checkpoints, the
   * recovery bookkeeping) preserve every field they do not name.
   */
  async write(
    input: Omit<AgentRunnerAttempt, "schema_version" | "updated_at" | "runtime_active_ms" | "recovery_attempts">
      & { updated_at?: string; runtime_active_ms?: number; recovery_attempts?: number }
  ): Promise<AgentRunnerAttempt> {
    const attempt = AgentRunnerAttemptSchema.parse({
      schema_version: 1,
      ...input,
      updated_at: input.updated_at ?? clockDate(this.now, invalidAttempt).toISOString()
    });
    await writeSafeRunJson(this.root, attemptPath(attempt.run_id), attempt);
    return attempt;
  }

  async readStart(repoId: string, runId: string, provider: ControlPlaneRunner): Promise<AgentRunnerAttempt | undefined> {
    const attempt = await this.read(repoId, runId);
    if (attempt && (attempt.provider !== provider || attempt.operation !== "start" || attempt.turn_index !== 0)) {
      throw invalidAttempt("Runner attempt is not a valid start checkpoint.");
    }
    return attempt;
  }

  /** Retries keep the original start timestamp and accumulated runtime charge. */
  async beginStart(repoId: string, runId: string, startedAt: string | undefined, provider: ControlPlaneRunner): Promise<AgentRunnerAttempt> {
    const current = await this.readStart(repoId, runId, provider);
    if (current?.state === "settled") throw invalidAttempt("Cannot restart a settled attempt.");
    return current ?? this.createStart(repoId, runId, startedAt, provider, "in_flight");
  }

  async settleStart(repoId: string, runId: string, startedAt: string | undefined, provider: ControlPlaneRunner): Promise<AgentRunnerAttempt> {
    const current = await this.readStart(repoId, runId, provider);
    if (!current) return this.createStart(repoId, runId, startedAt, provider, "settled");
    if (current.state === "settled") return current;
    return this.write({ ...current, state: "settled" });
  }

  private createStart(
    repoId: string, runId: string, startedAt: string | undefined, provider: ControlPlaneRunner, state: AgentRunnerAttempt["state"]
  ) {
    return this.write({
      repo_id: repoId,
      run_id: runId,
      provider,
      operation: "start",
      turn_index: 0,
      state,
      started_at: startedAt ?? clockDate(this.now, invalidAttempt).toISOString()
    });
  }
}

export function attemptPath(runId: string): string {
  return `${runDirectory(runId)}/runner.attempt.json`;
}

function invalidAttempt(message = "Runner attempt identity does not match the selected run."): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", message);
}
