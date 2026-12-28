import { z } from "zod";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { MAX_HANDOFF_BYTES } from "../delegation/artifact-contracts.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { CodexRunManifestV2Schema, type CodexRunManifestV2 } from "../legacy/codex-v2/manifest.js";
import { RepoReaderError } from "../runtime/errors.js";
import { codexRunPaths } from "./codex-run-paths.js";
import { parseDelegationManifestV3 } from "./delegation-v3-normalizer.js";

const CodexRunManifestV1Schema = z.object({
  schema_version: z.literal(1),
  repo_id: z.string().min(1),
  run_id: z.string().min(1),
  prompt_path: z.string().min(1),
  result_path: z.string().min(1),
  allowed_paths: z.array(z.string()).default([]),
  forbidden_paths: z.array(z.string()).default([])
}).passthrough();

export type { CodexRunManifestV2 };

export type CodexRunManifestV1 = z.infer<typeof CodexRunManifestV1Schema>;
export type CodexRunManifest = CodexRunManifestV1 | CodexRunManifestV2 | DelegationRunManifestV3;

export async function readCodexRunManifest(root: string, runId: string): Promise<CodexRunManifest | undefined> {
  const text = await readSafeRunArtifact(root, codexRunPaths(runId).manifestPath, MAX_HANDOFF_BYTES);
  return text === undefined ? undefined : parseCodexRunManifest(JSON.parse(text));
}

export function isMatchingV3Manifest(
  manifest: CodexRunManifest,
  repoId: string,
  runId: string
): manifest is DelegationRunManifestV3 {
  return manifest.schema_version === 3 && manifest.repo_id === repoId && manifest.run_id === runId;
}

export function parseCodexRunManifest(value: unknown): CodexRunManifest {
  if (typeof value !== "object" || value === null || !("schema_version" in value)) {
    throw unsupportedManifest();
  }
  const version = (value as { schema_version?: unknown }).schema_version;
  if (version === 1) return CodexRunManifestV1Schema.parse(value);
  if (version === 2) return CodexRunManifestV2Schema.parse(value);
  if (version === 3) return parseDelegationManifestV3(value);
  throw unsupportedManifest();
}

function unsupportedManifest(): RepoReaderError {
  return new RepoReaderError(
    "VALIDATION_ERROR",
    "Codex run manifest schema_version must be explicitly supported as version 1, 2, or 3."
  );
}
