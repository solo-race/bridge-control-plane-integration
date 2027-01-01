import { z } from "zod";
import { hasSecretValue } from "../policies/secret-patterns.js";
import { ControlPlaneRunnerSchema, REQUIRED_CONTROL_PLANE_TOOLS, WorkerUnavailableReasonSchema } from "../runner/control-plane-contracts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { runDirectory } from "../services/codex-run-paths.js";
import { AgentRunnerRunIdSchema, BoundedControlPlaneRepositoryIdSchema } from "./artifact-contracts.js";
import { readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";

// The projection is also the entire stored payload. Never persist raw upstream
// messages, request arguments, filesystem paths or arbitrary diagnostics.
export const AgentRunFailureSchema = z.object({
  tool: z.enum([...REQUIRED_CONTROL_PLANE_TOOLS, "codex_get_worker_command_status", "codex_get_worker_status"]).nullable(),
  category: z.enum([
    "spawn", "permission_denied", "process_exit", "timeout", "not_connected", "mcp_protocol", "mcp_call",
    "tool_result", "schema", "upstream_error", "not_found", "invalid_request", "health", "preflight",
    "approved_root", "configuration", "project_identity", "operation_identity",
    "pending_interaction", "answer_delivery", "answer_command_pending", "answer_command_failed",
    "answer_command_unknown", "answer_command_timed_out",
    "interrupt_failed", "worker_admission", "submission_unconfirmed", "sqlite_busy", "unknown"
  ]),
  worker_reason: WorkerUnavailableReasonSchema.optional(),
  lock_wait_ms: z.number().int().nonnegative().optional(),
  db_retry_count: z.number().int().nonnegative().optional(),
  upstream_code: z.string().regex(/^[A-Z][A-Z0-9_]{0,199}$/).refine(code => !hasSecretValue(code)).nullable(),
  occurred_at: z.string().max(64).datetime(),
  retry_count: z.number().int().nonnegative()
}).strict();

const FailureRecordSchema = z.object({
  schema_version: z.literal(1),
  repo_id: BoundedControlPlaneRepositoryIdSchema,
  run_id: AgentRunnerRunIdSchema,
  provider: ControlPlaneRunnerSchema,
  revision: z.number().int().positive(),
  last_failure: AgentRunFailureSchema
}).strict();

type FailureRecord = z.infer<typeof FailureRecordSchema>;

// Keep diagnostics independent of the submission checkpoint and live recovery
// budget. Merely creating an attempt can change whether a submit is replayable.
export class DelegationFailureStore {
  constructor(private readonly root: string) {}

  async read(repoId: string, runId: string): Promise<FailureRecord | undefined> {
    const raw = await readSafeRunArtifact(this.root, failurePath(runId), 8 * 1024);
    if (raw === undefined) return undefined;
    const record = FailureRecordSchema.parse(JSON.parse(raw));
    if (record.repo_id !== repoId || record.run_id !== runId) throw invalidFailure();
    return record;
  }

  /** Single writer: the runner holding this run's lease. */
  async write(input: Omit<FailureRecord, "schema_version" | "revision">): Promise<void> {
    const previous = await this.read(input.repo_id, input.run_id);
    if (previous && previous.provider !== input.provider) throw invalidFailure();
    const record = FailureRecordSchema.parse({
      ...input, schema_version: 1, revision: (previous?.revision ?? 0) + 1
    });
    await writeSafeRunJson(this.root, failurePath(record.run_id), record);
  }
}

function failurePath(runId: string): string {
  return `${runDirectory(runId)}/runner.failure.json`;
}

function invalidFailure(): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner failure record does not match this run.");
}
