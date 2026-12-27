import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { ZodError } from "zod";
import {
  AgentRunnerLockSchema,
  type AgentRunnerLock
} from "./artifact-contracts.js";
import { removeClaimedMarker } from "./marker.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact } from "./safe-artifact.js";
import { runPaths } from "../services/codex-run-paths.js";
import { clockDate } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAlreadyExistsOrLoop, isNotFoundError } from "../runtime/fs-helpers.js";

/** The lease is considered stale only after this implementation-owned interval. */
export const RUNNER_LOCK_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1_000;

const MAX_LOCK_BYTES = 16 * 1024;

export type RunnerLockOwnerInput = {
  repo_id: string;
  run_id: string;
  owner_id: string;
  pid?: number | null;
  hostname?: string | null;
};

export type RunnerLockOwnership = Pick<
  AgentRunnerLock,
  "repo_id" | "run_id" | "owner_id" | "lease_token"
>;

export type RunnerLockStoreOptions = {
  now?: () => Date;
};

/**
 * Persists the private runner lease for one repository root.
 *
 * The lock is deliberately returned as the internal AgentRunnerLock contract;
 * callers must not include it in public Delegation responses.
 */
export class RunnerLockStore {
  private readonly now: () => Date;

  constructor(private readonly root: string, options: RunnerLockStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Acquire a new lease, replacing an already-expired lease through the private replacement path. */
  async acquire(input: RunnerLockOwnerInput): Promise<AgentRunnerLock> {
    const lock = this.newLock(input);
    const paths = runPaths(input.run_id);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    await this.ensureReplacementAvailable(input.repo_id, input.run_id);

    if (await createExclusiveRunJson(this.root, paths.lock_path, lock)) return lock;

    let current: AgentRunnerLock | undefined;
    try {
      current = await this.read(input.repo_id, input.run_id);
    } catch (error) {
      if (!(error instanceof RepoReaderError && error.code === "AGENT_RUN_ARTIFACT_INVALID")) throw error;
      // Stage 2 historically reported any pre-existing or ambiguous lock as
      // active. Preserve that fail-closed public behavior while the store's
      // read method remains useful for direct artifact inspection.
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }

    if (current === undefined) {
      // A clean release may have won between the exclusive create and read.
      // Reconcile an orphaned replacement marker before retrying the create.
      await this.ensureReplacementAvailable(input.repo_id, input.run_id);
      if (await createExclusiveRunJson(this.root, paths.lock_path, lock)) return lock;
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }

    if (!this.isStale(current)) {
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }

    return this.replaceStale(current, lock);
  }

  /** Read and validate the private lock, returning undefined only when absent. */
  async read(repoId: string, runId: string): Promise<AgentRunnerLock | undefined> {
    const paths = runPaths(runId);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    return readLockArtifact(this.root, paths.lock_path, repoId, runId);
  }

  /** Determine staleness from the validated updated_at field only. */
  isStale(lock: AgentRunnerLock): boolean {
    return clockDate(this.now).getTime() - Date.parse(lock.updated_at) > RUNNER_LOCK_STALE_AFTER_MS;
  }

  /** Refresh only the lease identified by the exact repo/run/owner/token tuple. */
  async refresh(ownership: RunnerLockOwnership): Promise<AgentRunnerLock> {
    const paths = runPaths(ownership.run_id);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    await this.ensureReplacementAvailable(ownership.repo_id, ownership.run_id);
    const current = await this.readOwnedLock(ownership);
    if (current === undefined || !sameOwnership(current, ownership) || this.isStale(current)) {
      throw lockLost("refresh", "Runner lease is no longer owned by this caller.");
    }

    const refreshed = AgentRunnerLockSchema.parse({
      ...current,
      updated_at: clockDate(this.now).toISOString()
    });
    return this.replaceOwned(paths.lock_path, current, refreshed);
  }

  /** Remove a lease only when its repo/run/owner/token identity still matches. */
  async release(ownership: RunnerLockOwnership): Promise<void> {
    const paths = runPaths(ownership.run_id);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    await this.ensureReplacementAvailable(ownership.repo_id, ownership.run_id);
    const current = await this.readOwnedLock(ownership);
    if (current === undefined || !sameOwnership(current, ownership)) {
      throw lockLost("release", "Runner lease is no longer owned by this caller.");
    }

    const replacementPath = `${paths.lock_path}.replace`;
    // The replacement artifact is also a tiny per-run mutex. It prevents a
    // stale contender or another refresh from changing the lock between the
    // identity check and unlink.
    const marker = { ...current, updated_at: clockDate(this.now).toISOString() };
    if (!await createExclusiveRunJson(this.root, replacementPath, marker)) {
      throw lockLost("release", "Runner lease is busy or has changed.");
    }
    try {
      const latest = await this.read(ownership.repo_id, ownership.run_id);
      if (!isDeepStrictEqual(latest, current)) {
        throw lockLost("release", "Runner lease changed before release.");
      }
      await rm(join(this.root, paths.lock_path), { force: false });
    } catch (error) {
      if (isNotFoundError(error)) {
        throw lockLost("release", "Runner lease is no longer present.");
      }
      throw error;
    } finally {
      await this.releaseReplacement(replacementPath, marker);
    }
  }

  private newLock(input: RunnerLockOwnerInput): AgentRunnerLock {
    const timestamp = clockDate(this.now).toISOString();
    return AgentRunnerLockSchema.parse({
      schema_version: 1,
      repo_id: input.repo_id,
      run_id: input.run_id,
      owner_id: input.owner_id,
      lease_token: randomUUID(),
      pid: input.pid ?? null,
      hostname: input.hostname ?? null,
      acquired_at: timestamp,
      updated_at: timestamp
    });
  }

  private async readOwnedLock(ownership: RunnerLockOwnership): Promise<AgentRunnerLock | undefined> {
    try {
      return await this.read(ownership.repo_id, ownership.run_id);
    } catch (error) {
      if (error instanceof RepoReaderError && error.code === "AGENT_RUN_ARTIFACT_INVALID") {
        throw lockLost("identity", "Runner lease artifact is no longer valid.");
      }
      throw error;
    }
  }

  /**
   * Reconcile the private replacement marker before any operation that needs
   * the per-run mutex. A fresh marker is active protocol state; only a
   * validated stale marker may be atomically quarantined and removed.
   */
  private async ensureReplacementAvailable(repoId: string, runId: string): Promise<void> {
    const paths = runPaths(runId);
    const markerRelativePath = `${paths.lock_path}.replace`;
    const observed = await readLockArtifact(this.root, markerRelativePath, repoId, runId);
    if (observed === undefined) return;
    if (!this.isStale(observed)) {
      throw lockActive("stale_replacement_in_progress", "Delegation run is already owned by a runner.");
    }

    const recovered = await removeClaimedMarker(this.root, markerRelativePath, observed,
      (path) => readLockArtifact(this.root, path, repoId, runId), (marker) => this.isStale(marker));
    if (!recovered) {
      throw lockActive("stale_replacement_changed", "Delegation run is already owned by a runner.");
    }
  }

  private async releaseReplacement(relativePath: string, marker: AgentRunnerLock): Promise<void> {
    await removeClaimedMarker(this.root, relativePath, marker,
      (path) => readLockArtifact(this.root, path, marker.repo_id, marker.run_id));
  }

  private async replaceStale(
    observed: AgentRunnerLock,
    replacement: AgentRunnerLock
  ): Promise<AgentRunnerLock> {
    const paths = runPaths(replacement.run_id);
    const replacementRelativePath = `${paths.lock_path}.replace`;
    if (!await createExclusiveRunJson(this.root, replacementRelativePath, replacement)) {
      throw lockActive("stale_replacement_in_progress", "Delegation run is already owned by a runner.");
    }

    try {
      // Recheck the observed lease under the replacement mutex, just before rename.
      const latest = await this.read(replacement.repo_id, replacement.run_id);
      if (latest === undefined || !isDeepStrictEqual(latest, observed) || !this.isStale(latest)) {
        throw lockActive("lock_changed", "Delegation run is already owned by a runner.");
      }

      await rename(
        join(this.root, replacementRelativePath),
        join(this.root, paths.lock_path)
      );
    } catch (error) {
      await this.releaseReplacement(replacementRelativePath, replacement);
      if (isAlreadyExistsOrLoop(error)) {
        throw lockActive("lock_changed", "Delegation run is already owned by a runner.");
      }
      throw error;
    }
    // The rename consumed our marker. A new one at that path belongs to someone else.
    const acquired = await this.read(replacement.repo_id, replacement.run_id);
    if (!isDeepStrictEqual(acquired, replacement)) {
      throw lockLost("replacement", "Runner lease replacement could not be verified.");
    }
    return replacement;
  }

  private async replaceOwned(
    lockPath: string,
    observed: AgentRunnerLock,
    replacement: AgentRunnerLock
  ): Promise<AgentRunnerLock> {
    const replacementRelativePath = `${lockPath}.replace`;
    if (!await createExclusiveRunJson(this.root, replacementRelativePath, replacement)) {
      throw lockLost("refresh", "Runner lease is busy or has changed.");
    }
    try {
      const latest = await this.read(observed.repo_id, observed.run_id);
      if (!isDeepStrictEqual(latest, observed)) {
        throw lockLost("refresh", "Runner lease changed before refresh.");
      }
      await rename(join(this.root, replacementRelativePath), join(this.root, lockPath));
    } catch (error) {
      await this.releaseReplacement(replacementRelativePath, replacement);
      throw error;
    }
    const refreshed = await this.read(observed.repo_id, observed.run_id);
    if (!isDeepStrictEqual(refreshed, replacement)) {
      throw lockLost("refresh", "Runner lease refresh could not be verified.");
    }
    return replacement;
  }
}

async function readLockArtifact(
  root: string,
  path: string,
  repoId: string,
  runId: string
): Promise<AgentRunnerLock | undefined> {
  const raw = await readSafeRunArtifact(root, path, MAX_LOCK_BYTES);
  if (raw === undefined) return undefined;
  try {
    const lock = AgentRunnerLockSchema.parse(JSON.parse(raw));
    if (lock.repo_id !== repoId || lock.run_id !== runId) throw invalidLock(path);
    return lock;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) throw invalidLock(path);
    throw error;
  }
}

function sameOwnership(a: AgentRunnerLock, b: RunnerLockOwnership): boolean {
  return a.repo_id === b.repo_id
    && a.run_id === b.run_id
    && a.owner_id === b.owner_id
    && a.lease_token === b.lease_token;
}

function invalidLock(path: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner lock artifact is malformed or unsafe.", {
    diagnostics: { path }
  });
}

export function lockActive(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_ACTIVE", message, { diagnostics: { reason } });
}

function lockLost(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_LOST", message, { diagnostics: { reason } });
}

export function isRunnerLockActive(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_ACTIVE";
}

export function isRunnerLockLost(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_LOST";
}
