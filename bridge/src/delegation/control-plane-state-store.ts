import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { isDeepStrictEqual } from "node:util";
import { z, ZodError } from "zod";
import {
  AgentRunnerControlPlaneStateSchema,
  BoundedControlPlaneRepositoryIdSchema,
  formatClientRequestId,
  type AgentRunnerControlPlaneProjection,
  type AgentRunnerControlPlaneState
} from "./artifact-contracts.js";
import { recoverStaleMarker, removeClaimedMarker, retrySharedRename } from "./marker.js";
import { assertSafeRunDirectory, createExclusiveRunJson, readSafeRunArtifact, writeSafeRunJson } from "./safe-artifact.js";
import { runPaths } from "../services/codex-run-paths.js";
import { clockDate, nextTimestamp } from "./clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";

const MAX_CONTROL_PLANE_STATE_BYTES = 64 * 1024;

/** Fixed bound for recovering an abandoned update mutex. */
export const CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS = 5 * 60 * 1_000;

const MAX_CONTROL_PLANE_UPDATE_MUTEX_BYTES = 8 * 1024;

const MutexTimes = {
  created_at: z.string().max(64).datetime(),
  updated_at: z.string().max(64).datetime()
};
const ControlPlaneUpdateMutexSchema = z.discriminatedUnion("schema_version", [
  // A previous process may have crashed holding a v1 marker. Recover it only after full validation.
  z.strictObject({ schema_version: z.literal(1), owner_id: z.string().uuid(), lease_token: z.string().uuid(), ...MutexTimes }),
  z.strictObject({ schema_version: z.literal(2), token: z.string().uuid(), ...MutexTimes })
]);

type ControlPlaneUpdateMutex = z.infer<typeof ControlPlaneUpdateMutexSchema>;

type RunIdentity = Pick<AgentRunnerControlPlaneState, "repo_id" | "run_id">;
type ControlPlaneStatePatch = Partial<Omit<AgentRunnerControlPlaneState, keyof RunIdentity | "observation_revision">>;
type ControlPlaneStateUpdateInput = RunIdentity & ControlPlaneStatePatch;
type ControlPlaneStateCreateInput = ControlPlaneStateUpdateInput & Pick<AgentRunnerControlPlaneState, "provider">;
type SubmissionBinding = ControlPlaneStatePatch & { operation_id: string; project_id: string };
type UpdateArgs<Patch = ControlPlaneStatePatch> =
  | [input: RunIdentity & Patch]
  | [repoId: string, runId: string, patch: Patch];

function updateInput(args: UpdateArgs): ControlPlaneStateUpdateInput {
  if (args.length === 1) return args[0];
  const [repo_id, run_id, patch] = args;
  if ("repo_id" in patch || "run_id" in patch) {
    throw invalidState("Control-plane patch cannot override the selected run.");
  }
  return { ...patch, repo_id, run_id };
}

type ControlPlaneStateStoreOptions = {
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
    validateRepoId(repoId);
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
  async update(...args: UpdateArgs): Promise<AgentRunnerControlPlaneState> {
    return this.mutate(updateInput(args), assertMonotonicBinding);
  }

  /**
   * Complete one validated start submission and establish its upstream
   * operation binding atomically. This is intentionally narrower than update:
   * a legacy provisional project identity may be replaced only while no
   * operation or external status has been durably bound yet.
   */
  async bindSubmission(...args: UpdateArgs<SubmissionBinding>): Promise<AgentRunnerControlPlaneState> {
    const input = updateInput(args);
    if (input.operation_id == null || input.project_id == null) {
      throw invalidState("Control-plane submission binding requires concrete operation and project identities.");
    }
    return this.mutate(input, assertSubmissionBindingTransition);
  }

  private makeInitialState(input: ControlPlaneStateCreateInput): AgentRunnerControlPlaneState {
    validateStateInput(input);
    const createdAt = input.created_at ?? input.updated_at ?? clockDate(this.now).toISOString();
    const updatedAt = input.updated_at ?? createdAt;
    if (createdAt !== updatedAt) {
      throw invalidState("Control-plane state created_at and updated_at must match.");
    }
    const state = AgentRunnerControlPlaneStateSchema.parse({
      ...input,
      schema_version: 1,
      client_request_id: input.client_request_id ?? formatClientRequestId(input.repo_id, input.run_id),
      operation_type: input.operation_type ?? (input.resume_from_run_id === undefined ? "start_chat" : "send_message"),
      operation_id: input.operation_id ?? null,
      project_id: input.project_id ?? null,
      last_external_status: input.last_external_status ?? null,
      ...(input.observation === undefined ? {} : { observation_revision: 1 }),
      created_at: createdAt,
      updated_at: updatedAt
    });
    assertSerializedSize(state);
    return state;
  }

  private async mutate(
    input: ControlPlaneStateUpdateInput,
    assertTransition: (current: AgentRunnerControlPlaneState, next: AgentRunnerControlPlaneState) => void
  ): Promise<AgentRunnerControlPlaneState> {
    validateStateInput(input);
    const paths = runPaths(input.run_id);
    await assertSafeRunDirectory(this.root, paths.run_dir);
    return withRunUpdateMutex(this.root, controlPlaneUpdateMutexPath(input.run_id), async () => {
      const current = await this.read(input.repo_id, input.run_id);
      if (current === undefined) throw stateNotFound(input.run_id);
      assertUpdateIdentity(input, current);
      const next = AgentRunnerControlPlaneStateSchema.parse({
        ...current,
        ...pickMutableFields(input, current),
        updated_at: nextTimestamp(current.updated_at, clockDate(this.now))
      });
      assertTransition(current, next);
      assertThreadAndProjectionBindings(current, next);
      assertSerializedSize(next);
      await writeSafeRunJson(this.root, paths.control_plane_path, next);
      return next;
    }, { now: this.now });
  }
}

export function controlPlaneUpdateMutexPath(runId: string): string {
  return `${runPaths(runId).control_plane_path}.tmp-lock`;
}

/** Serialize a short read/decision/write across processes in a checked run directory. */
export async function withRunUpdateMutex<T>(
  root: string,
  relativePath: string,
  update: () => Promise<T>,
  { now = () => new Date(), waitMs = 0, authorizeWrite }: {
    now?: () => Date;
    waitMs?: number;
    authorizeWrite?: (path: string, bytes: number) => void;
  } = {}
): Promise<T> {
  const deadline = performance.now() + waitMs;
  const read = (path: string) => readControlPlaneUpdateMutex(root, path);
  for (let attempt = 0; attempt < 4 || performance.now() < deadline; attempt++) {
    const marker = newControlPlaneUpdateMutex(now);
    authorizeWrite?.(relativePath, Buffer.byteLength(JSON.stringify(marker, null, 2)) + 1);
    if (await createExclusiveRunJson(root, relativePath, marker)) {
      try {
        return await update();
      } finally {
        await retrySharedRename(() => removeClaimedMarker(root, relativePath, marker, read));
      }
    }
    const holder = await recoverStaleMarker(root, relativePath, read, (value) => isControlPlaneUpdateMutexStale(value, now));
    if (holder === "active") {
      if (performance.now() >= deadline) throw mutexBusy(relativePath, "Runner state is being updated.");
      await delay(10);
    }
    if (holder === "changed") throw mutexBusy(relativePath, "Runner update mutex changed during recovery.");
  }
  throw mutexBusy(relativePath, "Runner state update contention did not settle.");
}

function newControlPlaneUpdateMutex(now: () => Date): ControlPlaneUpdateMutex {
  const timestamp = clockDate(now).toISOString();
  return {
    schema_version: 2,
    token: randomUUID(),
    created_at: timestamp,
    updated_at: timestamp
  };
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

function validateRepoId(repoId: string): void {
  if (!BoundedControlPlaneRepositoryIdSchema.safeParse(repoId).success) {
    throw invalidState("Invalid control-plane repository identity.");
  }
}

function validateStateInput(input: ControlPlaneStateUpdateInput): void {
  for (const key of Object.keys(input)) {
    if (!STATE_FIELDS.has(key)) throw invalidState("Runner control-plane state contains an unsupported field.");
  }
  validateRepoId(input.repo_id);
  if (input.schema_version !== undefined && input.schema_version !== 1) {
    throw invalidState("Control-plane schema version is immutable.");
  }
  if (input.operation_type !== undefined && input.operation_type !== "start_chat" && input.operation_type !== "send_message") {
    throw invalidState("Control-plane operation type is invalid.");
  }
}

function assertStateIdentity(
  state: AgentRunnerControlPlaneState,
  repoId: string,
  runId: string,
  path: string
): void {
  if (state.repo_id !== repoId || state.run_id !== runId) {
    throw invalidState("Runner control-plane state identity does not match the selected run.", path);
  }
}

function assertUpdateIdentity(
  input: ControlPlaneStateUpdateInput,
  current: AgentRunnerControlPlaneState
): void {
  if (
    input.provider !== undefined && input.provider !== current.provider
    || input.client_request_id !== undefined && input.client_request_id !== current.client_request_id
    || input.operation_type !== undefined && input.operation_type !== current.operation_type
    || input.resume_from_run_id !== undefined && input.resume_from_run_id !== current.resume_from_run_id
    || input.created_at !== undefined && input.created_at !== current.created_at
  ) {
    throw invalidState("Runner control-plane immutable identity cannot change.");
  }
}

function assertMonotonicBinding(
  current: AgentRunnerControlPlaneState,
  next: AgentRunnerControlPlaneState
): void {
  if (current.operation_id !== null && next.operation_id !== current.operation_id) {
    throw invalidState("Control-plane operation_id cannot be cleared or changed.");
  }
  if (current.project_id !== null && next.project_id !== current.project_id) {
    throw invalidState("Control-plane project_id cannot be cleared or changed.");
  }
}

function assertSubmissionBindingTransition(current: AgentRunnerControlPlaneState): void {
  if (current.operation_id !== null || current.last_external_status !== null) {
    throw invalidState("Control-plane submission binding is not an exact unbound-to-bound transition.");
  }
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

function isMonotonicProjection(
  previous: AgentRunnerControlPlaneProjection | undefined,
  next: AgentRunnerControlPlaneProjection | undefined
): boolean {
  if (previous === undefined) return true;
  if (next === undefined) return false;
  if (isDeepStrictEqual(previous, next)) return true;
  return next.operation_id === previous.operation_id
    && next.turn_index > previous.turn_index;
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

const STATE_FIELDS = new Set([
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
