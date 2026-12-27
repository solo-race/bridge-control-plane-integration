import { z } from "zod";
import type { RuntimeContext } from "../runtime/context.js";
import type { ErrorEnvelope } from "../runtime/result-envelope.js";
import { toolRegistry } from "./registry.js";
import type { ToolDefinition } from "./tool-definition.js";

export const MCP_SERVER_INFO = { name: "gpt-repo-mcp", version: "0.1.0" };

const StructuredErrorSchema = z.object({
  ok: z.literal(false),
  error: z.object({
    code: z.string(),
    message: z.string(),
    retryable: z.boolean(),
    diagnostics: z.record(z.string(), z.unknown()).optional()
  })
}) satisfies z.ZodType<ErrorEnvelope["structuredContent"]>;

function registrationOutputSchema(tool: ToolDefinition) {
  const success = z.object(tool.outputSchema.shape);
  if (![
    "repo_git_fetch", "repo_git_pull", "repo_git_push",
    "repo_download_file", "repo_upload_file", "repo_cancel_codex_task",
    "repo_prepare_codex_task", "repo_write_codex_task", "repo_steer_codex_turn"
  ].includes(tool.name)) return success;

  // The SDK server requires an object and validates only successes. Clients that
  // call tools/list also validate structured errors. Publish both shapes without
  // weakening validation of a successful result or changing the service types.
  const { anyOf } = z.toJSONSchema(z.union([success, StructuredErrorSchema]), { target: "draft-7" });
  return success.meta({ properties: undefined, required: undefined, additionalProperties: undefined, anyOf });
}

function registrationConfig(tool: ToolDefinition) {
  return {
    title: tool.title,
    description: tool.description,
    // Raw shapes retain legacy stripping; opt-in tools preserve the schema's unknown-key policy.
    inputSchema: tool.preserveInputSchema ? tool.inputSchema : z.object(tool.inputSchema.shape),
    outputSchema: registrationOutputSchema(tool),
    annotations: tool.annotations
  };
}

const catalogConfigs = new Map(toolRegistry.map((tool) => [tool, registrationConfig(tool)]));

// SDK 1.x passes the signal directly; the stateless SDK uses its request context.
type ToolRequest = { signal: AbortSignal } | { mcpReq: { signal: AbortSignal } };

type CatalogToolRegistrar = {
  registerTool(
    name: string,
    config: ReturnType<typeof registrationConfig>,
    handler: (args: unknown, request: ToolRequest) => ReturnType<ToolDefinition["handler"]>
  ): unknown;
};

export function registerMcpTools(
  server: CatalogToolRegistrar,
  context: RuntimeContext,
  tools: readonly ToolDefinition[] = toolRegistry
): void {
  for (const tool of tools) {
    server.registerTool(tool.name, catalogConfigs.get(tool) ?? registrationConfig(tool), (args, request) =>
      tool.handler(args, context, "mcpReq" in request ? request.mcpReq.signal : request.signal));
  }
}
