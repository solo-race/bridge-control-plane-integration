import { ZodError } from "zod";
import { AgentRunnerRunIdSchema, MAX_HANDOFF_BYTES } from "../delegation/artifact-contracts.js";
import { readRunEntries, readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { RepoReaderError } from "../runtime/errors.js";
import { parseCodexRunManifest } from "./codex-run-manifest.js";
import { codexRunPaths } from "./codex-run-paths.js";

export const MAX_LINEAGE_CHILDREN = 2 as const;
const MAX_LINEAGE_SCAN_ENTRIES = 1_000;

export async function countLineageChildren(root: string, version: 2 | 3, runId: string): Promise<number> {
  const entries = await readRunEntries(root);
  if (entries.length > MAX_LINEAGE_SCAN_ENTRIES) return MAX_LINEAGE_CHILDREN;
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !AgentRunnerRunIdSchema.safeParse(entry.name).success) continue;
    try {
      const raw = await readSafeRunArtifact(root, codexRunPaths(entry.name).manifestPath, MAX_HANDOFF_BYTES);
      if (!raw) continue;
      const manifest = parseCodexRunManifest(JSON.parse(raw));
      if (manifest.schema_version !== version) continue;
      const ancestor = manifest.schema_version === 2
        ? manifest.lineage?.parent_run_id
        : manifest.task.lineage?.root_run_id;
      if (ancestor === runId) count += 1;
    } catch (error) {
      // Ignore malformed unrelated manifests, not unexpected errors or failed scans.
      if (!(error instanceof SyntaxError || error instanceof ZodError
        || (error instanceof RepoReaderError && ["VALIDATION_ERROR", "AGENT_RUN_ARTIFACT_INVALID"].includes(error.code)))) throw error;
    }
  }
  return count;
}
