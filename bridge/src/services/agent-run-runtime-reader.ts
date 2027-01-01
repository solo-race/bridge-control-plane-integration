import { DelegationAttemptStore } from "../delegation/attempt-store.js";
import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { DelegationInteractionStore } from "../delegation/interaction-store.js";
import { attemptRuntimeChargeMs, CHARGEABLE_RUNTIME_STATUSES } from "../delegation/runtime-accounting.js";
import type { DelegationRunRecord } from "../delegation/run-store.js";
import { describeAgentRuntimeBudget, type DelegationRuntimeBudget } from "../delegation/runtime-budget.js";
import { isArtifactReadError } from "../runtime/errors.js";

export type AgentRunRuntimeReaderOptions = {
  now?: () => Date;
};

export class AgentRunRuntimeReader {
  private readonly attempts: DelegationAttemptStore;
  private readonly interactions: DelegationInteractionStore;
  private readonly now: () => Date;

  constructor(root: string, options: AgentRunRuntimeReaderOptions = {}) {
    this.attempts = new DelegationAttemptStore(root);
    this.interactions = new DelegationInteractionStore(root);
    this.now = options.now ?? (() => new Date());
  }

  async read(
    record: DelegationRunRecord,
    status: AgentRunnerStatus | undefined,
    warnings: string[]
  ): Promise<DelegationRuntimeBudget> {
    let activeRuntimeMs = 0;
    let persistedMaxRuntimeMs: number | undefined;
    let sessionFound = false;
    let checkpointRevision: number | undefined;
    const provider = status?.runner ?? record.runner.requested_runner;
    try {
      const session = await this.interactions.readSession(record.repo_id, record.run_id);
      if (session && session.provider !== provider) {
        warnings.push("AGENT_RUN_RUNTIME_INVALID");
      } else if (session) {
        sessionFound = true;
        checkpointRevision = session.runtime_checkpoint_revision;
        activeRuntimeMs = session.active_runtime_ms;
        persistedMaxRuntimeMs = session.max_runtime_ms;
      }
    } catch (error) {
      if (!isArtifactReadError(error)) throw error;
      warnings.push("AGENT_RUN_RUNTIME_INVALID");
    }

    try {
      const attempt = await this.attempts.read(record.repo_id, record.run_id);
      if (attempt && attempt.provider !== provider) {
        warnings.push("AGENT_RUN_RUNTIME_INVALID");
      } else if (attempt && status && status.revision !== checkpointRevision) {
        // The session is published before the attempt reset and awaiting_input
        // status. Until that status advances, the old attempt is already paid.
        if (CHARGEABLE_RUNTIME_STATUSES[status.status] === true) {
          // The contract total: the session checkpoint plus the attempt charge.
          // The anchor never rewinds past `started_at`, so a retry, restart, or
          // projection checkpoint cannot count the same interval twice.
          activeRuntimeMs += attemptRuntimeChargeMs(attempt, this.now().getTime());
        } else if (TERMINAL_RUNNER_STATUSES.has(status.status)) {
          // A settled *start* means Plane accepted the request. updated_at
          // can still be that submission timestamp after hours of polling.
          // Checkpoints absorb the charge and reset the attempt accumulator;
          // only the latter's residual is owed, never time since the last poll.
          activeRuntimeMs += attempt.runtime_active_ms;
          if (!sessionFound && attempt.state === "settled"
            && !attempt.runtime_active_ms && attempt.runtime_active_at === undefined) {
            // Older first turns may have no runtime checkpoints at all.
            const endedAt = Date.parse(status.completed_at ?? attempt.updated_at);
            activeRuntimeMs += Math.max(0, endedAt - Date.parse(attempt.started_at));
          }
        }
      }
    } catch (error) {
      if (!isArtifactReadError(error)) throw error;
      warnings.push("AGENT_RUN_RUNTIME_INVALID");
    }

    return describeAgentRuntimeBudget(
      record.runner.max_runtime_ms,
      activeRuntimeMs,
      persistedMaxRuntimeMs
    );
  }
}
