import type { ControlPlaneRunner } from "../runner/control-plane-contracts.js";
import { AgentRunnerAttemptSchema, type AgentRunnerAttempt } from "./artifact-contracts.js";
import { readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { runPaths } from "./run-store.js";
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
      updated_at: input.updated_at ?? this.now().toISOString()
    });
    await writeSafeRunJson(this.root, attemptPath(attempt.run_id), attempt);
    return attempt;
  }

  /**
   * Checkpoint the initial start submission before calling the external
   * control plane. Repeated calls keep the original start timestamp so the
   * runtime budget cannot be reset by a retry or process restart.
   */
  async beginStart(repoId: string, runId: string, startedAt: string | undefined, provider: ControlPlaneRunner): Promise<AgentRunnerAttempt> {
    const current = await this.read(repoId, runId);
    if (current !== undefined) {
      assertStartAttempt(current, repoId, runId, provider);
      if (current.state === "settled") {
        throw invalidAttempt();
      }
      return this.write({
        ...current,
        state: "in_flight",
        started_at: current.started_at
      });
    }

    const initialStartedAt = startedAt ?? this.timestamp();
    return this.write({
      repo_id: repoId,
      run_id: runId,
      provider,
      operation: "start",
      turn_index: 0,
      state: "in_flight",
      started_at: initialStartedAt
    });
  }

  /** Settle the initial start checkpoint while preserving its start time. */
  async settleStart(repoId: string, runId: string, startedAt: string | undefined, provider: ControlPlaneRunner): Promise<AgentRunnerAttempt> {
    const current = await this.read(repoId, runId);
    if (current === undefined) {
      const initialStartedAt = startedAt ?? this.timestamp();
      return this.write({
        repo_id: repoId,
        run_id: runId,
        provider,
        operation: "start",
        turn_index: 0,
        state: "settled",
        started_at: initialStartedAt
      });
    }

    assertStartAttempt(current, repoId, runId, provider);
    if (current.state === "settled") return current;
    return this.write({
      ...current,
      state: "settled",
      started_at: current.started_at
    });
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw invalidAttempt();
    }
    return value.toISOString();
  }
}

export function attemptPath(runId: string): string {
  return `${runPaths(runId).run_dir}/runner.attempt.json`;
}

function invalidAttempt(): RepoReaderError {
  return new RepoReaderError("RUNNER_INTERACTION_INVALID", "Runner attempt identity does not match the selected run.");
}

function assertStartAttempt(attempt: AgentRunnerAttempt, repoId: string, runId: string, provider: ControlPlaneRunner): void {
  if (
    attempt.repo_id !== repoId
    || attempt.run_id !== runId
    || attempt.provider !== provider
    || attempt.operation !== "start"
    || attempt.turn_index !== 0
  ) {
    throw invalidAttempt();
  }
}
