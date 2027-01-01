import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { sha256 } from "../runtime/sha256.js";
import { configExposureIssue } from "../config/store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import type { RootRegistry } from "../services/root-registry.js";

// A separate HTTP/stdio Bridge does not inherit the runner service's environment.
// Only share selectors for the Plane store and worker configuration fingerprint.
// Never use an environment or a database path supplied by a repository artifact.
export const PLANE_ROUTING_KEYS = [
  "CODEX_WORKSPACE_BRIDGE_CONFIG", "CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_STATE_DB",
  "CODEX_HOME", "CODEX_MCP_PERMISSION_MODE", "CODEX_ALLOWED_ROOTS", "CODEX_PROJECTS_ROOT",
  "CODEX_MCP_DEFAULT_APPROVAL_POLICY", "CODEX_MCP_DEFAULT_SANDBOX", "CODEX_MCP_DEFAULT_SANDBOX_POLICY",
  "CODEX_MCP_ALLOWED_SANDBOXES", "CODEX_MCP_ALLOWED_APPROVAL_POLICIES",
  "CODEX_MCP_PI_BINARY"
] as const;
const BindingSchema = z.object({
  operationId: z.string().min(1),
  routing: z.partialRecord(z.enum(PLANE_ROUTING_KEYS), z.string())
});
export type PlaneRouting = z.infer<typeof BindingSchema>["routing"];
export const STEERING_WRITE_FAILED = "RUNNER_STEERING_RUNTIME_WRITE_FAILED";

export function planeRouting(configPath?: string): PlaneRouting {
  const routing: PlaneRouting = {};
  for (const key of PLANE_ROUTING_KEYS) {
    const value = process.env[key];
    if (value !== undefined) routing[key] = value;
  }
  if (configPath) routing.CODEX_WORKSPACE_BRIDGE_CONFIG = resolve(configPath);
  return routing;
}

async function routingPath(registry: RootRegistry, repoId: string) {
  if (!registry.configPath || !registry.delegationRunner?.enabled) return;
  const config = await realpath(registry.configPath);
  const key = sha256(JSON.stringify([config, repoId]));
  const path = join(homedir(), ".local", "state", "codex-workspace", "steering", key + ".json");
  if (!await configExposureIssue(path, registry.list().map(repo => repo.root))) return path;
}

export async function recordSteeringRuntime(
  registry: RootRegistry, repoId: string, operationId: string, routing = planeRouting(registry.configPath)
) {
  const path = await routingPath(registry, repoId);
  if (!path) return;
  // One active run per checkout. Replace the previous binding, not a history of environments.
  await atomicWriteFile(path, JSON.stringify({ operationId, routing }), 0o600);
}

/** Check the last known service selectors without adopting a path from a task. */
export async function checkMigrationRouting(registry: RootRegistry, env: NodeJS.ProcessEnv) {
  if (!registry.delegationRunner?.enabled) return;
  for (const id of registry.delegationRunner.repos) {
    const path = await routingPath(registry, id);
    if (!path) throw new Error("Cannot verify the private steering binding.");
    try {
      const { routing } = BindingSchema.parse(JSON.parse(await readFile(path, "utf8")));
      for (const key of ["CODEX_MCP_STATE_DB", "CODEX_CONTROL_PLANE_MCP_CONFIG"] as const) {
        if (routing[key] !== env[key]) throw new Error("Migration must use the Runner's state environment: " + key);
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }
}

export async function readSteeringRuntime(
  registry: RootRegistry, repoId: string, operationId: string
): Promise<PlaneRouting | undefined> {
  let path: string | undefined;
  try {
    path = await routingPath(registry, repoId);
    if (!path) return;
    const binding = BindingSchema.parse(JSON.parse(await readFile(path, "utf8")));
    if (binding.operationId !== operationId) return;
    // Older runners saved only environment overrides (sometimes {}). The
    // registry that keyed this file still owns the workspace grant.
    return { ...binding.routing, CODEX_WORKSPACE_BRIDGE_CONFIG: resolve(registry.configPath!) };
  } catch (error) {
    if (path && isNotFoundError(error)) return;
    throw new RepoReaderError("RUNNER_CONFIG_INVALID", "The private Plane steering binding is invalid or unreadable.");
  }
}
