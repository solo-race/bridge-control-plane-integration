import type { QueuedDelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";

type Handoff = Pick<QueuedDelegationRunManifestV3, "task" | "authorization" | "task_sha256" | "baseline_sha256">;
const CHECKOUT_RULE = "Work only on the branch in this checkout. Never create or manage worktrees or move work to another checkout, even if the request asks for it.";

// The request is opaque. Show the already resolved permissions, never derive
// them from the request or from the previous conversation.
export function renderDelegationPromptV3({ task, authorization, task_sha256, baseline_sha256 }: Handoff): string {
  const { git } = authorization;
  const exclusions = JSON.stringify(authorization.effective_forbidden_paths);
  // Older queued prompts are integrity-checked byte for byte.
  const permissions = git ? [
    `Forbidden file paths (direct edits): ${exclusions}`,
    CHECKOUT_RULE,
    git.commit
      ? `Git writes: only ordinary commits of this task's allowed changes, at most ${git.max_paths_per_operation} paths per operation. Stage explicit files with git add -- <paths>. Verify the staged diff contains only your changes before git commit. Never include pre-existing or unrelated changes. Git itself may update .git metadata for these operations.`
      : "No Git writes: do not stage or commit changes.",
    "Repository and runtime permissions still apply. Never edit .git or .chatgpt directly. Do not push, deploy, force, amend, reset, rebase, rewrite history or change Git configuration."
  ] : [
    `Forbidden paths: ${exclusions}`,
    "Repository and runtime permissions still apply. Do not edit .chatgpt/**, push or deploy."
  ];
  return [
    `Run: ${task.run_id}`,
    `Allowed changes: ${JSON.stringify(authorization.effective_scope)}`,
    ...permissions,
    "Report the outcome in your final response. The runner records the execution.",
    `<!-- task:${task_sha256} baseline:${baseline_sha256} -->`,
    "",
    task.prompt
  ].join("\n");
}

export function matchesDelegationPromptV3(manifest: QueuedDelegationRunManifestV3, prompt: string) {
  const current = renderDelegationPromptV3(manifest);
  // Early Git grants predate branch binding. Accept only that exact template;
  // the outer submission message enforces the same checkout rule for both.
  return current === prompt || (manifest.baseline.branch === undefined && !!manifest.authorization.git
    && current.replace(CHECKOUT_RULE + "\n", "") === prompt);
}
