import { sha256 } from "../runtime/sha256.js";
import type { CodexRunManifest } from "./codex-run-manifest.js";
import { delegationBaselineSha256V3, delegationTaskSha256V3 } from "./delegation-v3-normalizer.js";
import { renderDelegationPromptV3 } from "./delegation-v3-renderer.js";

// Submission-only integrity check. Historical records are never re-rendered
// or judged against the current prompt format.
export function evaluateCodexRunIntegrity(
  manifest: CodexRunManifest,
  prompt: string | undefined,
  paths: { promptPath: string; resultJsonPath: string; manifestPath: string }
) {
  if (manifest.schema_version !== 3 || manifest.historical) {
    return { integrity: { manifest_bound: false }, warnings: ["HISTORICAL_HANDOFF"] };
  }
  const warnings: string[] = [];
  if (manifest.prompt_path !== paths.promptPath || manifest.manifest_path !== paths.manifestPath
    || manifest.result_json_path !== paths.resultJsonPath) warnings.push("CODEX_MANIFEST_PATH_MISMATCH");
  if (delegationBaselineSha256V3(manifest.baseline) !== manifest.baseline_sha256) {
    warnings.push("CODEX_MANIFEST_BASELINE_BINDING_MISMATCH");
  }
  if (delegationTaskSha256V3(manifest.task) !== manifest.task_sha256) warnings.push("DELEGATION_V3_TASK_BINDING_MISMATCH");
  if (prompt === undefined) warnings.push("CODEX_PROMPT_MISSING");
  else if (sha256(prompt) !== manifest.prompt_sha256 || Buffer.byteLength(prompt) !== manifest.prompt_byte_count
    || renderDelegationPromptV3(manifest) !== prompt) warnings.push("CODEX_MANIFEST_PROMPT_BINDING_MISMATCH");
  return { integrity: { manifest_bound: warnings.length === 0 }, warnings };
}
