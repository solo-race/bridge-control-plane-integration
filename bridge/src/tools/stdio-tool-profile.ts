import type { ToolName } from "./contracts.js";
import { toolRegistry } from "./registry.js";
import type { ToolDefinition } from "./tool-definition.js";

const delegationToolNames = new Set<ToolName>([
  "repo_prepare_codex_task",
  "repo_write_codex_task",
  "repo_agent_runs",
  "repo_agent_operation",
  "repo_codex_review",
  "repo_cancel_codex_task"
]);

/**
 * Preserve canonical order and definitions. Opt in only to task submission,
 * inspection and bound cancellation, not to the entire specialist delegation package.
 */
function stdioToolProfile(enableDelegation: boolean): readonly ToolDefinition[] {
  return toolRegistry.filter(
    (tool) => tool.tier === "default" || (enableDelegation && delegationToolNames.has(tool.name))
  );
}

export const STDIO_TOOL_PROFILE = stdioToolProfile(false);
export const STDIO_TOOL_PROFILE_WITH_DELEGATION = stdioToolProfile(true);
