import { isRecord } from "../runtime/is-record.js";
import { CodexParsedResultSchema, type CodexParsedResult } from "../contracts/codex-task.contract.js";
import type { DelegationResultV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { parseCodexV2StructuredResult } from "../legacy/codex-v2/result.js";
import { flattenConnectedChanges, normalizeDelegationResultV3 } from "./delegation-v3-normalizer.js";

export function parseStructuredCodexResult(
  text: string,
  repoId: string,
  runId: string,
  requireV3 = false
): { result: CodexParsedResult; warnings: string[]; delegationResult?: DelegationResultV3 } {
  const value = parseJson(text, requireV3 ? "Delegation v3 RESULT.json" : "RESULT.json");
  if (!requireV3 && !(isRecord(value) && value.schema_version === 3)) {
    return parseCodexV2StructuredResult(value, repoId, runId, text);
  }
  const { result: parsed, warnings } = normalizeDelegationResultV3(value, repoId, runId);
  const acceptance = [...parsed.product_acceptance_criteria, ...parsed.technical_acceptance_criteria];
  return {
    delegationResult: parsed,
    result: CodexParsedResultSchema.parse({
      status: parsed.status,
      summary: parsed.summary,
      changed_files: parsed.changed_files,
      commands_run: parsed.commands_run,
      tests: parsed.tests,
      acceptance_criteria: acceptance.map((entry) => `${entry.id}: ${entry.status}`),
      acceptance_results: acceptance,
      product_acceptance_results: parsed.product_acceptance_criteria,
      technical_acceptance_results: parsed.technical_acceptance_criteria,
      connected_changes: flattenConnectedChanges(parsed.connected_changes),
      scope_extension_required: parsed.scope_extension_required,
      blockers: parsed.blockers,
      followups: parsed.followups,
      source: "RESULT.json",
      raw_text: text
    }),
    warnings
  };
}

export function parseJson(text: string, path: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new RepoReaderError("VALIDATION_ERROR", `Invalid JSON in ${path}.`);
  }
}
