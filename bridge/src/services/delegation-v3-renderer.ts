import type { QueuedDelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";

type Handoff = Pick<QueuedDelegationRunManifestV3, "task" | "authorization" | "task_sha256" | "baseline_sha256">;

// The request is opaque. Show the already resolved permissions, never derive
// them from the request or from the previous conversation.
export function renderDelegationPromptV3({ task, authorization, task_sha256, baseline_sha256 }: Handoff): string {
  return [
    `Run: ${task.run_id}`,
    `Allowed changes: ${JSON.stringify(authorization.effective_scope)}`,
    `Forbidden paths: ${JSON.stringify(authorization.effective_forbidden_paths)}`,
    "Repository and runtime permissions still apply. Do not edit .chatgpt/**, push or deploy.",
    "Report the outcome in your final response. The runner records the execution.",
    `<!-- task:${task_sha256} baseline:${baseline_sha256} -->`,
    "",
    task.prompt
  ].join("\n");
}
