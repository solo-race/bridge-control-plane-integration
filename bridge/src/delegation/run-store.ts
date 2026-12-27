import { open } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import { join } from "node:path";
import { ZodError } from "zod";
import {
  MAX_HANDOFF_BYTES,
  AgentRunnerEventSchema,
  AgentRunnerMetadataSchema,
  AgentRunnerRunIdSchema,
  AgentRunnerStatusSchema,
  LegacyAgentRunnerStatusV1Schema,
  type AgentRunnerEvent,
  type AgentRunnerEventInput,
  type AgentRunnerMetadata,
  type AgentRunnerStatus,
  type AgentRunnerStatusInput,
  type LegacyAgentRunnerStatusV1
} from "./artifact-contracts.js";
import { runPaths } from "../services/codex-run-paths.js";
import { isRecord } from "../runtime/is-record.js";
import { RepoReaderError } from "../runtime/errors.js";
import { parseCodexRunManifest, type CodexRunManifest } from "../services/codex-run-manifest.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { clockDate } from "./clock.js";
import { assertSafeRunDirectory, assertSafeRunWrite, readRunEntries, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";

export { runPaths };

const MAX_STATUS_BYTES = 256 * 1024;
const MAX_EVENTS_BYTES = 4 * 1024 * 1024;

export type DelegationRunRecord = {
  repo_id: string;
  run_id: string;
  manifest: CodexRunManifest;
  runner: AgentRunnerMetadata;
  run_dir: string;
  manifest_path: string;
  prompt_path: string;
  legacy_result_path?: string;
  result_json_path: string;
  status_path: string;
  events_path: string;
  lock_path: string;
  control_plane_path: string;
};

export type DelegationRunStoreOptions = {
  now?: () => Date;
};

export class DelegationRunStore {
  private readonly now: () => Date;

  constructor(private readonly root: string, options: DelegationRunStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Valid run directories in ascending run-id order. */
  async discoverRunIds(): Promise<string[]> {
    const entries = await readRunEntries(this.root);
    return entries
      .filter((entry) => entry.isDirectory() && AgentRunnerRunIdSchema.safeParse(entry.name).success)
      .map(({ name }) => name)
      .sort((a, b) => a.localeCompare(b));
  }

  async readRun(runId: string): Promise<DelegationRunRecord> {
    const paths = runPaths(runId);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    const rawManifest = await readSafeRunArtifact(this.root, paths.manifest_path, MAX_HANDOFF_BYTES);
    if (rawManifest === undefined) throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner manifest is missing.");
    let manifest: CodexRunManifest;
    try {
      manifest = parseCodexRunManifest(JSON.parse(rawManifest));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError || error instanceof RepoReaderError) {
        throw invalidArtifact(paths.manifest_path);
      }
      throw error;
    }
    if (manifest.run_id !== runId) {
      throw new RepoReaderError("RUNNER_RUN_ID_INVALID", "Runner manifest run_id does not match its directory.");
    }
    const { legacy_result_path, ...commonPaths } = paths;
    assertManifestPath(manifest.prompt_path, paths.prompt_path, "prompt_path");
    assertManifestPath(manifest.result_json_path, paths.result_json_path, "result_json_path");
    assertManifestPath(manifest.manifest_path, paths.manifest_path, "manifest_path");
    if (manifest.schema_version !== 3) {
      assertManifestPath(manifest.result_path, legacy_result_path, "legacy_result_path");
    }
    return {
      repo_id: manifest.repo_id,
      run_id: manifest.run_id,
      manifest,
      runner: AgentRunnerMetadataSchema.parse(manifest.schema_version === 3 ? manifest.task.runner : manifest.runner ?? { mode: "manual" }),
      ...commonPaths,
      ...(manifest.schema_version === 3 ? {} : { legacy_result_path })
    };
  }

  async writeStatus(input: Omit<AgentRunnerStatusInput, "schema_version" | "updated_at"> & { updated_at?: string; schema_version?: 2 }): Promise<AgentRunnerStatus> {
    const status = AgentRunnerStatusSchema.parse({
      schema_version: 2,
      ...input,
      updated_at: input.updated_at ?? clockDate(this.now).toISOString()
    });
    const path = runPaths(status.run_id).status_path;
    await writeSafeRunJson(this.root, path, status);
    return status;
  }

  async readStatus(runId: string): Promise<AgentRunnerStatus | undefined> {
    const { status_path } = runPaths(runId);
    const raw = await readSafeRunArtifact(this.root, status_path, MAX_STATUS_BYTES);
    if (raw === undefined) return undefined;
    try {
      const value = JSON.parse(raw) as unknown;
      if (isRecord(value) && value.schema_version === 1) {
        const legacy = LegacyAgentRunnerStatusV1Schema.parse(value);
        return normalizeLegacyStatus(legacy, await this.readRun(runId));
      }
      return AgentRunnerStatusSchema.parse(value);
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError || error instanceof RepoReaderError) {
        throw invalidArtifact(status_path);
      }
      throw error;
    }
  }

  async readEvents(runId: string, repoId?: string): Promise<AgentRunnerEvent[]> {
    const relativePath = runPaths(runId).events_path;
    const raw = await readSafeRunArtifact(this.root, relativePath, MAX_EVENTS_BYTES);
    if (raw === undefined || raw.length === 0) return [];

    const events: AgentRunnerEvent[] = [];
    for (const line of raw.split(/\r?\n/)) {
      if (line.length === 0) continue;
      try {
        const event = AgentRunnerEventSchema.parse(JSON.parse(line));
        if (event.run_id !== runId || repoId !== undefined && event.repo_id !== repoId) {
          throw invalidArtifact(relativePath);
        }
        events.push(event);
      } catch (error) {
        if (error instanceof RepoReaderError) throw error;
        if (error instanceof SyntaxError || error instanceof ZodError) {
          throw invalidArtifact(relativePath);
        }
        throw error;
      }
    }
    return events;
  }

  async appendEvent(input: Omit<AgentRunnerEventInput, "schema_version" | "timestamp"> & { timestamp?: string; schema_version?: 1 }): Promise<AgentRunnerEvent> {
    const event = AgentRunnerEventSchema.parse({
      schema_version: 1,
      ...input,
      timestamp: input.timestamp ?? clockDate(this.now).toISOString(),
      ...(input.summary === undefined ? {} : { summary: redactSensitiveText(input.summary) })
    });
    const { events_path } = runPaths(event.run_id);
    await assertSafeRunWrite(this.root, events_path);
    const line = `${JSON.stringify(event)}\n`;
    // Unlike an exclusive create, append may open an existing entry. Do not
    // block on a swapped FIFO, and charge the size of the actual open file.
    const handle = await open(
      join(this.root, events_path),
      fsConstants.O_WRONLY | fsConstants.O_APPEND | fsConstants.O_CREAT | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
      0o600
    );
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw invalidArtifact(events_path);
      if (stat.size + Buffer.byteLength(line, "utf8") > MAX_EVENTS_BYTES) {
        throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner event artifact exceeds its size limit.");
      }
      await handle.write(line, undefined, "utf8");
    } finally {
      await handle.close();
    }
    return event;
  }

  async appendEventIfAbsent(
    input: Omit<AgentRunnerEventInput, "schema_version" | "timestamp"> & { timestamp?: string; schema_version?: 1 }
  ): Promise<AgentRunnerEvent> {
    const existing = await this.readEvents(input.run_id, input.repo_id);
    const matching = existing.filter((event) =>
      event.repo_id === input.repo_id && event.run_id === input.run_id && event.event_type === input.event_type
    );
    if (matching.length > 1) {
      throw invalidArtifact(runPaths(input.run_id).events_path);
    }
    if (matching.length === 1) return matching[0]!;
    return this.appendEvent(input);
  }

}

function normalizeLegacyStatus(
  status: LegacyAgentRunnerStatusV1,
  run: DelegationRunRecord
): AgentRunnerStatus {
  const manifestVersion = run.manifest.schema_version;
  const reviewRequirement = manifestVersion === 3
    ? run.manifest.review_requirement
    : "legacy_unavailable" as const;
  const review = status.review
    ? {
        repo_codex_review: status.review.repo_codex_review,
        ...(manifestVersion === 3 ? {} : { legacy_repo_ship_review: status.review.repo_ship_review }),
        instructions: status.review.instructions
      }
    : undefined;
  return AgentRunnerStatusSchema.parse({
    schema_version: 2,
    manifest_version: manifestVersion,
    review_requirement: reviewRequirement,
    repo_id: status.repo_id,
    run_id: status.run_id,
    runner: status.runner,
    status: status.status,
    revision: status.revision,
    started_at: status.started_at,
    updated_at: status.updated_at,
    completed_at: status.completed_at,
    prompt_path: status.prompt_path,
    ...(manifestVersion === 3 || !run.legacy_result_path ? {} : { legacy_result_path: run.legacy_result_path }),
    result_json_path: run.result_json_path,
    result_found: status.result_found,
    head_before: status.head_before,
    head_after: status.head_after,
    worktree_fingerprint_before: status.worktree_fingerprint_before,
    worktree_fingerprint_after: status.worktree_fingerprint_after,
    changed_paths: status.changed_paths,
    validation: status.validation,
    commit: status.commit,
    ...(review ? { review } : {}),
    warnings: status.warnings
  });
}

function invalidArtifact(path: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner artifact is malformed or invalid.", {
    diagnostics: { path }
  });
}

function assertManifestPath(
  value: unknown,
  expectedPath: string,
  fieldName: "prompt_path" | "legacy_result_path" | "result_json_path" | "manifest_path"
): void {
  if (value !== undefined && value !== expectedPath) {
    throw new RepoReaderError("RUNNER_RUN_ID_INVALID", `Runner manifest ${fieldName} must stay within its run artifact directory.`);
  }
}
