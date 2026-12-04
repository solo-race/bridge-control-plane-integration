import type { RuntimeContext } from "../runtime/context.js";
import type { ToolDefinition } from "./tool-definition.js";

type CatalogToolConfig = {
  title: string;
  description: string;
  inputSchema: ToolDefinition["inputSchema"]["shape"];
  outputSchema: ToolDefinition["outputSchema"]["shape"];
  annotations: ToolDefinition["annotations"];
};

export type CatalogToolRegistrar = {
  registerTool(
    name: string,
    config: CatalogToolConfig,
    handler: (args: unknown) => ReturnType<ToolDefinition["handler"]>
  ): unknown;
};

export function registerCatalogTool(server: CatalogToolRegistrar, context: RuntimeContext, tool: ToolDefinition): void {
  server.registerTool(
    tool.name,
    {
      title: tool.title,
      description: tool.description,
      inputSchema: tool.inputSchema.shape,
      outputSchema: tool.outputSchema.shape,
      annotations: tool.annotations
    },
    async (args) => tool.handler(args, context)
  );
}
