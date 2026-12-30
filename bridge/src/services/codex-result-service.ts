import { z } from "zod";
import { RunDiffSchema, type CodexReviewInput, type CodexReviewResult } from "../contracts/codex-task.contract.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { isRepoRelativeFilePath } from "../policies/repo-relative-file-path.js";
import { PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { RepoReaderError, isArtifactReadError } from "../runtime/errors.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { sha256 } from "../runtime/sha256.js";
import { boundedAgentRunWarnings, readBoundStatus } from "./agent-run-public-state.js";

const historicalReport = z.object({
  repo_id: z.string().optional(),
  run_id: z.string().optional(),
  status: z.string().optional(),
  summary: z.string().optional(),
  tests: z.array(z.string()).optional(),
  commands_run: z.array(z.string()).optional(),
  changed_files: z.array(z.string()).optional()
});

function safeText(value: string): string {
  return value.match(PRIVATE_KEY_MARKER) ? "[REDACTED_SECRET]" : redactSensitiveText(value);
}

// Intentionally has no Git, worktree reader, policy evaluator or writer. A
// missing or damaged snapshot cannot be regenerated from a later checkout.
export class CodexResultService {
  constructor(private readonly root: string) {}

  async review(input: CodexReviewInput): Promise<CodexReviewResult> {
    const store = new DelegationRunStore(this.root);
    const run = await store.readRun(input.run_id);
    if (run.repo_id !== input.repo_id) throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Run belongs to another repository.");
    const warnings: string[] = [];
    const status = await readBoundStatus(store, run, warnings);
    if (status) warnings.push(...status.warnings);
    const historical = run.manifest.schema_version !== 3 || !!run.manifest.historical;
    const execution = status?.execution ?? null;
    let diff = null;
    if (execution?.git_diff) {
      try {
        const text = await readSafeRunArtifact(this.root, `${run.run_dir}/runner.diff.json`, 1024 * 1024);
        if (text && sha256(text) === execution.git_diff.sha256) {
          const parsed = RunDiffSchema.parse(JSON.parse(text));
          if (parsed.base === status?.head_before && parsed.states.every(({ path }) => safeText(path) === path)) {
            diff = { ...parsed, index: parsed.index && safeText(parsed.index), worktree: parsed.worktree && safeText(parsed.worktree) };
          }
        }
      } catch (error) {
        if (!isArtifactReadError(error)) throw error;
      }
      if (!diff) warnings.push("RUNNER_DIFF_UNAVAILABLE");
    }
    const legacy = historical ? await this.legacyReport(run, execution?.result_sha256, warnings) : undefined;
    return {
      ok: true, repo_id: run.repo_id, run_id: run.run_id, historical,
      status: status === null ? "unknown" : status?.status ?? run.runner.mode, completed_at: status?.completed_at ?? null,
      execution, head_before: status?.head_before ?? null, head_after: status?.head_after ?? null,
      changed_paths: status?.changed_paths ?? [], git_diff: diff,
      ...(legacy ? { legacy_result: legacy } : {}),
      ...(status?.validation ? { validation: status.validation } : {}),
      ...(status?.commit ? { commit: status.commit } : {}),
      warnings: boundedAgentRunWarnings(warnings)
    };
  }

  private async legacyReport(run: DelegationRunRecord, digest: string | null | undefined, warnings: string[]) {
    try {
      const text = await readSafeRunArtifact(this.root, run.result_json_path, DEFAULT_LIMITS.max_bytes_per_file);
      if (digest && (!text || sha256(text) !== digest)) {
        warnings.push("RUNNER_RECEIPT_MISMATCH");
        return;
      }
      if (text) {
        const data = historicalReport.parse(JSON.parse(text));
        if ((data.repo_id !== undefined && data.repo_id !== run.repo_id)
          || (data.run_id !== undefined && data.run_id !== run.run_id)) {
          warnings.push("AGENT_RUN_RESULT_ID_MISMATCH");
          return;
        }
        return {
          status: data.status && safeText(data.status),
          summary: data.summary && safeText(data.summary),
          changed_files: data.changed_files?.filter((path) => isRepoRelativeFilePath(path) && safeText(path) === path),
          tests: data.tests?.map(safeText), commands_run: data.commands_run?.map(safeText)
        };
      }
      if (run.legacy_result_path) {
        const md = await readSafeRunArtifact(this.root, run.legacy_result_path, DEFAULT_LIMITS.max_bytes_per_file);
        if (md) return { summary: safeText(md) };
      }
    } catch (error) {
      if (!isArtifactReadError(error)) throw error;
      warnings.push("AGENT_RUN_RESULT_UNSAFE");
    }
  }
}
