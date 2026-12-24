import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { configExposureIssue } from "../config/store.js";
import { atomicWriteFile } from "../runtime/fs-helpers.js";
import type { RootRegistry } from "../services/root-registry.js";

// A separate HTTP/stdio Bridge does not inherit the runner service's environment.
// Only share selectors for the Plane store and worker configuration fingerprint.
// Never use an environment or a database path supplied by a repository artifact.
export const PLANE_ROUTING_KEYS = [
  "CODEX_WORKSPACE_BRIDGE_CONFIG", "CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_STATE_DB",
  "CODEX_HOME", "CODEX_MCP_PERMISSION_MODE", "CODEX_ALLOWED_ROOTS", "CODEX_PROJECTS_ROOT"
] as const;
export type PlaneRouting = Partial<Record<typeof PLANE_ROUTING_KEYS[number], string>>;

async function routingPath(registry: RootRegistry, repoId: string) {
  if (!registry.configPath || !registry.delegationRunner?.enabled) return;
  const config = await realpath(registry.configPath);
  const key = createHash("sha256").update(JSON.stringify([config, repoId])).digest("hex");
  const path = join(homedir(), ".local", "state", "codex-workspace", "steering", key + ".json");
  if (!await configExposureIssue(path, registry.list().map(repo => repo.root))) return path;
}

export async function recordSteeringRuntime(registry: RootRegistry, repoId: string, operationId: string) {
  const path = await routingPath(registry, repoId);
  if (!path) return;
  const routing = Object.fromEntries(PLANE_ROUTING_KEYS.map(key => [key, process.env[key]]));
  // One active run per checkout. Replace the previous binding, not a history of environments.
  await atomicWriteFile(path, JSON.stringify({ operationId, routing }), 0o600);
}

export async function readSteeringRuntime(
  registry: RootRegistry, repoId: string, operationId: string
): Promise<PlaneRouting | undefined> {
  const path = await routingPath(registry, repoId);
  if (!path) return;
  const binding = JSON.parse(await readFile(path, "utf8"));
  if (binding.operationId !== operationId) return;
  const routing: PlaneRouting = {};
  for (const key of PLANE_ROUTING_KEYS) {
    const value = binding.routing[key];
    if (value !== undefined && typeof value !== "string") return;
    routing[key] = value;
  }
  return routing;
}
