import { CodeIntelligenceService } from "../services/code-intelligence-service.js";
import { createCodebaseMemoryClientFactory } from "../services/codebase-memory-client.js";
import { RootRegistry } from "../services/root-registry.js";
import { ServiceLogsService } from "../services/service-logs-service.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { RuntimeContext } from "./context.js";

/**
 * Construct the transport-neutral runtime context used by MCP and local tools.
 *
 * A missing config path intentionally preserves the server's existing empty
 * registry behavior. Callers that need a configured local runtime must resolve
 * a config path before calling this function.
 */
export async function createRuntimeContext(configPath?: string): Promise<RuntimeContext> {
  const registry = configPath
    ? await RootRegistry.fromFile(configPath)
    : await RootRegistry.fromConfig({ repos: [], limits: {} });
  const codeIntelligenceConfig = registry.codeIntelligence;
  const codeIntelligence = codeIntelligenceConfig
    ? new CodeIntelligenceService(
        createCodebaseMemoryClientFactory(codeIntelligenceConfig.executable),
        codeIntelligenceConfig.query_timeout_ms,
        codeIntelligenceConfig.index_timeout_ms
      )
    : undefined;
  // Service logs span repositories. Only the host operator can grant access.
  const serviceLogs = process.env.GPT_REPO_SERVICE_LOGS === "1" ? new ServiceLogsService() : undefined;
  return { registry, codeIntelligence, serviceLogs };
}

export function resolveServerConfigPath(env: NodeJS.ProcessEnv): string | undefined {
  return env.GPT_REPO_CONFIG ?? env.REPO_READER_CONFIG;
}

/**
 * Resolve the configuration used by the direct local process interface.
 * Explicit environment bindings remain relative to the caller's cwd, while
 * the fallback is anchored at the installed package root rather than at the
 * repository a caller happens to run from.
 */
export function resolveLocalConfigPath(
  env: NodeJS.ProcessEnv,
  moduleUrl: string,
  cwd = process.cwd()
): string {
  const configured = resolveServerConfigPath(env);
  if (configured) {
    return resolve(cwd, configured);
  }
  return fileURLToPath(new URL("../../config.local.json", moduleUrl));
}
