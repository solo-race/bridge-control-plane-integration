import { realpath } from "node:fs/promises";
import { z } from "zod";
import { DelegationSupervisorStore, isOwnedProcessLive } from "../delegation/supervisor-store.js";
import { BUILD, buildReport } from "../runtime/build.js";
import { BuildSchema } from "../runtime/build-schema.mjs";
import { ignoreArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { isRecord } from "../runtime/is-record.js";
import { resolveServerHost } from "../runtime/network-boundary.js";
import { sha256 } from "../runtime/sha256.js";
import type { RootRegistry } from "../services/root-registry.js";
import { ControlPlaneClient } from "./control-plane-client.js";
import { resolveRunnerStartup } from "./runner-config.js";
import { planeRouting } from "./steering-runtime.js";

async function runnerBuild(registry: RootRegistry, repoId: string) {
  const state = await new DelegationSupervisorStore(registry.get(repoId).root).read().catch(ignoreArtifactReadError);
  const now = Date.now();
  // The ownership fence conservatively treats missing PIDs and future
  // timestamps as live. Neither can attest to a running build.
  return state?.repo_id === repoId && state.publisher_pid && Date.parse(state.heartbeat_at) <= now && isOwnedProcessLive(state, now)
    ? state.build ?? null : null;
}

// Pre-aggregate Plane servers return only one bounded page, without a cursor.
const workerPageLimit = 100;
const WorkerStatus = z.object({
  serverBuild: BuildSchema,
  liveWorkerBuilds: z.array(BuildSchema.nullable())
}).or(z.object({
  serverBuild: BuildSchema,
  liveWorkerBuilds: z.never().optional(),
  configFingerprint: z.string().min(1),
  workers: z.array(z.object({
    role: z.string(), effectiveStatus: z.string(), configFingerprint: z.string().nullish(),
    build: BuildSchema.nullable()
  }))
}));

function workerReport(status: z.infer<typeof WorkerStatus>) {
  const installed = status.serverBuild;
  if (status.liveWorkerBuilds) return { installed, live: status.liveWorkerBuilds };
  const live = status.workers
    .filter(row => row.role === "worker" && row.effectiveStatus === "running"
      && row.configFingerprint === status.configFingerprint)
    .map(row => row.build);
  // A full legacy page cannot rule out other builds. Keep confirmed identities.
  return status.workers.length >= workerPageLimit
    ? { installed, live: [...live, null], error: "WORKER_PAGE_LIMIT" }
    : { installed, live };
}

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
    const result = WorkerStatus.safeParse(await client.call("codex_get_worker_status", {
      runner: runner.provider, limit: workerPageLimit
    }));
    if (!result.success) return { live: [], error: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID" };
    // Never substitute the freshly launched MCP client's build for a heartbeat.
    return workerReport(result.data);
  } catch (error) {
    if (!(error instanceof RepoReaderError)) throw error;
    return { live: [], error: error.code };
  } finally {
    await client.close();
  }
}

async function httpBuild(configPath: string, env: NodeJS.ProcessEnv) {
  const host = resolveServerHost(env);
  const address = host === "0.0.0.0" ? "127.0.0.1" : host === "::" ? "::1" : host;
  const urlHost = address.includes(":") ? `[${address}]` : address;
  const digest = sha256(await realpath(configPath));
  const signal = AbortSignal.timeout(2000);
  try {
    const response = await fetch(`http://${urlHost}:${Number(env.PORT ?? 8787)}/health`, {
      redirect: "error", signal, headers: { "X-Bridge-Config": digest }
    });
    if (!response.ok) return { error: `HTTP_${response.status}` };
    const result = z.object({ name: z.literal("gpt-repo-mcp"), config_match: z.boolean(), build: BuildSchema.nullable() })
      .safeParse(await response.json());
    if (!result.success) return { error: "INVALID_HEALTH_RESPONSE" };
    return result.data.config_match ? { build: result.data.build } : { error: "CONFIG_MISMATCH" };
  } catch (error) {
    if (error instanceof SyntaxError) return { error: "INVALID_HEALTH_JSON" };
    if (signal.aborted) return { error: "HEALTH_TIMEOUT" };
    if (error instanceof TypeError && isRecord(error.cause) && typeof error.cause.code === "string") {
      return { error: error.cause.code };
    }
    throw error;
  }
}

export async function planeStatus(configPath: string, env: NodeJS.ProcessEnv) {
  const startup = await resolveRunnerStartup({ configPath });
  const bridge = await httpBuild(configPath, env);
  const runners = startup.enabled ? await Promise.all(startup.settings.repoIds.map(id => runnerBuild(startup.registry, id))) : [];
  const workers = startup.enabled ? await workerBuilds(startup.registry) : undefined;
  const report = buildReport(bridge.build ?? null, runners, workers);
  return bridge.error ? { ...report, bridge: { ...report.bridge, error: bridge.error } } : report;
}

export async function repoBuildStatus(registry: RootRegistry, repoId: string) {
  const runner = registry.delegationRunner;
  if (!runner?.enabled || !runner.repos.includes(repoId)) return buildReport(BUILD, []);
  const workers = await workerBuilds(registry);
  return buildReport(BUILD, [await runnerBuild(registry, repoId)], workers);
}
