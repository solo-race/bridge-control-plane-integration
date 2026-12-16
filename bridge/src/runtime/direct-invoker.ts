import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { RepoReaderError } from "./errors.js";
import { createErrorEnvelope } from "./result-envelope.js";
import type { RuntimeContext } from "./context.js";
import { toolRegistry } from "../tools/registry.js";

export async function invokeTool(
  name: string,
  input: unknown,
  context: RuntimeContext
): Promise<CallToolResult> {
  const tool = toolRegistry.find((candidate) => candidate.name === name);
  if (!tool) {
    return createErrorEnvelope(new RepoReaderError("VALIDATION_ERROR", `Unknown tool name: ${name}`));
  }
  return tool.handler(input, context);
}
