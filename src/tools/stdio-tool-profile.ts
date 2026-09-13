import { toolRegistry } from "./registry.js";
import type { ToolDefinition } from "./tool-definition.js";

/**
 * Consumer-facing tool exposure profile for the native stdio adapter.
 *
 * This is a filtered view of the canonical registry, not a second registry:
 * the `tier` metadata already owned by each tool definition decides exposure,
 * and order is inherited from `CANONICAL_TOOL_ORDER`. Specialist-package
 * capabilities stay reachable through the MCP HTTP adapter, which registers
 * the full registry and keeps the same policy enforcement.
 */
export const STDIO_TOOL_PROFILE: readonly ToolDefinition[] = toolRegistry.filter(
  (tool) => tool.tier === "default"
);
