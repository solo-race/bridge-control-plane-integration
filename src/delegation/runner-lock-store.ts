import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, readFile, realpath, rename, rm } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { ZodError } from "zod";
import {
  AgentRunnerLockSchema,
  type AgentRunnerLock
} from "./artifact-contracts.js";
import { assertSafeRunDirectory } from "./safe-artifact.js";
import { runPaths } from "./run-store.js";
import { RepoReaderError } from "../runtime/errors.js";

/** The lease is considered stale only after this implementation-owned interval. */
export const RUNNER_LOCK_STALE_AFTER_MS = 7 * 24 * 60 * 60 * 1_000;

/** The cadence intended for future lease heartbeats. Callers cannot configure it. */
export const RUNNER_LOCK_REFRESH_INTERVAL_MS = 24 * 60 * 60 * 1_000;

// Keep the longer names available to code that refers to the artifact as an
// agent-runner lock rather than a Delegation runner lock.
export const AGENT_RUNNER_LOCK_STALE_AFTER_MS = RUNNER_LOCK_STALE_AFTER_MS;
export const AGENT_RUNNER_LOCK_REFRESH_INTERVAL_MS = RUNNER_LOCK_REFRESH_INTERVAL_MS;

const MAX_LOCK_BYTES = 16 * 1024;

type RunnerLockOwnerInputSnake = {
  repo_id: string;
  run_id: string;
  owner_id: string;
  pid?: number | null;
  hostname?: string | null;
};

type RunnerLockOwnerInputCamel = {
  repoId: string;
  runId: string;
  ownerId: string;
  pid?: number | null;
  hostname?: string | null;
};

export type RunnerLockOwnerInput = RunnerLockOwnerInputSnake | RunnerLockOwnerInputCamel;
export type RunnerLockAcquireInput = RunnerLockOwnerInput;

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
  async acquire(input: RunnerLockAcquireInput): Promise<AgentRunnerLock> {
    const lock = this.newLock(input);
    const normalized = normalizeOwnerInput(input);
    const paths = runPaths(normalized.run_id);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    await this.ensureReplacementAvailable(normalized.repo_id, normalized.run_id);

    try {
      await createExclusiveArtifact(this.root, paths.lock_path, lock);
      return lock;
    } catch (error) {
      if (!isAlreadyExistsOrLoop(error)) throw error;
    }

    let current: AgentRunnerLock | undefined;
    try {
      current = await this.read(normalized.repo_id, normalized.run_id);
    } catch {
      // Stage 2 historically reported any pre-existing or ambiguous lock as
      // active. Preserve that fail-closed public behavior while the store's
      // read method remains useful for direct artifact inspection.
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }

    if (current === undefined) {
      // A clean release may have won between the exclusive create and read.
      // Reconcile an orphaned replacement marker before retrying the create.
      await this.ensureReplacementAvailable(normalized.repo_id, normalized.run_id);
      try {
        await createExclusiveArtifact(this.root, paths.lock_path, lock);
        return lock;
      } catch (retryError) {
        if (!isAlreadyExistsOrLoop(retryError)) throw retryError;
        throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
      }
    }

    if (!this.isStale(current)) {
      throw lockActive("existing_lock", "Delegation run is already owned by a runner.");
    }

    return this.replaceStale(normalized, current, lock);
  }

  /** Read and validate the private lock, returning undefined only when absent. */
  async read(repoId: string, runId: string): Promise<AgentRunnerLock | undefined> {
    const paths = runPaths(runId);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    const lock = await readLockArtifact(this.root, paths.lock_path);
    if (lock === undefined) return undefined;
    if (lock.repo_id !== repoId || lock.run_id !== runId) {
      throw invalidLock(paths.lock_path);
    }
    return lock;
  }

  /** Determine staleness from the validated updated_at field only. */
  isStale(lock: AgentRunnerLock): boolean {
    const parsed = AgentRunnerLockSchema.safeParse(lock);
    if (!parsed.success) throw invalidLock("runner.lock.json");
    const updatedAt = Date.parse(parsed.data.updated_at);
    const now = this.now().getTime();
    if (!Number.isFinite(updatedAt) || !Number.isFinite(now)) {
      throw invalidLock("runner.lock.json");
    }
    return now - updatedAt > RUNNER_LOCK_STALE_AFTER_MS;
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
      updated_at: this.timestamp()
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

    const replacementPath = join(this.root, `${paths.lock_path}.replace`);
    // The replacement artifact is also a tiny per-run mutex. It prevents a
    // stale contender or another refresh from changing the lock between the
    // identity check and unlink.
    try {
      await createExclusiveArtifact(this.root, `${paths.lock_path}.replace`, current);
    } catch (error) {
      if (isAlreadyExistsOrLoop(error)) {
        throw lockLost("release", "Runner lease is busy or has changed.");
      }
      throw error;
    }
    try {
      const latest = await this.read(ownership.repo_id, ownership.run_id);
      if (latest === undefined || !sameLock(latest, current)) {
        throw lockLost("release", "Runner lease changed before release.");
      }
      await rm(join(this.root, paths.lock_path), { force: false });
    } catch (error) {
      if (isNotFound(error)) {
        throw lockLost("release", "Runner lease is no longer present.");
      }
      throw error;
    } finally {
      await rm(replacementPath, { force: true }).catch(() => undefined);
    }
  }

  private newLock(input: RunnerLockAcquireInput): AgentRunnerLock {
    const normalized = normalizeOwnerInput(input);
    const timestamp = this.timestamp();
    return AgentRunnerLockSchema.parse({
      schema_version: 1,
      repo_id: normalized.repo_id,
      run_id: normalized.run_id,
      owner_id: normalized.owner_id,
      lease_token: randomUUID(),
      pid: normalized.pid ?? null,
      hostname: normalized.hostname ?? null,
      acquired_at: timestamp,
      updated_at: timestamp
    });
  }

  private timestamp(): string {
    const timestamp = this.now();
    if (!(timestamp instanceof Date) || !Number.isFinite(timestamp.getTime())) {
      throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner lease clock returned an invalid timestamp.");
    }
    return timestamp.toISOString();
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
    const observed = await readReplacementArtifact(this.root, markerRelativePath, repoId, runId);
    if (observed === undefined) return;
    if (!this.isStale(observed)) {
      throw lockActive("stale_replacement_in_progress", "Delegation run is already owned by a runner.");
    }

    // Rename is the claim operation: once successful, only this contender owns
    // the exact marker instance and may decide whether it can be removed.
    const quarantineRelativePath = `${markerRelativePath}.tmp-${randomUUID()}`;
    try {
      await rename(
        join(this.root, markerRelativePath),
        join(this.root, quarantineRelativePath)
      );
    } catch (error) {
      // Another contender may have claimed or cleaned the marker first. Never
      // fall back to an unsafe read-then-delete sequence.
      if (isNotFound(error)) return;
      if (isAlreadyExistsOrLoop(error)) {
        throw lockActive("stale_replacement_in_progress", "Delegation run is already owned by a runner.");
      }
      throw error;
    }

    let quarantined: AgentRunnerLock | undefined;
    try {
      quarantined = await readReplacementArtifact(this.root, quarantineRelativePath, repoId, runId);
    } catch (error) {
      await restoreQuarantinedArtifact(this.root, markerRelativePath, quarantineRelativePath);
      throw error;
    }
    if (
      quarantined === undefined
      || !sameLock(quarantined, observed)
      || !this.isStale(quarantined)
    ) {
      await restoreQuarantinedArtifact(this.root, markerRelativePath, quarantineRelativePath);
      throw lockActive("stale_replacement_changed", "Delegation run is already owned by a runner.");
    }

    // Revalidate immediately before deletion so a changed/quarantined marker is
    // preserved as evidence rather than silently removed.
    let latest: AgentRunnerLock | undefined;
    try {
      latest = await readReplacementArtifact(this.root, quarantineRelativePath, repoId, runId);
    } catch (error) {
      await restoreQuarantinedArtifact(this.root, markerRelativePath, quarantineRelativePath);
      throw error;
    }
    if (
      latest === undefined
      || !sameLock(latest, observed)
      || !this.isStale(latest)
    ) {
      await restoreQuarantinedArtifact(this.root, markerRelativePath, quarantineRelativePath);
      throw lockActive("stale_replacement_changed", "Delegation run is already owned by a runner.");
    }

    await rm(join(this.root, quarantineRelativePath), { force: false });
  }

  private async replaceStale(
    input: RunnerLockAcquireInput,
    observed: AgentRunnerLock,
    replacement: AgentRunnerLock
  ): Promise<AgentRunnerLock> {
    const normalized = normalizeOwnerInput(input);
    const paths = runPaths(normalized.run_id);
    const replacementRelativePath = `${paths.lock_path}.replace`;
    try {
      await createExclusiveArtifact(this.root, replacementRelativePath, replacement);
    } catch (error) {
      if (isAlreadyExistsOrLoop(error)) {
        throw lockActive("stale_replacement_in_progress", "Delegation run is already owned by a runner.");
      }
      throw error;
    }

    try {
      const prepared = await this.read(normalized.repo_id, normalized.run_id);
      if (
        prepared === undefined
        || !sameLock(prepared, observed)
        || !this.isStale(prepared)
      ) {
        throw lockActive("lock_changed", "Delegation run is already owned by a runner.");
      }

      // Confirm the observed lock once more immediately before the rename.
      // The replacement path serializes contenders; this second read closes
      // the window in which an owner or another writer changes the original
      // after the preparation read has returned.
      const latest = await this.read(normalized.repo_id, normalized.run_id);
      if (latest === undefined || !sameLock(latest, prepared) || !this.isStale(latest)) {
        throw lockActive("lock_changed", "Delegation run is already owned by a runner.");
      }

      await rename(
        join(this.root, replacementRelativePath),
        join(this.root, paths.lock_path)
      );
      const acquired = await this.read(normalized.repo_id, normalized.run_id);
      if (acquired === undefined || !sameLock(acquired, replacement)) {
        throw lockLost("replacement", "Runner lease replacement could not be verified.");
      }
      return acquired;
    } catch (error) {
      if (error instanceof RepoReaderError) throw error;
      if (isAlreadyExistsOrLoop(error)) {
        throw lockActive("lock_changed", "Delegation run is already owned by a runner.");
      }
      throw error;
    } finally {
      await rm(join(this.root, replacementRelativePath), { force: true }).catch(() => undefined);
    }
  }

  private async replaceOwned(
    lockPath: string,
    observed: AgentRunnerLock,
    replacement: AgentRunnerLock
  ): Promise<AgentRunnerLock> {
    const replacementRelativePath = `${lockPath}.replace`;
    try {
      await createExclusiveArtifact(this.root, replacementRelativePath, replacement);
    } catch (error) {
      if (isAlreadyExistsOrLoop(error)) {
        throw lockLost("refresh", "Runner lease is busy or has changed.");
      }
      throw error;
    }
    try {
      const latest = await this.read(observed.repo_id, observed.run_id);
      if (latest === undefined || !sameLock(latest, observed)) {
        throw lockLost("refresh", "Runner lease changed before refresh.");
      }
      await rename(join(this.root, replacementRelativePath), join(this.root, lockPath));
      const refreshed = await this.read(observed.repo_id, observed.run_id);
      if (refreshed === undefined || !sameLock(refreshed, replacement)) {
        throw lockLost("refresh", "Runner lease refresh could not be verified.");
      }
      return refreshed;
    } finally {
      await rm(join(this.root, replacementRelativePath), { force: true }).catch(() => undefined);
    }
  }
}

export { RunnerLockStore as DelegationRunnerLockStore };

async function createExclusiveArtifact(root: string, path: string, value: AgentRunnerLock): Promise<void> {
  const absolute = join(root, path);
  await mkdir(join(root, path.split("/").slice(0, -1).join("/")), { recursive: false }).catch((error) => {
    if (!isAlreadyExists(error)) throw error;
  });
  const handle = await open(
    absolute,
    fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
    0o600
  );
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) throw invalidLock(path);
    await handle.writeFile(`${JSON.stringify(value)}\n`, "utf8");
  } finally {
    await handle.close();
  }
}

async function readLockArtifact(root: string, path: string): Promise<AgentRunnerLock | undefined> {
  const absolute = join(root, path);
  let stat;
  try {
    stat = await lstat(absolute);
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_LOCK_BYTES) {
    throw invalidLock(path);
  }
  try {
    const [rootReal, targetReal] = await Promise.all([realpath(root), realpath(absolute)]);
    if (!isWithin(rootReal, targetReal)) {
      throw invalidLock(path);
    }
    const raw = await readFile(targetReal, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_LOCK_BYTES) throw invalidLock(path);
    try {
      return AgentRunnerLockSchema.parse(JSON.parse(raw));
    } catch (error) {
      if (error instanceof SyntaxError || error instanceof ZodError) throw invalidLock(path);
      throw error;
    }
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function readReplacementArtifact(
  root: string,
  path: string,
  repoId: string,
  runId: string
): Promise<AgentRunnerLock | undefined> {
  const marker = await readLockArtifact(root, path);
  if (marker === undefined) return undefined;
  if (marker.repo_id !== repoId || marker.run_id !== runId) {
    throw invalidLock(path);
  }
  return marker;
}

/** Restore a quarantined marker only when doing so cannot overwrite another marker. */
async function restoreQuarantinedArtifact(
  root: string,
  markerPath: string,
  quarantinePath: string
): Promise<void> {
  const markerAbsolutePath = join(root, markerPath);
  const quarantineAbsolutePath = join(root, quarantinePath);
  let quarantineStat;
  try {
    quarantineStat = await lstat(quarantineAbsolutePath);
  } catch (error) {
    if (isNotFound(error)) return;
    return;
  }

  try {
    const markerStat = await lstat(markerAbsolutePath);
    if (sameFileIdentity(markerStat, quarantineStat)) {
      await rm(quarantineAbsolutePath, { force: false }).catch(() => undefined);
    }
    return;
  } catch (error) {
    if (!isNotFound(error)) return;
  }

  // The original path is absent. A hard-link claim preserves the exact
  // quarantined bytes and fails with EEXIST if another contender won the path.
  try {
    await link(quarantineAbsolutePath, markerAbsolutePath);
  } catch {
    return;
  }
  await rm(quarantineAbsolutePath, { force: false }).catch(() => undefined);
}

function sameFileIdentity(
  a: { dev: number; ino: number },
  b: { dev: number; ino: number }
): boolean {
  return a.dev !== 0
    && a.ino !== 0
    && a.dev === b.dev
    && a.ino === b.ino;
}

function sameOwnership(a: AgentRunnerLock, b: RunnerLockOwnership): boolean {
  return a.repo_id === b.repo_id
    && a.run_id === b.run_id
    && a.owner_id === b.owner_id
    && a.lease_token === b.lease_token;
}

function sameLock(a: AgentRunnerLock, b: AgentRunnerLock): boolean {
  return a.schema_version === b.schema_version
    && a.repo_id === b.repo_id
    && a.run_id === b.run_id
    && a.owner_id === b.owner_id
    && a.lease_token === b.lease_token
    && a.pid === b.pid
    && a.hostname === b.hostname
    && a.acquired_at === b.acquired_at
    && a.updated_at === b.updated_at;
}

function isWithin(rootPath: string, targetPath: string): boolean {
  const rel = relative(resolve(rootPath), resolve(targetPath));
  return rel === "" || (!rel.startsWith("..") && !rel.includes(`..${sep}`));
}

function invalidLock(path: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner lock artifact is malformed or unsafe.", {
    diagnostics: { path }
  });
}

function lockActive(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_ACTIVE", message, { diagnostics: { reason } });
}

function lockLost(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_LOCK_LOST", message, { diagnostics: { reason } });
}

function isAlreadyExistsOrLoop(error: unknown): boolean {
  return isAlreadyExists(error) || hasErrorCode(error, "ELOOP");
}

function isAlreadyExists(error: unknown): boolean {
  return hasErrorCode(error, "EEXIST");
}

function isNotFound(error: unknown): boolean {
  return hasErrorCode(error, "ENOENT");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && (error as { code?: unknown }).code === code
  );
}

function normalizeOwnerInput(input: RunnerLockOwnerInput): RunnerLockOwnerInputSnake {
  if ("repo_id" in input) return input;
  return {
    repo_id: input.repoId,
    run_id: input.runId,
    owner_id: input.ownerId,
    pid: input.pid,
    hostname: input.hostname
  };
}
