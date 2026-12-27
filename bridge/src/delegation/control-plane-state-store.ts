import { randomUUID } from "node:crypto";
import { z, ZodError } from "zod";
import {
  AgentRunnerControlPlaneStateSchema,
  AgentRunnerRunIdSchema,
  type AgentRunnerControlPlaneState
} from "./artifact-contracts.js";
import type { AgentRunnerControlPlaneProjection } from "./artifact-contracts.js";
import { removeClaimedMarker } from "./marker.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { runPaths } from "./run-store.js";
import { clockDate, nextTimestamp } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";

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
  "operation_id" | "project_id" | "pi_cwd_submission" | "last_external_status" | "observation" | "projection" | "resume_thread_id" | "thread_name"
>;

export type ControlPlaneStateCreateInput = Partial<ControlPlaneMutableFields> & {
  repo_id: string;
  run_id: string;
  schema_version?: 1;
  provider: AgentRunnerControlPlaneState["provider"];
  client_request_id?: string;
  operation_type?: AgentRunnerControlPlaneState["operation_type"];
  resume_from_run_id?: string;
  created_at?: string;
  updated_at?: string;
};

export type ControlPlaneStateUpdateInput = Partial<ControlPlaneMutableFields> & {
  repo_id: string;
  run_id: string;
  provider?: AgentRunnerControlPlaneState["provider"];
  client_request_id?: string;
  operation_type?: AgentRunnerControlPlaneState["operation_type"];
  resume_from_run_id?: string;
  schema_version?: 1;
  created_at?: string;
  updated_at?: string;
};

export type ControlPlaneStatePatch = Partial<ControlPlaneMutableFields> & {
  provider?: AgentRunnerControlPlaneState["provider"];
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
    const { run_dir, control_plane_path } = runPaths(state.run_id);
    await assertSafeRunDirectory(this.root, run_dir);
    if (!await createExclusiveRunJson(this.root, control_plane_path, state)) throw stateAlreadyExists(control_plane_path);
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
        ...pickMutableFields(input, current),
        updated_at: nextTimestamp(current.updated_at, clockDate(this.now))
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
        ...pickMutableFields(input, current),
        updated_at: nextTimestamp(current.updated_at, clockDate(this.now))
      });
      assertSubmissionBindingTransition(current, next);
      assertSerializedSize(next);
      await writeSafeRunJson(this.root, runPaths(next.run_id).control_plane_path, next);
      return next;
    });
  }

  /** Create on first write, otherwise apply an identity-bound update. */
  async write(input: ControlPlaneStateCreateInput): Promise<AgentRunnerControlPlaneState> {
    const existing = await this.read(input.repo_id, input.run_id);
    if (existing === undefined) {
      return this.create(input);
    }
    return this.update(input);
  }

  private makeInitialState(input: ControlPlaneStateCreateInput): AgentRunnerControlPlaneState {
    validateCreateInput(input);
    const expectedClientRequestId = clientRequestId(input.repo_id, input.run_id);
    const createdAt = input.created_at ?? input.updated_at ?? clockDate(this.now).toISOString();
    const updatedAt = input.updated_at ?? createdAt;
    if (createdAt !== updatedAt) {
      throw invalidState("Control-plane state created_at and updated_at must match.");
    }
    const state = AgentRunnerControlPlaneStateSchema.parse({
      schema_version: 1,
      repo_id: input.repo_id,
      run_id: input.run_id,
      provider: input.provider,
      client_request_id: input.client_request_id ?? expectedClientRequestId,
      operation_type: input.operation_type ?? (input.resume_from_run_id === undefined ? "start_chat" : "send_message"),
      ...(input.resume_from_run_id === undefined ? {} : { resume_from_run_id: input.resume_from_run_id }),
      ...(input.resume_thread_id === undefined ? {} : { resume_thread_id: input.resume_thread_id }),
      ...(input.thread_name === undefined ? {} : { thread_name: input.thread_name }),
      operation_id: input.operation_id ?? null,
      project_id: input.project_id ?? null,
      ...(input.pi_cwd_submission ? { pi_cwd_submission: true } : {}),
      last_external_status: input.last_external_status ?? null,
      ...(input.observation === undefined ? {} : { observation: input.observation, observation_revision: 1 }),
      ...(input.projection === undefined ? {} : { projection: input.projection }),
      created_at: createdAt,
      updated_at: updatedAt
    });
    assertSerializedSize(state);
    return state;
  }

  private async withUpdateMutex<T>(runId: string, operation: () => Promise<T>): Promise<T> {
    const paths = runPaths(runId);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    const handle = await acquireControlPlaneUpdateMutex(this.root, runId, this.now);
    try {
      return await operation();
    } finally {
      await removeClaimedMarker(this.root, handle.relative_path, handle.marker,
        (path) => readControlPlaneUpdateMutex(this.root, path));
    }
  }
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
    const marker = newControlPlaneUpdateMutex(now);
    if (await createExclusiveRunJson(root, relativePath, marker)) return { relative_path: relativePath, marker };

    const observed = await readControlPlaneUpdateMutex(root, relativePath);
    if (observed === undefined) continue;
    if (!isControlPlaneUpdateMutexStale(observed, now)) {
      throw mutexBusy(relativePath, "Runner control-plane state is being updated.");
    }
    const recovered = await removeClaimedMarker(root, relativePath, observed,
      (path) => readControlPlaneUpdateMutex(root, path), (value) => isControlPlaneUpdateMutexStale(value, now));
    if (!recovered) throw mutexBusy(relativePath, "Runner control-plane update mutex changed during recovery.");
  }
  throw mutexBusy(relativePath, "Runner control-plane state update contention did not settle.");
}

function newControlPlaneUpdateMutex(now: () => Date): ControlPlaneUpdateMutex {
  const timestamp = clockDate(now).toISOString();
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
  if (Date.parse(marker.updated_at) < Date.parse(marker.created_at)) {
    throw invalidState("Runner control-plane update mutex timestamps are invalid.", relativePath);
  }
  return marker;
}

function isControlPlaneUpdateMutexStale(marker: ControlPlaneUpdateMutex, now: () => Date): boolean {
  return clockDate(now).getTime() - Date.parse(marker.updated_at) > CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS;
}

function parseState(raw: string, path: string): AgentRunnerControlPlaneState {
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
  if (input.operation_type !== undefined && input.operation_type !== "start_chat" && input.operation_type !== "send_message") {
    throw invalidState("Control-plane operation type is invalid.");
  }
}

function validateUpdateInput(input: ControlPlaneStateUpdateInput): void {
  assertKnownFields(input, UPDATE_FIELDS);
  validateLookupIdentity(input.repo_id, input.run_id);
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
    input.provider !== undefined && input.provider !== current.provider
    || input.client_request_id !== undefined && input.client_request_id !== current.client_request_id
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
  assertThreadAndProjectionBindings(current, next);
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
  assertThreadAndProjectionBindings(current, next);
}

function assertThreadAndProjectionBindings(
  current: AgentRunnerControlPlaneState,
  next: AgentRunnerControlPlaneState
): void {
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

function pickMutableFields(input: ControlPlaneStateUpdateInput, current: AgentRunnerControlPlaneState) {
  return {
    ...(input.operation_id === undefined ? {} : { operation_id: input.operation_id }),
    ...(input.project_id === undefined ? {} : { project_id: input.project_id }),
    ...(input.pi_cwd_submission === undefined ? {} : { pi_cwd_submission: input.pi_cwd_submission }),
    ...(input.last_external_status === undefined ? {} : { last_external_status: input.last_external_status }),
    ...(input.observation === undefined ? {} : {
      observation: input.observation,
      observation_revision: (current.observation_revision ?? 0) + 1
    }),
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
  "pi_cwd_submission",
  "last_external_status",
  "observation",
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
  "pi_cwd_submission",
  "last_external_status",
  "observation",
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
