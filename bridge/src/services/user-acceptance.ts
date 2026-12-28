import { z } from "zod";
import type { CodexReviewResult, CodexReviewState } from "../contracts/codex-task.contract.js";
import { readSafeRunArtifact, writeSafeRunJson } from "../delegation/safe-artifact.js";
import { RepoReaderError } from "../runtime/errors.js";
import { codexRunPaths } from "./codex-run-paths.js";
import type { WritePolicy } from "./write-policy.js";

const DecisionSchema = z.object({
  repo_id: z.string(),
  run_id: z.string(),
  state_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(["accepted", "rejected"]),
  decided_at: z.string().datetime()
}).strict();

/** An operator decision is neither a product review by ChatGPT nor permission to commit. */
export async function readUserAcceptance(root: string, repoId: string, runId: string, state: CodexReviewState) {
  const text = await readSafeRunArtifact(root, codexRunPaths(runId).acceptancePath, 4096);
  if (text === undefined) return "pending" as const;
  let record;
  try {
    record = DecisionSchema.parse(JSON.parse(text));
  } catch (error) {
    if (!(error instanceof SyntaxError || error instanceof z.ZodError)) throw error;
    throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "User acceptance artifact is malformed.");
  }
  if (record.repo_id !== repoId || record.run_id !== runId) return "unavailable" as const;
  return state.status === "available" && state.state_sha256 === record.state_sha256 ? record.decision : "stale" as const;
}

// Only the local operator CLI can write this artifact; never take a model's
// assertion of user acceptance from a task, answer, report or attestation.
export async function recordUserAcceptance(
  root: string, policy: WritePolicy, review: CodexReviewResult, expectedState: string, decision: "accepted" | "rejected"
) {
  if (!review.outcomes || !review.integrity.manifest_bound || review.review_state.status !== "available"
    || review.review_state.state_sha256 !== expectedState) {
    throw new RepoReaderError("CODEX_REVIEW_STATE_MISMATCH", "Review the current runner result and supply its review_state.state_sha256.");
  }
  const record = DecisionSchema.parse({
    repo_id: review.repo_id, run_id: review.run_id, state_sha256: expectedState, decision, decided_at: new Date().toISOString()
  });
  const path = codexRunPaths(review.run_id).acceptancePath;
  policy.assertAllowed({ path, bytes: Buffer.byteLength(JSON.stringify(record, null, 2) + "\n"), action: "write" });
  await writeSafeRunJson(root, path, record);
  return record;
}
