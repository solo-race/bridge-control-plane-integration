import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { GitService, isGitEvidenceError } from "../services/git-service.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { createErrorEnvelope } from "../runtime/result-envelope.js";
import { exceptionSummary } from "../runtime/diagnostics.js";
import { audit, getRequestTelemetry, serviceEvent } from "../runtime/telemetry.js";
import type { RuntimeContext } from "../runtime/context.js";
import { toolContracts, type ToolName } from "./contracts.js";

export type ToolHandler = (input: unknown, context: RuntimeContext, signal?: AbortSignal) => Promise<CallToolResult>;

export async function safeTool<TInput extends Record<string, unknown>>(
  tool: ToolName,
  input: unknown,
  run: (args: TInput) => Promise<CallToolResult>
): Promise<CallToolResult> {
  let args: TInput | undefined;
  try {
    args = toolContracts[tool].input.parse(input) as TInput;
    return await run(args);
  } catch (error) {
    const normalized = legacyDelegationMigrationError(tool, input) ?? toRepoReaderError(error);
    audit({
      tool,
      repo_id: typeof args?.repo_id === "string" ? args.repo_id : undefined,
      // Only correlate validated repository actions, not service log filters.
      run_id: args?.repo_id && typeof args.run_id === "string" ? args.run_id : undefined,
      warnings: [normalized.code]
    });
    if (normalized.code === "INTERNAL_ERROR") {
      const { exception, code, detail } = exceptionSummary(error);
      const request_id = getRequestTelemetry()?.request_id;
      serviceEvent("tool_exception", {
        tool,
        run_id: args?.repo_id && typeof args.run_id === "string" ? args.run_id : undefined
      }, error);
      return createErrorEnvelope(new RepoReaderError(normalized.code,
        `${tool} failed (${code ?? exception}): ${detail}${request_id ? " [request " + request_id + "]" : ""}`,
        { diagnostics: { tool, request_id, exception, error_code: code } }));
    }
    return createErrorEnvelope(normalized);
  }
}

export async function readHeadSha(root: string): Promise<string | undefined> {
  try {
    return (await new GitService(root).status()).head_sha;
  } catch (error) {
    if (!isGitEvidenceError(error)) throw error;
    return undefined;
  }
}

export function assertExpectedHead(expectedHeadSha: string | undefined, actualHeadSha: string | undefined): void {
  if (!expectedHeadSha || expectedHeadSha === actualHeadSha) return;
  throw new RepoReaderError("GIT_HEAD_MISMATCH", "Current HEAD does not match expected_head_sha.", {
    diagnostics: {
      expected_head_sha: expectedHeadSha,
      ...(actualHeadSha ? { head_sha: actualHeadSha } : {})
    }
  });
}

function legacyDelegationMigrationError(tool: ToolName, input: unknown): RepoReaderError | undefined {
  if (tool !== "repo_prepare_codex_task" && tool !== "repo_write_codex_task") return undefined;
  if (typeof input !== "object" || input === null || Array.isArray(input)) return undefined;
  const legacyFields = [
    "objective",
    "context_summary",
    "inspect_first",
    "allowed_paths",
    "implementation_scope",
    "acceptance_criteria",
    "verification_commands",
    "parent_run_id",
    "include_prompt"
  ].filter((field) => Object.hasOwn(input, field));
  if (legacyFields.length === 0) return undefined;
  return new RepoReaderError(
    "VALIDATION_ERROR",
    "Codex Task v2 creation fields are no longer accepted. Use repo_id, prompt and runner. Historical runs remain readable.",
    { diagnostics: { recovery_hint: `Remove legacy fields: ${legacyFields.join(", ")}` } }
  );
}
