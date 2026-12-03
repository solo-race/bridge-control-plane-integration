import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { link, lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { z, ZodError } from "zod";
import {
  AgentRunnerControlPlaneStateSchema,
  AgentRunnerRunIdSchema,
  type AgentRunnerControlPlaneState
} from "./artifact-contracts.js";
import type { AgentRunnerControlPlaneProjection } from "./artifact-contracts.js";
import { assertSafeRunDirectory, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { runPaths } from "./run-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAlreadyExistsError, isNotFoundError } from "../runtime/fs-helpers.js";

export const MAX_CONTROL_PLANE_STATE_BYTES = 64 * 1024;

/** Fixed bound for recovering an abandoned update mutex. */
export const CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS = 5 * 60 * 1_000;

const MAX_CONTROL_PLANE_UPDATE_MUTEX_BYTES = 8 * 1024;
const CONTROL_PLANE_UPDATE_MUTEX_ATTEMPTS = 4;

const ControlPlaneUpdateMutexSchema = z.object({
  schema_version: z.literal(1),
  owner_id: z.string().uuid(),
  lease_token: z.string().uuid(),
  created_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime()
}).strict();

type ControlPlaneUpdateMutex = z.infer<typeof ControlPlaneUpdateMutexSchema>;

type ControlPlaneUpdateMutexHandle = {
  relative_path: string;
  marker: ControlPlaneUpdateMutex;
};

type ControlPlaneMutableFields = Pick<
  AgentRunnerControlPlaneState,
  "operation_id" | "project_id" | "last_external_status" | "projection" | "resume_thread_id" | "thread_name"
>;

export type ControlPlaneStateCreateInput = Partial<ControlPlaneMutableFields> & {
  repo_id: string;
  run_id: string;
  schema_version?: 1;
  provider?: "codex_app_server";
  client_request_id?: string;
  operation_type?: AgentRunnerControlPlaneState["operation_type"];
  resume_from_run_id?: string;
  created_at?: string;
  updated_at?: string;
};

export type ControlPlaneStateUpdateInput = Partial<ControlPlaneMutableFields> & {
  repo_id: string;
  run_id: string;
  provider?: "codex_app_server";
  client_request_id?: string;
  operation_type?: AgentRunnerControlPlaneState["operation_type"];
  resume_from_run_id?: string;
  schema_version?: 1;
  created_at?: string;
  updated_at?: string;
};

export type ControlPlaneStatePatch = Partial<ControlPlaneMutableFields> & {
  provider?: "codex_app_server";
  client_request_id?: string;
  operation_type?: AgentRunnerControlPlaneState["operation_type"];
  resume_from_run_id?: string;
  schema_version?: 1;
  created_at?: string;
  updated_at?: string;
};

export type ControlPlaneStateSubmissionBindingPatch = ControlPlaneStatePatch & {
  operation_id: string;
  project_id: string;
};

export type ControlPlaneStateSubmissionBindingInput = ControlPlaneStateUpdateInput & {
  operation_id: string;
  project_id: string;
};

export type ControlPlaneStateStoreOptions = {
  now?: () => Date;
};

/** Persists the bounded, private control-plane identity for one Delegation run. */
export class ControlPlaneStateStore {
  private readonly now: () => Date;

  constructor(private readonly root: string, options: ControlPlaneStateStoreOptions = {}) {
    this.now = options.now ?? (() => new Date());
  }

  /** Read a state artifact; absence of the run or artifact is not an error. */
  async read(repoId: string, runId: string): Promise<AgentRunnerControlPlaneState | undefined> {
    const paths = runPaths(runId);
    validateLookupIdentity(repoId, runId);
    try {
      await assertSafeRunDirectory(this.root, paths.run_dir);
      await assertExistingStateArtifactSafe(this.root, paths.control_plane_path);
      const raw = await readSafeRunArtifact(this.root, paths.control_plane_path, MAX_CONTROL_PLANE_STATE_BYTES);
      if (raw === undefined) return undefined;
      const state = parseState(raw, paths.control_plane_path);
      assertStateIdentity(state, repoId, runId, paths.control_plane_path);
      return state;
    } catch (error) {
      if (isNotFoundError(error)) return undefined;
      throw error;
    }
  }

  /** Create a state artifact without replacing an existing state. */
  async create(input: ControlPlaneStateCreateInput): Promise<AgentRunnerControlPlaneState> {
    const state = this.makeInitialState(input);
    const path = runPaths(state.run_id).control_plane_path;
    await assertSafeRunDirectory(this.root, runPaths(state.run_id).run_dir);
    await createSafeState(this.root, path, state);
    return state;
  }

  /**
   * Update only mutable binding observations. Immutable identity fields are
   * checked when supplied and are always taken from the persisted state.
   */
  async update(input: ControlPlaneStateUpdateInput): Promise<AgentRunnerControlPlaneState>;
  async update(repoId: string, runId: string, patch: ControlPlaneStatePatch): Promise<AgentRunnerControlPlaneState>;
  async update(
    inputOrRepoId: ControlPlaneStateUpdateInput | string,
    runId?: string,
    patch?: ControlPlaneStatePatch
  ): Promise<AgentRunnerControlPlaneState> {
    const input: ControlPlaneStateUpdateInput = typeof inputOrRepoId === "string"
      ? { repo_id: inputOrRepoId, run_id: runId as string, ...(patch ?? {}) }
      : inputOrRepoId;
    validateUpdateInput(input);
    return this.withUpdateMutex(input.run_id, async () => {
      const current = await this.read(input.repo_id, input.run_id);
      if (current === undefined) {
        throw stateNotFound(input.run_id);
      }
      assertUpdateIdentity(input, current);
      const next = AgentRunnerControlPlaneStateSchema.parse({
        ...current,
        ...pickMutableFields(input),
        updated_at: this.nextTimestamp(current.updated_at)
      });
      assertMonotonicBinding(current, next);
      assertSerializedSize(next);
      await writeSafeRunJson(this.root, runPaths(next.run_id).control_plane_path, next);
      return next;
    });
  }

  /**
   * Complete one validated start submission and establish its upstream
   * operation binding atomically. This is intentionally narrower than update:
   * a legacy provisional project identity may be replaced only while no
   * operation or external status has been durably bound yet.
   */
  async bindSubmission(input: ControlPlaneStateSubmissionBindingInput): Promise<AgentRunnerControlPlaneState>;
  async bindSubmission(
    repoId: string,
    runId: string,
    patch: ControlPlaneStateSubmissionBindingPatch
  ): Promise<AgentRunnerControlPlaneState>;
  async bindSubmission(
    inputOrRepoId: ControlPlaneStateSubmissionBindingInput | string,
    runId?: string,
    patch?: ControlPlaneStateSubmissionBindingPatch
  ): Promise<AgentRunnerControlPlaneState> {
    const input: ControlPlaneStateUpdateInput = typeof inputOrRepoId === "string"
      ? { repo_id: inputOrRepoId, run_id: runId as string, ...(patch ?? {}) }
      : inputOrRepoId;
    validateUpdateInput(input);
    if (input.operation_id === undefined || input.operation_id === null
      || input.project_id === undefined || input.project_id === null) {
      throw invalidState("Control-plane submission binding requires concrete operation and project identities.");
    }
    return this.withUpdateMutex(input.run_id, async () => {
      const current = await this.read(input.repo_id, input.run_id);
      if (current === undefined) {
        throw stateNotFound(input.run_id);
      }
      assertUpdateIdentity(input, current);
      const next = AgentRunnerControlPlaneStateSchema.parse({
        ...current,
        ...pickMutableFields(input),
        updated_at: this.nextTimestamp(current.updated_at)
      });
      assertSubmissionBindingTransition(current, next);
      assertSerializedSize(next);
      await writeSafeRunJson(this.root, runPaths(next.run_id).control_plane_path, next);
      return next;
    });
  }

  /** Create on first write, otherwise apply an identity-bound update. */
  async write(input: ControlPlaneStateCreateInput | ControlPlaneStateUpdateInput): Promise<AgentRunnerControlPlaneState> {
    const existing = await this.read(input.repo_id, input.run_id);
    if (existing === undefined) {
      return this.create(input as ControlPlaneStateCreateInput);
    }
    return this.update(input as ControlPlaneStateUpdateInput);
  }

  private makeInitialState(input: ControlPlaneStateCreateInput): AgentRunnerControlPlaneState {
    validateCreateInput(input);
    const expectedClientRequestId = clientRequestId(input.repo_id, input.run_id);
    const createdAt = input.created_at ?? input.updated_at ?? this.timestamp();
    const updatedAt = input.updated_at ?? createdAt;
    if (createdAt !== updatedAt) {
      throw invalidState("Control-plane state created_at and updated_at must match.");
    }
    const state = AgentRunnerControlPlaneStateSchema.parse({
      schema_version: 1,
      repo_id: input.repo_id,
      run_id: input.run_id,
      provider: "codex_app_server",
      client_request_id: input.client_request_id ?? expectedClientRequestId,
      operation_type: input.operation_type ?? (input.resume_from_run_id === undefined ? "start_chat" : "send_message"),
      ...(input.resume_from_run_id === undefined ? {} : { resume_from_run_id: input.resume_from_run_id }),
      ...(input.resume_thread_id === undefined ? {} : { resume_thread_id: input.resume_thread_id }),
      ...(input.thread_name === undefined ? {} : { thread_name: input.thread_name }),
      operation_id: input.operation_id ?? null,
      project_id: input.project_id ?? null,
      last_external_status: input.last_external_status ?? null,
      ...(input.projection === undefined ? {} : { projection: input.projection }),
      created_at: createdAt,
      updated_at: updatedAt
    });
    assertSerializedSize(state);
    return state;
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw invalidState("control-plane clock returned an invalid timestamp.");
    }
    return value.toISOString();
  }

  private nextTimestamp(previous: string): string {
    const current = Date.parse(previous);
    const now = Date.parse(this.timestamp());
    if (!Number.isFinite(current) || !Number.isFinite(now)) {
      throw invalidState("control-plane state contains an invalid timestamp.");
    }
    return new Date(Math.max(now, current + 1)).toISOString();
  }

  private async withUpdateMutex<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const paths = runPaths(runId);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    const handle = await acquireControlPlaneUpdateMutex(this.root, runId, this.now);
    try {
      return await operation();
    } finally {
      await releaseControlPlaneUpdateMutex(this.root, handle);
    }
  }
}

async function assertExistingStateArtifactSafe(root: string, relativePath: string): Promise<void> {
  try {
    const stat = await lstat(join(root, relativePath));
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw invalidState("Runner control-plane state artifact is unsafe.", relativePath);
    }
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
}

export { ControlPlaneStateStore as AgentRunnerControlPlaneStateStore };

export function controlPlaneStatePath(runId: string): string {
  return runPaths(runId).control_plane_path;
}

export function controlPlaneUpdateMutexPath(runId: string): string {
  return `${runPaths(runId).control_plane_path}.tmp-lock`;
}

async function acquireControlPlaneUpdateMutex(
  root: string,
  runId: string,
  now: () => Date
): Promise<ControlPlaneUpdateMutexHandle> {
  const relativePath = controlPlaneUpdateMutexPath(runId);
  for (let attempt = 0; attempt < CONTROL_PLANE_UPDATE_MUTEX_ATTEMPTS; attempt += 1) {
    const created = await createControlPlaneUpdateMutex(root, relativePath, now);
    if (created !== undefined) return created;

    const observed = await readControlPlaneUpdateMutex(root, relativePath);
    if (observed === undefined) continue;
    if (!isControlPlaneUpdateMutexStale(observed, now)) {
      throw mutexBusy(relativePath, "Runner control-plane state is being updated.");
    }
    await recoverStaleControlPlaneUpdateMutex(root, relativePath, observed, now);
  }
  throw mutexBusy(relativePath, "Runner control-plane state update contention did not settle.");
}

async function createControlPlaneUpdateMutex(
  root: string,
  relativePath: string,
  now: () => Date
): Promise<ControlPlaneUpdateMutexHandle | undefined> {
  const marker = newControlPlaneUpdateMutex(now);
  const absolutePath = join(root, relativePath);
  const temporaryPath = `${absolutePath}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
  try {
    const handle = await open(
      temporaryPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    try {
      await handle.writeFile(`${JSON.stringify(marker)}\n`, "utf8");
    } finally {
      await handle.close();
    }
    // Publish only complete marker bytes. The hard link is the exclusive
    // create-if-absent operation for the fixed mutex path.
    await link(temporaryPath, absolutePath);
    return { relative_path: relativePath, marker };
  } catch (error) {
    if (isAlreadyExistsOrLoop(error)) return undefined;
    throw error;
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

async function releaseControlPlaneUpdateMutex(
  root: string,
  handle: ControlPlaneUpdateMutexHandle
): Promise<void> {
  const current = await readControlPlaneUpdateMutex(root, handle.relative_path);
  if (current === undefined || !sameControlPlaneUpdateMutex(current, handle.marker)) return;

  const quarantineRelativePath = `${handle.relative_path}.tmp-${randomUUID()}`;
  try {
    await rename(
      join(root, handle.relative_path),
      join(root, quarantineRelativePath)
    );
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }

  try {
    const quarantined = await readControlPlaneUpdateMutex(root, quarantineRelativePath);
    if (quarantined === undefined || !sameControlPlaneUpdateMutex(quarantined, handle.marker)) {
      await restoreQuarantinedMutex(root, handle.relative_path, quarantineRelativePath);
      return;
    }
    const replacement = await readControlPlaneUpdateMutex(root, handle.relative_path);
    if (replacement !== undefined) {
      await restoreQuarantinedMutex(root, handle.relative_path, quarantineRelativePath);
      return;
    }
    await rm(join(root, quarantineRelativePath), { force: false });
  } catch (error) {
    await restoreQuarantinedMutex(root, handle.relative_path, quarantineRelativePath);
    throw error;
  }
}

async function recoverStaleControlPlaneUpdateMutex(
  root: string,
  relativePath: string,
  observed: ControlPlaneUpdateMutex,
  now: () => Date
): Promise<void> {
  const quarantineRelativePath = `${relativePath}.tmp-${randomUUID()}`;
  try {
    // Rename is the claim operation. If it loses a race, the next acquisition
    // attempt re-reads the marker rather than deleting by path.
    await rename(join(root, relativePath), join(root, quarantineRelativePath));
  } catch (error) {
    if (isNotFoundError(error)) return;
    throw error;
  }

  try {
    const quarantined = await readControlPlaneUpdateMutex(root, quarantineRelativePath);
    if (
      quarantined === undefined
      || !sameControlPlaneUpdateMutex(quarantined, observed)
      || !isControlPlaneUpdateMutexStale(quarantined, now)
    ) {
      await restoreQuarantinedMutex(root, relativePath, quarantineRelativePath);
      throw mutexBusy(relativePath, "Runner control-plane update mutex changed during recovery.");
    }

    const latest = await readControlPlaneUpdateMutex(root, quarantineRelativePath);
    if (
      latest === undefined
      || !sameControlPlaneUpdateMutex(latest, observed)
      || !isControlPlaneUpdateMutexStale(latest, now)
    ) {
      await restoreQuarantinedMutex(root, relativePath, quarantineRelativePath);
      throw mutexBusy(relativePath, "Runner control-plane update mutex changed during recovery.");
    }

    // A contender may have installed a new marker while the stale instance was
    // quarantined. Preserve that marker and fail conservatively.
    const replacement = await readControlPlaneUpdateMutex(root, relativePath);
    if (replacement !== undefined) {
      await restoreQuarantinedMutex(root, relativePath, quarantineRelativePath);
      throw mutexBusy(relativePath, "Runner control-plane update mutex was replaced during recovery.");
    }
    await rm(join(root, quarantineRelativePath), { force: false });
  } catch (error) {
    await restoreQuarantinedMutex(root, relativePath, quarantineRelativePath);
    throw error;
  }
}

function newControlPlaneUpdateMutex(now: () => Date): ControlPlaneUpdateMutex {
  const timestamp = controlPlaneMutexTimestamp(now);
  return ControlPlaneUpdateMutexSchema.parse({
    schema_version: 1,
    owner_id: randomUUID(),
    lease_token: randomUUID(),
    created_at: timestamp,
    updated_at: timestamp
  });
}

async function readControlPlaneUpdateMutex(
  root: string,
  relativePath: string
): Promise<ControlPlaneUpdateMutex | undefined> {
  const raw = await readSafeRunArtifact(root, relativePath, MAX_CONTROL_PLANE_UPDATE_MUTEX_BYTES);
  if (raw === undefined) return undefined;
  let marker: ControlPlaneUpdateMutex;
  try {
    marker = ControlPlaneUpdateMutexSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      throw invalidState("Runner control-plane update mutex is malformed.", relativePath);
    }
    throw error;
  }
  const createdAt = Date.parse(marker.created_at);
  const updatedAt = Date.parse(marker.updated_at);
  if (!Number.isFinite(createdAt) || !Number.isFinite(updatedAt) || updatedAt < createdAt) {
    throw invalidState("Runner control-plane update mutex timestamps are invalid.", relativePath);
  }
  return marker;
}

function isControlPlaneUpdateMutexStale(marker: ControlPlaneUpdateMutex, now: () => Date): boolean {
  const updatedAt = Date.parse(marker.updated_at);
  const current = now();
  const currentAt = current instanceof Date ? current.getTime() : Number.NaN;
  if (!Number.isFinite(updatedAt) || !Number.isFinite(currentAt)) {
    throw invalidState("Runner control-plane update mutex clock is invalid.");
  }
  return currentAt - updatedAt > CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS;
}

function controlPlaneMutexTimestamp(now: () => Date): string {
  const value = now();
  if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
    throw invalidState("control-plane update mutex clock returned an invalid timestamp.");
  }
  return value.toISOString();
}

async function restoreQuarantinedMutex(
  root: string,
  markerRelativePath: string,
  quarantineRelativePath: string
): Promise<void> {
  const markerAbsolutePath = join(root, markerRelativePath);
  const quarantineAbsolutePath = join(root, quarantineRelativePath);
  let quarantineStat;
  try {
    quarantineStat = await lstat(quarantineAbsolutePath);
  } catch (error) {
    if (isNotFoundError(error)) return;
    return;
  }
  if (!quarantineStat.isFile() || quarantineStat.isSymbolicLink()) return;

  try {
    const markerStat = await lstat(markerAbsolutePath);
    if (sameFileIdentity(markerStat, quarantineStat)) {
      await rm(quarantineAbsolutePath, { force: false }).catch(() => undefined);
    }
    return;
  } catch (error) {
    if (!isNotFoundError(error)) return;
  }

  // The original path is absent. A hard-link claim preserves the exact
  // quarantined bytes and fails without overwriting a contender's marker.
  try {
    await link(quarantineAbsolutePath, markerAbsolutePath);
  } catch {
    return;
  }
  await rm(quarantineAbsolutePath, { force: false }).catch(() => undefined);
}

function sameControlPlaneUpdateMutex(
  left: ControlPlaneUpdateMutex,
  right: ControlPlaneUpdateMutex
): boolean {
  return left.schema_version === right.schema_version
    && left.owner_id === right.owner_id
    && left.lease_token === right.lease_token
    && left.created_at === right.created_at
    && left.updated_at === right.updated_at;
}

function sameFileIdentity(
  left: { dev: number; ino: number },
  right: { dev: number; ino: number }
): boolean {
  return left.dev !== 0
    && left.ino !== 0
    && left.dev === right.dev
    && left.ino === right.ino;
}

async function createSafeState(
  root: string,
  relativePath: string,
  value: AgentRunnerControlPlaneState
): Promise<void> {
  const absolutePath = join(root, relativePath);
  const temporaryPath = `${absolutePath}.tmp-${process.pid}-${Date.now()}-${randomUUID()}`;
  const content = `${JSON.stringify(value, null, 2)}\n`;
  try {
    await mkdir(join(root, relativePath.split("/").slice(0, -1).join("/")), { recursive: false })
      .catch((error) => {
        if (!isAlreadyExistsError(error)) throw error;
      });
    const handle = await open(
      temporaryPath,
      fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
      0o600
    );
    try {
      await handle.writeFile(content, "utf8");
    } finally {
      await handle.close();
    }
    // A hard link gives create-if-absent semantics while keeping the completed
    // temporary bytes intact. It cannot overwrite a pre-existing artifact.
    await link(temporaryPath, absolutePath);
  } catch (error) {
    if (isAlreadyExistsError(error)) {
      throw stateAlreadyExists(relativePath);
    }
    throw error;
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

function parseState(raw: string, path: string): AgentRunnerControlPlaneState {
  if (Buffer.byteLength(raw, "utf8") > MAX_CONTROL_PLANE_STATE_BYTES) {
    throw invalidState("Runner control-plane state artifact exceeds its size limit.", path);
  }
  try {
    return AgentRunnerControlPlaneStateSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof ZodError) {
      throw invalidState("Runner control-plane state artifact is malformed.", path);
    }
    throw error;
  }
}

function validateLookupIdentity(repoId: string, runId: string): void {
  if (typeof repoId !== "string" || repoId.length < 1 || repoId.length > 200 || /[\0\r\n]/.test(repoId)) {
    throw invalidState("Invalid control-plane repository identity.");
  }
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw invalidState("Invalid control-plane run identity.");
  }
}

function validateCreateInput(input: ControlPlaneStateCreateInput): void {
  assertKnownFields(input, CREATE_FIELDS);
  validateLookupIdentity(input.repo_id, input.run_id);
  if (input.schema_version !== undefined && input.schema_version !== 1) {
    throw invalidState("Control-plane schema version is immutable.");
  }
  if (input.provider !== undefined && input.provider !== "codex_app_server") {
    throw invalidState("Control-plane provider is immutable and must be codex_app_server.");
  }
  if (input.operation_type !== undefined && input.operation_type !== "start_chat" && input.operation_type !== "send_message") {
    throw invalidState("Control-plane operation type is invalid.");
  }
}

function validateUpdateInput(input: ControlPlaneStateUpdateInput): void {
  assertKnownFields(input, UPDATE_FIELDS);
  validateLookupIdentity(input.repo_id, input.run_id);
  if (input.provider !== undefined && input.provider !== "codex_app_server") {
    throw invalidState("Control-plane provider is immutable and must be codex_app_server.");
  }
  if (input.operation_type !== undefined && input.operation_type !== "start_chat" && input.operation_type !== "send_message") {
    throw invalidState("Control-plane operation type is invalid.");
  }
  if (input.schema_version !== undefined && input.schema_version !== 1) {
    throw invalidState("Control-plane schema version is immutable.");
  }
}

function assertStateIdentity(
  state: AgentRunnerControlPlaneState,
  repoId: string,
  runId: string,
  path: string
): void {
  const expectedClientRequestId = clientRequestId(repoId, runId);
  if (
    state.repo_id !== repoId
    || state.run_id !== runId
    || state.provider !== "codex_app_server"
    || state.client_request_id !== expectedClientRequestId
  ) {
    throw invalidState("Runner control-plane state identity does not match the selected run.", path);
  }
}

function assertUpdateIdentity(
  input: ControlPlaneStateUpdateInput,
  current: AgentRunnerControlPlaneState
): void {
  const expectedClientRequestId = clientRequestId(input.repo_id, input.run_id);
  if (
    input.client_request_id !== undefined && input.client_request_id !== current.client_request_id
    || input.operation_type !== undefined && input.operation_type !== current.operation_type
    || input.resume_from_run_id !== undefined && input.resume_from_run_id !== current.resume_from_run_id
    || input.created_at !== undefined && input.created_at !== current.created_at
  ) {
    throw invalidState("Runner control-plane immutable identity cannot change.");
  }
  if (current.client_request_id !== expectedClientRequestId) {
    throw invalidState("Runner control-plane client request identity is invalid.");
  }
}

function assertMonotonicBinding(
  current: AgentRunnerControlPlaneState,
  next: AgentRunnerControlPlaneState
): void {
  if (!isMonotonicNullableBinding(current.operation_id, next.operation_id)) {
    throw invalidState("Control-plane operation_id cannot be cleared or changed.");
  }
  if (!isMonotonicNullableBinding(current.project_id, next.project_id)) {
    throw invalidState("Control-plane project_id cannot be cleared or changed.");
  }
  if (current.resume_thread_id !== undefined && (next.resume_thread_id !== current.resume_thread_id || next.project_id !== current.project_id)) {
    throw invalidState("Control-plane continuation thread and project cannot change.");
  }
  if (current.thread_name !== undefined && next.thread_name !== current.thread_name) {
    throw invalidState("The assigned thread name cannot change.");
  }
  if (!isMonotonicProjection(current.projection, next.projection)) {
    throw invalidState("Control-plane projection binding cannot be cleared or changed.");
  }
}

function assertSubmissionBindingTransition(
  current: AgentRunnerControlPlaneState,
  next: AgentRunnerControlPlaneState
): void {
  if (
    current.operation_id !== null
    || current.last_external_status !== null
    || next.operation_id === null
    || next.project_id === null
  ) {
    throw invalidState("Control-plane submission binding is not an exact unbound-to-bound transition.");
  }
  if (current.resume_thread_id !== undefined && (next.resume_thread_id !== current.resume_thread_id || next.project_id !== current.project_id)) {
    throw invalidState("Control-plane continuation thread and project cannot change.");
  }
  if (current.thread_name !== undefined && next.thread_name !== current.thread_name) {
    throw invalidState("The assigned thread name cannot change.");
  }
  if (!isMonotonicProjection(current.projection, next.projection)) {
    throw invalidState("Control-plane projection binding cannot be cleared or changed.");
  }
}

function isMonotonicNullableBinding(previous: string | null, next: string | null): boolean {
  return previous === null ? true : next === previous;
}

function isMonotonicProjection(
  previous: AgentRunnerControlPlaneProjection | undefined,
  next: AgentRunnerControlPlaneProjection | undefined
): boolean {
  if (previous === undefined) return true;
  if (next === undefined) return false;
  if (sameProjection(previous, next)) return true;
  return next.operation_id === previous.operation_id
    && next.turn_index > previous.turn_index;
}

function sameProjection(
  previous: AgentRunnerControlPlaneProjection,
  next: AgentRunnerControlPlaneProjection
): boolean {
  return previous.operation_id === next.operation_id
    && previous.thread_id === next.thread_id
    && previous.turn_id === next.turn_id
    && previous.interaction_id === next.interaction_id
    && previous.interaction_type === next.interaction_type
    && previous.turn_index === next.turn_index
    && previous.created_at === next.created_at
    && JSON.stringify(previous.questions) === JSON.stringify(next.questions);
}

function pickMutableFields(input: ControlPlaneStateUpdateInput): Partial<ControlPlaneMutableFields> {
  return {
    ...(input.operation_id === undefined ? {} : { operation_id: input.operation_id }),
    ...(input.project_id === undefined ? {} : { project_id: input.project_id }),
    ...(input.last_external_status === undefined ? {} : { last_external_status: input.last_external_status }),
    ...(input.projection === undefined ? {} : { projection: input.projection }),
    ...(input.resume_thread_id === undefined ? {} : { resume_thread_id: input.resume_thread_id }),
    ...(input.thread_name === undefined ? {} : { thread_name: input.thread_name })
  };
}

function clientRequestId(repoId: string, runId: string): string {
  return `gpt-repo:${repoId}:${runId}`;
}

const CREATE_FIELDS = new Set([
  "schema_version",
  "repo_id",
  "run_id",
  "provider",
  "client_request_id",
  "operation_type",
  "resume_from_run_id",
  "resume_thread_id",
  "thread_name",
  "operation_id",
  "project_id",
  "last_external_status",
  "projection",
  "created_at",
  "updated_at"
]);

const UPDATE_FIELDS = new Set([
  "schema_version",
  "repo_id",
  "run_id",
  "provider",
  "client_request_id",
  "operation_type",
  "resume_from_run_id",
  "resume_thread_id",
  "thread_name",
  "operation_id",
  "project_id",
  "last_external_status",
  "projection",
  "created_at",
  "updated_at"
]);

function assertKnownFields(input: object, allowed: ReadonlySet<string>): void {
  for (const key of Object.keys(input)) {
    if (!allowed.has(key)) {
      throw invalidState("Runner control-plane state contains an unsupported field.");
    }
  }
}

function assertSerializedSize(value: AgentRunnerControlPlaneState): void {
  if (Buffer.byteLength(`${JSON.stringify(value, null, 2)}\n`, "utf8") > MAX_CONTROL_PLANE_STATE_BYTES) {
    throw invalidState("Runner control-plane state artifact exceeds its size limit.");
  }
}

function stateAlreadyExists(path: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_INVALID_REQUEST", "Runner control-plane state already exists.", {
    diagnostics: { path }
  });
}

function stateNotFound(runId: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_NOT_FOUND", "Runner control-plane state is missing.", {
    diagnostics: { run_id: runId }
  });
}

function invalidState(message: string, path?: string): RepoReaderError {
  return new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", message, {
    diagnostics: path === undefined ? {} : { path }
  });
}

function mutexBusy(path: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_CONTROL_PLANE_INVALID_REQUEST", message, {
    retryable: true,
    diagnostics: { path }
  });
}

function isAlreadyExistsOrLoop(error: unknown): boolean {
  return isAlreadyExistsError(error) || hasErrorCode(error, "ELOOP");
}

function hasErrorCode(error: unknown, code: string): boolean {
  return Boolean(
    error
      && typeof error === "object"
      && "code" in error
      && (error as { code?: unknown }).code === code
  );
}
