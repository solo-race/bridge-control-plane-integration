import { toolRegistry } from "./registry.js";
import type { ToolName } from "./contracts.js";

export const MUTATING_TOOL_NAMES = toolRegistry
  .filter((tool) => tool.annotations.readOnlyHint === false)
  .map((tool) => tool.name) satisfies ToolName[];
