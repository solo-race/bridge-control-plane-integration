import { realpath } from "node:fs/promises";
import { z } from "zod";
import { DelegationSupervisorStore, isOwnedProcessLive } from "../delegation/supervisor-store.js";
import { BUILD, BuildSchema, buildReport, type Build } from "../runtime/build.js";
import { ignoreArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { sha256 } from "../runtime/sha256.js";
import type { RootRegistry } from "../services/root-registry.js";
import { ControlPlaneClient } from "./control-plane-client.js";
import { resolveRunnerStartup } from "./runner-config.js";
import { planeRouting } from "./steering-runtime.js";

async function runnerBuild(registry: RootRegistry, repoId: string) {
  const state = await new DelegationSupervisorStore(registry.get(repoId).root).read().catch(ignoreArtifactReadError);
  const now = Date.now();
  return state?.repo_id === repoId && state.publisher_pid && Date.parse(state.heartbeat_at) <= now && isOwnedProcessLive(state, now)
    ? state.build ?? null : null;
}

const WorkerStatus = z.object({
  configFingerprint: z.string().min(1),
  serverBuild: BuildSchema.optional(),
  workers: z.array(z.object({
    configFingerprint: z.string().nullish(),
    effectiveStatus: z.string(),
    role: z.string(),
    build: BuildSchema.nullish()
  }))
});

async function workerBuilds(registry: RootRegistry) {
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.control_plane || !registry.configPath) return;
  const client = new ControlPlaneClient({
    executablePath: runner.control_plane.executable,
    runner: runner.provider,
    routing: planeRouting(registry.configPath),
    callTimeoutMs: Math.min(5_000, runner.control_plane.call_timeout_ms ?? 5_000)
  });
  try {
    await client.connect();
    const result = WorkerStatus.safeParse(await client.call("codex_get_worker_status", { runner: runner.provider, limit: 100 }));
    if (!result.success) return;
    // Never substitute the freshly launched MCP client's build for a heartbeat.
    const workers = result.data.workers.filter(row => row.role === "worker" && row.effectiveStatus === "running"
      && row.configFingerprint === result.data.configFingerprint);
    return { installed: result.data.serverBuild, live: workers.map(row => row.build ?? null) };
  } catch (error) {
    if (!(error instanceof RepoReaderError)) throw error;
    return;
  } finally {
    await client.close();
  }
}

async function httpBuild(configPath: string, env: NodeJS.ProcessEnv): Promise<Build | null> {
  const host = ["::1", "[::1]", "::"].includes(env.GPT_REPO_HOST ?? "") ? "[::1]" : "127.0.0.1";
  try {
    const response = await fetch(`http://${host}:${Number(env.PORT ?? 8787)}/health`, {
      redirect: "error", signal: AbortSignal.timeout(2000),
      headers: { "X-Bridge-Config": sha256(await realpath(configPath)) }
    });
    if (!response.ok) return null;
    const result = z.object({ name: z.literal("gpt-repo-mcp"), config_match: z.literal(true), build: BuildSchema })
      .safeParse(await response.json());
    return result.success ? result.data.build : null;
  } catch {
    return null; // No matching local HTTP process can be confirmed (e.g. stdio-only).
  }
}

export async function planeStatus(configPath: string, env: NodeJS.ProcessEnv) {
  const startup = await resolveRunnerStartup({ configPath });
  const bridge = await httpBuild(configPath, env);
  if (!startup.enabled) return buildReport(bridge, [], [], null);
  const runners = await Promise.all(startup.settings.repoIds.map(id => runnerBuild(startup.registry, id)));
  const workers = await workerBuilds(startup.registry);
  return buildReport(bridge, runners, workers?.live ?? [], workers?.installed ?? null);
}

export async function repoBuildStatus(registry: RootRegistry, repoId: string) {
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId)) return buildReport(BUILD, [], [], null);
  const workers = await workerBuilds(registry);
  return buildReport(BUILD, [await runnerBuild(registry, repoId)], workers?.live ?? [], workers?.installed ?? null);
}
