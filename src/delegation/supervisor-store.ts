import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import {
  AGENT_RUNNER_RUNS_DIR,
  AgentRunnerSupervisorStateSchema,
  type AgentRunnerSupervisorState
} from "./artifact-contracts.js";
import {
  atomicWriteJson,
  isAlreadyExistsError,
  isNotFoundError
} from "../runtime/fs-helpers.js";
import { RepoReaderError } from "../runtime/errors.js";

export const AGENT_RUNNER_SUPERVISOR_STATE_PATH = `${AGENT_RUNNER_RUNS_DIR}/.runner-supervisor.json`;
const MAX_STATE_BYTES = 64 * 1024;

/**
 * Cross-process acquisition mutex for the read-modify-write below. It lives
 * beside the state as a `.tmp-*` sibling, so it is a hidden control artifact
 * exactly like the atomic-write temporaries of the state itself.
 */
const SUPERVISOR_MUTEX_RELATIVE_PATH = `${AGENT_RUNNER_SUPERVISOR_STATE_PATH}.tmp-lock`;
/** Exported so operators and tests can assert the acquisition mutex by path. */
export const AGENT_RUNNER_SUPERVISOR_MUTEX_PATH = SUPERVISOR_MUTEX_RELATIVE_PATH;
const MAX_MUTEX_BYTES = 8 * 1024;
/** A critical section is a couple of small file operations; anything older is a crash. */
const MUTEX_STALE_AFTER_MS = 30_000;
const MUTEX_ATTEMPTS = 4;
const MUTEX_RETRY_DELAY_MS = 25;

const SupervisorMutexSchema = z.object({
  schema_version: z.literal(1),
  token: z.string().uuid(),
  publisher_id: z.string().min(1).max(200).nullable(),
  pid: z.number().int().positive(),
  hostname: z.string().min(1).max(255),
  acquired_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime()
}).strict();

type SupervisorMutex = z.infer<typeof SupervisorMutexSchema>;

/**
 * Publisher-less write input. `publisher_id` and `upstream_status` stay
 * optional, so historical callers (tests and other tools) keep working
 * unchanged while an owning daemon publishes the full evidence.
 */
export type SupervisorWriteInput = Omit<
  AgentRunnerSupervisorState,
  "revision" | "updated_at" | "schema_version" | "publisher_id" | "upstream_status"
> & {
  revision?: number;
  updated_at?: string;
  publisher_id?: string;
  upstream_status?: AgentRunnerSupervisorState["upstream_status"];
};

/** Owning-writer input: the publisher identity is required, everything else is `SupervisorWriteInput`. */
export type SupervisorPublishInput = Omit<
  AgentRunnerSupervisorState,
  "revision" | "updated_at" | "schema_version" | "publisher_id"
> & { publisher_id: string; revision?: number; updated_at?: string };

/** Bounded publisher evidence: who owns the artifact and whether they are still live. */
export type SupervisorPublisher = {
  publisher_id: string | null;
  live: boolean;
};

/**
 * The single writer of one repository's supervisor state.
 *
 * Supervisor ownership deliberately lives in this artifact's own revision and
 * heartbeat - a repository has exactly one supervisor record, so "who owns the
 * repository's supervisor evidence" is answered by the record itself - and NOT
 * in per-run `RunnerLockStore` leases, which serialize execution of individual
 * runs and say nothing about which daemon may publish repository-level state.
 *
 * `write` stays the publisher-less path for callers that do not own a
 * repository (tests and other tools): it is deliberately unguarded against a
 * foreign owner - an operator-level repair must never be blocked by a durable
 * ownership claim, and any `publisher_id` it carries is recorded verbatim.
 * `publish` is the owning path and refuses to overwrite a live foreign
 * publisher. Both serialize through one internal write, so there is exactly one
 * writer implementation and one revision sequence.
 *
 * Every write runs inside a cross-process acquisition mutex, so the ownership
 * decision (read the record, then replace it) is a real compare-and-set: two
 * daemons racing for first ownership cannot both observe an absent record and
 * both write themselves in.
 */
export class DelegationSupervisorStore {
  private writeQueue: Promise<void> = Promise.resolve();

  constructor(private readonly root: string) {}

  async read(): Promise<AgentRunnerSupervisorState | undefined> {
    try {
      const absolutePath = join(this.root, AGENT_RUNNER_SUPERVISOR_STATE_PATH);
      const stat = await lstat(absolutePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_STATE_BYTES) {
        throw unsafeStateError();
      }
      return AgentRunnerSupervisorStateSchema.parse(JSON.parse(await readFile(absolutePath, "utf8")));
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      if (error instanceof SyntaxError) throw unsafeStateError();
      throw error;
    }
  }

  /** Publish state without claiming repository ownership. */
  write(input: SupervisorWriteInput): Promise<AgentRunnerSupervisorState> {
    return this.enqueue(input, undefined);
  }

  /**
   * Publish state as the owning writer. A foreign record owns the repository
   * only while it is genuinely live: a fresh heartbeat, no declared exit, and -
   * when it names one - a process that still exists. A publisher-less (legacy)
   * record names no process, so its heartbeat is the only evidence it can offer.
   */
  publish(input: SupervisorPublishInput): Promise<AgentRunnerSupervisorState> {
    return this.enqueue(input, input.publisher_id);
  }

  /** Read-only publisher evidence for callers that must not claim ownership. */
  async readPublisher(): Promise<SupervisorPublisher> {
    const current = await this.readCurrent();
    const publisherId = current?.publisher_id ?? null;
    return {
      publisher_id: publisherId,
      live: current !== undefined && publisherId !== null && isOwnedProcessLive(current, Date.now())
    };
  }

  private enqueue(
    input: SupervisorWriteInput,
    publisherId: string | undefined
  ): Promise<AgentRunnerSupervisorState> {
    const pending = this.writeQueue.then(() => this.writeNow(input, publisherId));
    this.writeQueue = pending.then(() => undefined, () => undefined);
    return pending;
  }

  /**
   * Cross-process critical section: the state is read and replaced under one
   * acquisition mutex, so two daemons racing for first ownership cannot both
   * observe an absent record and both write themselves in.
   */
  private async writeNow(
    input: SupervisorWriteInput,
    publisherId: string | undefined
  ): Promise<AgentRunnerSupervisorState> {
    const held = await this.acquireMutex(publisherId);
    try {
      const current = await this.readCurrent();
      // Only an owning write claims ownership; a publisher-less write never does.
      if (publisherId !== undefined && current !== undefined && isForeignPublisherLive(current, publisherId, Date.now())) {
        throw publisherActiveError();
      }
      const now = input.updated_at ?? new Date().toISOString();
      const state = AgentRunnerSupervisorStateSchema.parse({
        schema_version: 1,
        ...input,
        revision: input.revision ?? (current?.revision ?? 0) + 1,
        updated_at: now
      });
      const directory = join(this.root, AGENT_RUNNER_RUNS_DIR);
      await mkdir(directory, { recursive: true });
      const directoryStat = await lstat(directory);
      if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw unsafeStateError();
      await atomicWriteJson(join(this.root, AGENT_RUNNER_SUPERVISOR_STATE_PATH), state);
      return state;
    } finally {
      await this.releaseMutex(held);
    }
  }

  /**
   * Take the acquisition mutex, creating it if absent. A fresh holder means
   * another writer is mid-critical-section, so this retries briefly and then
   * fails closed; a stale holder is a crashed writer and is quarantined through
   * the same read-rename-revalidate ordering the durable binding stores use.
   */
  private async acquireMutex(publisherId: string | undefined): Promise<SupervisorMutex> {
    const now = new Date().toISOString();
    const record: SupervisorMutex = {
      schema_version: 1,
      token: randomUUID(),
      publisher_id: publisherId ?? null,
      pid: process.pid,
      hostname: hostname(),
      acquired_at: now,
      updated_at: now
    };

    for (let attempt = 0; attempt < MUTEX_ATTEMPTS; attempt += 1) {
      if (await this.createMutex(record)) return record;
      const observed = await this.readMutexFile(SUPERVISOR_MUTEX_RELATIVE_PATH);
      if (observed === undefined) continue;
      if (Date.now() - Date.parse(observed.updated_at) <= MUTEX_STALE_AFTER_MS) {
        await delay(MUTEX_RETRY_DELAY_MS);
        continue;
      }
      await this.clearStaleMutex(observed);
    }
    throw mutexContendedError();
  }

  /**
   * Create the acquisition mutex exclusively. `false` means another writer
   * holds it; a filesystem that cannot host the mutex at all propagates its own
   * error, so an unusable path is never misread as contention.
   */
  private async createMutex(record: SupervisorMutex): Promise<boolean> {
    await mkdir(join(this.root, AGENT_RUNNER_RUNS_DIR), { recursive: true });
    try {
      await writeFile(join(this.root, SUPERVISOR_MUTEX_RELATIVE_PATH), `${JSON.stringify(record, null, 2)}\n`, {
        encoding: "utf8",
        flag: "wx"
      });
      return true;
    } catch (error) {
      if (isAlreadyExistsError(error)) return false;
      // A create that races another process releasing the same path is
      // reported as EPERM/EACCES/EBUSY on Windows: that is contention, not a
      // broken deployment, so it retries inside the bounded acquisition loop.
      if (
        error !== null && typeof error === "object" && "code" in error
        && (error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY")
      ) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Remove a stale holder only after the quarantined bytes re-validate as the
   * exact record that was observed, so a holder that changed in between keeps
   * its claim and this writer fails closed instead of stealing it.
   */
  private async clearStaleMutex(observed: SupervisorMutex): Promise<void> {
    const quarantineRelativePath = `${SUPERVISOR_MUTEX_RELATIVE_PATH}.stale-${observed.token}`;
    try {
      await rename(join(this.root, SUPERVISOR_MUTEX_RELATIVE_PATH), join(this.root, quarantineRelativePath));
    } catch (error) {
      if (isNotFoundError(error) || isAlreadyExistsError(error)) return;
      throw mutexUnavailableError();
    }
    const confirmed = await this.readMutexFile(quarantineRelativePath);
    if (confirmed?.token !== observed.token) return;
    await rm(join(this.root, quarantineRelativePath), { force: true }).catch(() => undefined);
  }

  /** Release only the mutex this call acquired; anything else is left alone. */
  private async releaseMutex(held: SupervisorMutex): Promise<void> {
    const current = await this.readMutexFile(SUPERVISOR_MUTEX_RELATIVE_PATH).catch(() => undefined);
    if (current?.token !== held.token) return;
    await rm(join(this.root, SUPERVISOR_MUTEX_RELATIVE_PATH), { force: true }).catch(() => undefined);
  }

  /**
   * Read one mutex record. A missing path - including a path that cannot exist
   * because a parent component is not a directory - means no readable holder;
   * a malformed or unsafe record fails closed, because an unreadable claim must
   * never be overwritten.
   */
  private async readMutexFile(relativePath: string): Promise<SupervisorMutex | undefined> {
    const absolutePath = join(this.root, relativePath);
    try {
      const stat = await lstat(absolutePath);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size > MAX_MUTEX_BYTES) {
        throw mutexUnavailableError();
      }
      return SupervisorMutexSchema.parse(JSON.parse(await readFile(absolutePath, "utf8")));
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      if (error !== null && typeof error === "object" && "code" in error) {
        // A path that cannot exist (a parent component is not a directory) and a
        // path another process holds open are both "no readable holder now": the
        // bounded acquisition loop retries instead of overwriting a claim.
        if (error.code === "ENOTDIR" || error.code === "EPERM" || error.code === "EACCES" || error.code === "EBUSY") {
          return undefined;
        }
      }
      if (error instanceof SyntaxError || error instanceof z.ZodError) throw mutexUnavailableError();
      throw error;
    }
  }

  /**
   * The current state, or none only when the artifact is genuinely missing.
   * Malformed, unsafe, or otherwise unreadable existing state propagates its
   * error so an owning writer fails closed instead of treating it as absent.
   */
  private async readCurrent(): Promise<AgentRunnerSupervisorState | undefined> {
    return this.read();
  }
}

/** Mirrors the public staleness rule: an unparseable heartbeat is never live. */
function isStale(state: AgentRunnerSupervisorState, nowMs: number): boolean {
  const heartbeatMs = Date.parse(state.heartbeat_at);
  return !Number.isFinite(heartbeatMs) || nowMs - heartbeatMs > state.stale_after_ms;
}

/**
 * The owner evidence a record carries about itself: a fresh heartbeat, no
 * declared exit, and a process that still exists. `status: "stopped"` is the
 * clean-stop proof a successor must not wait out, and a dead `publisher_pid` is
 * the crash proof.
 */
function isOwnedProcessLive(state: AgentRunnerSupervisorState, nowMs: number): boolean {
  return !isStale(state, nowMs)
    && state.status !== "stopped"
    && isPublisherProcessAlive(state.publisher_pid);
}

/**
 * A foreign record blocks an owning write while its owner is live. A
 * publisher-less (legacy) record names no process and no exit, so its fresh
 * heartbeat is the only evidence it can offer.
 */
function isForeignPublisherLive(
  state: AgentRunnerSupervisorState,
  publisherId: string | undefined,
  nowMs: number
): boolean {
  if (state.publisher_id === publisherId) return false;
  if (isStale(state, nowMs)) return false;
  return state.publisher_id === undefined || isOwnedProcessLive(state, nowMs);
}

/**
 * A present owner pid must still exist. Only `ESRCH` proves death, so `EPERM`
 * (a foreign process) and every unexpected failure fail closed as alive.
 */
function isPublisherProcessAlive(pid: number | undefined): boolean {
  if (pid === undefined) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return !(error !== null && typeof error === "object" && "code" in error && error.code === "ESRCH");
  }
}

/**
 * True when a publication was refused because a live foreign publisher owns the
 * record. The daemon uses this as its execution fence, so the classification
 * stays defined next to the refusal itself.
 */
export function isForeignPublisherRefusal(error: unknown): boolean {
  return error instanceof RepoReaderError
    && error.code === "RUNNER_DAEMON_ACTIVE"
    && error.diagnostics.category === "publisher";
}

function publisherActiveError(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_DAEMON_ACTIVE",
    "Another live runner daemon owns this repository's supervisor state.",
    { diagnostics: { category: "publisher" } }
  );
}

/** A writer held the acquisition mutex past the bounded retry window. */
function mutexContendedError(): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_DAEMON_ACTIVE",
    "Another writer is publishing this repository's supervisor state.",
    { diagnostics: { category: "contended" } }
  );
}

/** The acquisition mutex is unreadable, malformed, oversized, or unsafe. */
function mutexUnavailableError(): RepoReaderError {
  return new RepoReaderError(
    "AGENT_RUN_ARTIFACT_INVALID",
    "Runner supervisor acquisition mutex is missing, oversized, or unsafe.",
    { diagnostics: { category: "unavailable" } }
  );
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function unsafeStateError(): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner supervisor state is missing, oversized, or unsafe.");
}
