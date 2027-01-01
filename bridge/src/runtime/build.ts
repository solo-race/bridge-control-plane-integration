import { printVersion, readInstalledBuild } from "./version.mjs";
import { z } from "zod";

// These fields can cross a repository-controlled supervisor file. Keep them
// bounded and path-free, and don't project arbitrary fields from worker data.
export const BuildSchema = z.object({
  version: z.string().max(100).regex(/^[\da-zA-Z.+-]+$/),
  release: z.string().max(100).regex(/^[\da-zA-Z.-]+$/).nullable(),
  sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).nullable(),
  dirty: z.boolean().nullable(),
  built_at: z.string().datetime().nullable()
}).strict();

export type Build = z.infer<typeof BuildSchema>;

// Load once at entry, never on a heartbeat. Source runs are not dist builds.
function installedBuild(): Build {
  return import.meta.url.endsWith(".ts")
    ? { version: "0.0.0-source", release: null, sha: null, dirty: null, built_at: null }
    : BuildSchema.parse(readInstalledBuild());
}

export const BUILD = installedBuild();

export function printBuild(argv: string[], stdout?: (line: string) => void) {
  return printVersion(argv, BUILD, stdout);
}

const ComponentSchema = z.object({
  running: z.array(BuildSchema),
  installed: BuildSchema.nullable(),
  state: z.enum(["current", "restart_required", "mixed", "unknown"])
}).strict();

export const BuildReportSchema = z.object({
  bridge: ComponentSchema,
  runner: ComponentSchema,
  worker: ComponentSchema.extend({ error: z.string().optional() }),
  mixed: z.boolean().nullable()
}).strict();

function buildKey({ sha, dirty, version, release, built_at }: Build) {
  return [sha, dirty, version, release, built_at].join(":");
}

function component(builds: (Build | null)[], installed: Build | null): z.infer<typeof ComponentSchema> {
  const running = [...new Map(builds.flatMap(build => build ? [[buildKey(build), build] as const] : [])).values()];
  const state = running.length > 1 ? "mixed"
    : !installed?.built_at || !running.length || builds.includes(null) ? "unknown"
    : buildKey(running[0]) === buildKey(installed) ? "current" : "restart_required";
  return { running, installed, state };
}

export function buildReport(bridge: Build | null, runners: (Build | null)[], workers?: {
  live: (Build | null)[]; installed?: Build; error?: string;
}) {
  const installed = installedBuild();
  const components = {
    bridge: component([bridge], installed),
    runner: component(runners, installed),
    worker: { ...component(workers?.live ?? [], workers?.installed ?? null), ...(workers?.error && { error: workers.error }) }
  };
  // Bridge and Plane may be compiled at different times from one revision.
  // Compare each to its own artifact, and compare source identities across them.
  const builds = Object.values(components).flatMap(item => item.running);
  const sources = new Set(builds.filter(build => build.sha).map(build => [build.sha, build.dirty, build.version].join(":")));
  const mixed = sources.size > 1 || Object.values(components).some(item => item.state === "mixed") ? true
    : Object.values(components).some(item => item.state === "unknown") || builds.some(build => !build.sha) ? null : false;
  return { ...components, mixed };
}
