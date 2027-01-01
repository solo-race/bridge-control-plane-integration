import { resolve } from "node:path";
import { ZodError } from "zod";
import {
  hasControlCharacters,
  RepoReaderConfigSchema,
  type DelegationRunnerConfig,
  type ValidatedRepoReaderConfig
} from "../config/schema.js";
import { resolveConfigPath } from "../config/path.mjs";
import { readConfigDocument } from "../config/store.js";
import { runnerProjectIdIssue, runnerRepoIssue } from "../config/validation.js";
import { RUNNER_LOCK_STALE_AFTER_MS } from "../delegation/runner-lock-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hasFsErrorCode, isAbsoluteHostPath, isNotFoundError } from "../runtime/fs-helpers.js";
import { RootRegistry } from "../services/root-registry.js";
import { planeRouting, type PlaneRouting } from "./steering-runtime.js";

/** Mirrors the control-plane client default for one request/response exchange. */
const DEFAULT_CALL_TIMEOUT_MS = 30_000;
const CONFIG_FIELD_PREFIX = "delegation_runner";
const FIELD_SEGMENT_PATTERN = /^[a-z0-9_]+$/;
const MAX_FIELD_SEGMENT_LENGTH = 40;
const MAX_FIELD_SEGMENTS = 3;

/** Bounded reason vocabulary for configuration fields the schema already shapes. */
const FIELD_REASONS: Record<string, string> = {
  provider: "unsupported_provider",
  "control_plane.executable": "invalid_executable",
  "control_plane.call_timeout_ms": "out_of_range",
  repos: "invalid_repo",
  max_concurrent_tasks: "out_of_range",
  scan_interval_ms: "out_of_range",
  poll_interval_ms: "out_of_range",
  heartbeat_interval_ms: "out_of_range",
  supervisor_stale_after_ms: "out_of_range"
};

export type RunnerStartupSource = {
  configPath: string;
  controlPlaneExecutablePath?: string;
};

export type DelegationRunnerSettings = {
  provider: DelegationRunnerConfig["provider"];
  repoIds: string[];
  maxConcurrentTasks: number;
  controlPlane: { executablePath: string; callTimeoutMs: number; routing?: PlaneRouting };
  scanIntervalMs: number;
  pollIntervalMs: number;
  heartbeatIntervalMs: number;
  supervisorStaleAfterMs: number;
};

type RunnerStartupDisabled = {
  enabled: false;
  reason: "missing_configuration" | "disabled";
  configPath: string;
};

export type RunnerStartupEnabled = {
  enabled: true;
  configPath: string;
  registry: RootRegistry;
  settings: DelegationRunnerSettings;
};

type RunnerStartup = RunnerStartupDisabled | RunnerStartupEnabled;

/**
 * Resolve the startup snapshot for the Delegation runner daemon.
 *
 * The configuration document is read once through the strict project schema so
 * the `delegation_runner` block is validated instead of silently stripped by the
 * non-strict registry schema. A missing document, or one that does not enable
 * the runner, resolves to a disabled startup and performs no side effect.
 */
export async function resolveRunnerStartup(source: RunnerStartupSource): Promise<RunnerStartup> {
  // The daemon always receives an explicit configuration path; the shared
  // resolver only normalizes a relative path against the process working directory.
  const configPath = resolveConfigPath({ cliConfigPath: source.configPath, env: {}, cwd: process.cwd() });
  const workspaceConfig = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
  if (workspaceConfig !== undefined && workspaceConfig !== configPath) {
    throw invalidConfiguration("config", "workspace_mismatch");
  }

  let document: unknown;
  try {
    document = await readConfigDocument(configPath);
  } catch (error) {
    if (isNotFoundError(error)) {
      return { enabled: false, reason: "missing_configuration", configPath };
    }
    if (hasFsErrorCode(error, "EACCES", "EPERM")) {
      throw invalidConfiguration("config", "permission_denied");
    }
    throw invalidConfiguration("config", error instanceof SyntaxError ? "invalid_json" : "unreadable_config");
  }

  const config = parseConfigDocument(document);
  const runner = config.delegation_runner;
  if (runner === undefined || runner.enabled !== true) {
    return { enabled: false, reason: "disabled", configPath };
  }

  const registry = await buildRegistry(config, configPath);
  const settings = resolveSettings(runner, source.controlPlaneExecutablePath, registry);
  if (runnerProjectIdIssue(config, settings.repoIds)) {
    throw invalidConfiguration("repos", "duplicate_project_id");
  }
  // A registered root can be downgraded after it joined the runner.
  if (settings.repoIds.some(id => runnerRepoIssue(config, id))) {
    throw invalidConfiguration("repos", "artifact_writes_denied");
  }
  const routing = planeRouting(configPath);
  for (const path of [routing.CODEX_MCP_STATE_DB, routing.CODEX_CONTROL_PLANE_MCP_CONFIG, routing.CODEX_HOME]) {
    if (path !== undefined && !isAbsoluteHostPath(path)) throw invalidConfiguration("control_plane", "not_absolute");
  }
  settings.controlPlane.routing = routing;
  return { enabled: true, configPath, registry, settings };
}

function parseConfigDocument(document: unknown): ValidatedRepoReaderConfig {
  try {
    return RepoReaderConfigSchema.parse(document);
  } catch (error) {
    if (error instanceof ZodError) {
      throw invalidConfiguration(...zodDiagnostics(error));
    }
    throw invalidConfiguration("config", "invalid_config");
  }
}

async function buildRegistry(config: ValidatedRepoReaderConfig, configPath: string): Promise<RootRegistry> {
  try {
    return await RootRegistry.fromConfig(config, configPath, true);
  } catch (error) {
    if (error instanceof RepoReaderError && error.diagnostics.reason === "CONFIG_IN_EXPOSED_ROOT") {
      throw invalidConfiguration("config", "config_in_exposed_root");
    }
    if (error instanceof RepoReaderError && error.code === "UNKNOWN_REPO") {
      throw invalidConfiguration("repos", "unknown_repo");
    }
    // The registry canonicalizes every approved root, so an unavailable or
    // malformed path stays a bounded startup failure.
    throw invalidConfiguration("repos", "unavailable_repo_root");
  }
}

function resolveSettings(
  runner: DelegationRunnerConfig,
  controlPlaneExecutablePath: string | undefined,
  registry: RootRegistry
): DelegationRunnerSettings {
  const repoIds = resolveRepoIds(runner.repos);
  const executablePath = resolveExecutablePath(runner.control_plane?.executable, controlPlaneExecutablePath);

  if (runner.supervisor_stale_after_ms < 2 * runner.heartbeat_interval_ms) {
    throw invalidConfiguration("supervisor_stale_after_ms", "incompatible_thresholds");
  }
  if (runner.heartbeat_interval_ms > RUNNER_LOCK_STALE_AFTER_MS / 2) {
    throw invalidConfiguration("heartbeat_interval_ms", "incompatible_thresholds");
  }

  for (const repoId of repoIds) {
    // Fail closed: a deleted or unknown repository stops the daemon at startup
    // instead of being skipped as incidental work.
    try {
      registry.get(repoId);
    } catch (error) {
      if (error instanceof RepoReaderError && error.code === "UNKNOWN_REPO") {
        throw invalidConfiguration("repos", "unknown_repo");
      }
      throw error;
    }
  }

  return {
    provider: runner.provider,
    repoIds,
    maxConcurrentTasks: runner.max_concurrent_tasks,
    controlPlane: {
      executablePath,
      callTimeoutMs: runner.control_plane?.call_timeout_ms ?? DEFAULT_CALL_TIMEOUT_MS
    },
    scanIntervalMs: runner.scan_interval_ms,
    pollIntervalMs: runner.poll_interval_ms,
    heartbeatIntervalMs: runner.heartbeat_interval_ms,
    supervisorStaleAfterMs: runner.supervisor_stale_after_ms
  };
}

function resolveRepoIds(repoIds: string[]): string[] {
  if (repoIds.length === 0) {
    throw invalidConfiguration("repos", "missing_repos");
  }

  const seen = new Set<string>();
  for (const repoId of repoIds) {
    if (seen.has(repoId)) {
      throw invalidConfiguration("repos", "duplicate_repo");
    }
    seen.add(repoId);
  }
  return [...repoIds];
}

/**
 * Shared-runtime executable selection. Repository opt-in stays separate: this
 * only resolves the process-wide control-plane path from the two allowed
 * sources and rejects silent disagreement between them.
 */
function resolveExecutablePath(
  configuredPath: string | undefined,
  controlPlaneExecutablePath: string | undefined
): string {
  const candidates = [configuredPath, controlPlaneExecutablePath]
    .filter((candidate): candidate is string => candidate !== undefined);
  if (candidates.length === 0) {
    throw invalidConfiguration("control_plane.executable", "missing_control_plane");
  }

  for (const candidate of candidates) {
    if (!isAbsoluteHostPath(candidate)) {
      throw invalidConfiguration("control_plane.executable", "not_absolute");
    }
    if (hasControlCharacters(candidate)) {
      throw invalidConfiguration("control_plane.executable", "invalid_executable");
    }
  }

  const resolvedPaths = candidates.map((candidate) => resolve(candidate));
  if (resolvedPaths.length > 1) {
    const [configured, fromCli] = resolvedPaths;
    const equal = process.platform === "win32"
      ? configured.toLowerCase() === fromCli.toLowerCase()
      : configured === fromCli;
    if (!equal) {
      throw invalidConfiguration("control_plane.executable", "conflict");
    }
  }
  return resolvedPaths[0];
}

/** Bounded field name plus short snake_case reason for a rejected configuration document. */
function zodDiagnostics(error: ZodError): [field: string, reason: string] {
  const unknownKeyIssue = error.issues.find((issue) => issue.code === "unrecognized_keys");
  if (unknownKeyIssue !== undefined) {
    const [unknownKey] = unknownKeyIssue.keys;
    return [boundedFieldName(unknownKey ?? CONFIG_FIELD_PREFIX), "unknown_key"];
  }

  const [issue] = error.issues;
  if (issue === undefined) {
    return [CONFIG_FIELD_PREFIX, "invalid_value"];
  }

  const field = boundedFieldName(
    issue.path
      .map((segment) => String(segment))
      .filter((segment) => segment !== CONFIG_FIELD_PREFIX && !/^\d+$/.test(segment))
      .join(".")
  );
  if (issue.code === "too_small" || issue.code === "too_big") return [field, "out_of_range"];
  if (issue.code === "invalid_type") return [field, "invalid_type"];
  return [field, FIELD_REASONS[field] ?? "invalid_value"];
}

function boundedFieldName(candidate: string): string {
  const segments = candidate.split(".").filter((segment) => segment.length > 0);
  const bounded = segments.length > 0
    && segments.length <= MAX_FIELD_SEGMENTS
    && segments.every((segment) => segment.length <= MAX_FIELD_SEGMENT_LENGTH && FIELD_SEGMENT_PATTERN.test(segment));
  return bounded ? segments.join(".") : CONFIG_FIELD_PREFIX;
}

/**
 * Configuration errors carry only a bounded field name and a short snake_case
 * reason, so diagnostics never echo operator-supplied values or file paths.
 */
function invalidConfiguration(field: string, reason: string): RepoReaderError {
  const boundedField = boundedFieldName(field);
  return new RepoReaderError(
    "RUNNER_CONFIG_INVALID",
    `Invalid ${CONFIG_FIELD_PREFIX} configuration: ${boundedField} (${reason}).`,
    { diagnostics: { field: boundedField, reason } }
  );
}
