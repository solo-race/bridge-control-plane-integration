import { z } from "zod";
import type { RuntimeContext } from "../runtime/context.js";
import { toolRegistry } from "./registry.js";
import type { ToolDefinition } from "./tool-definition.js";

export const MCP_SERVER_INFO = { name: "gpt-repo-mcp", version: "0.1.0" };

function registrationConfig(tool: ToolDefinition) {
  return {
    title: tool.title,
    description: tool.description,
    // Preserve the legacy raw-shape semantics except where the caller must not supply a target.
    inputSchema: tool.name === "repo_steer_codex_turn" ? tool.inputSchema : z.object(tool.inputSchema.shape),
    outputSchema: z.object(tool.outputSchema.shape),
    annotations: tool.annotations
  };
}

const catalogConfigs = new Map(toolRegistry.map((tool) => [tool, registrationConfig(tool)]));

type CatalogToolRegistrar = {
  registerTool(
    name: string,
    config: ReturnType<typeof registrationConfig>,
    handler: (args: unknown) => ReturnType<ToolDefinition["handler"]>
  ): unknown;
};

export function registerMcpTools(
  server: CatalogToolRegistrar,
  context: RuntimeContext,
  tools: readonly ToolDefinition[] = toolRegistry
): void {
  for (const tool of tools) {
    server.registerTool(tool.name, catalogConfigs.get(tool) ?? registrationConfig(tool), (args) => tool.handler(args, context));
  }
}
