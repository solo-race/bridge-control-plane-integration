import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerControlPlaneStateSchema,
  type AgentRunnerControlPlaneState
} from "../src/delegation/artifact-contracts.js";
import {
  CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS,
  ControlPlaneStateStore,
  controlPlaneUpdateMutexPath
} from "../src/delegation/control-plane-state-store.js";
import { runPaths } from "../src/delegation/run-store.js";

const REPO_ID = "fixture";
const RUN_ID = "2026-09-01T120000Z-control-plane-state";
const OTHER_RUN_ID = "2026-09-01T120001Z-control-plane-other";
const INITIAL_TIME = "2026-09-01T12:00:00.000Z";
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("ControlPlaneStateStore", () => {
  test("persists a continuation checkpoint and rejects changing its thread, project or operation kind", async () => {
    const fixture = await createFixture();
    const store = createStore(fixture.root, fakeClock());
    await store.create({ ...baseInput(), operation_type: "send_message", resume_from_run_id: OTHER_RUN_ID });
    await store.update(REPO_ID, RUN_ID, { project_id: "project-a", resume_thread_id: "thread-a" });
    await store.bindSubmission(REPO_ID, RUN_ID, { operation_id: "operation-a", project_id: "project-a" });
    expect(await store.read(REPO_ID, RUN_ID)).toMatchObject({
      operation_type: "send_message", resume_from_run_id: OTHER_RUN_ID,
      resume_thread_id: "thread-a", operation_id: "operation-a"
    });
    await expect(store.update(REPO_ID, RUN_ID, { resume_thread_id: "thread-b" })).rejects.toBeDefined();
    await expect(store.update(REPO_ID, RUN_ID, { project_id: "project-b" })).rejects.toBeDefined();
    await expect(store.update(REPO_ID, RUN_ID, { operation_type: "start_chat" })).rejects.toBeDefined();
  });
  test("returns undefined for a missing binding and writes a valid null binding", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);

    await expect(store.read(REPO_ID, RUN_ID)).resolves.toBeUndefined();

    const state = await store.create(baseInput());

    expect(AgentRunnerControlPlaneStateSchema.parse(state)).toEqual(state);
    expect(state).toMatchObject({
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: RUN_ID,
      provider: "codex_app_server",
      client_request_id: `gpt-repo:${REPO_ID}:${RUN_ID}`,
      operation_type: "start_chat",
      operation_id: null,
      project_id: null,
      last_external_status: null,
      created_at: INITIAL_TIME,
      updated_at: INITIAL_TIME
    });
    await expect(store.read(REPO_ID, RUN_ID)).resolves.toEqual(state);
  });

  test("reloads a valid binding through a new store instance with the exact stable request id", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const written = await createStore(fixture.root, clock).create(baseInput());
    const reloaded = createStore(fixture.root, clock);

    await expect(reloaded.read(REPO_ID, RUN_ID)).resolves.toEqual(written);
    expect(written.client_request_id).toBe(`gpt-repo:${REPO_ID}:${RUN_ID}`);
    await expect(reloaded.update({
      ...baseInput(),
      client_request_id: `gpt-repo:other:${RUN_ID}`
    })).rejects.toBeDefined();
  });

  test("allows null-to-concrete operation identity and an idempotent repeat", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const initial = await store.create(baseInput());
    clock.advance(1_000);

    const bound = await store.update({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "project-a",
      last_external_status: "queued"
    });
    expect(bound).toMatchObject({
      ...initial,
      operation_id: "operation-a",
      project_id: "project-a",
      last_external_status: "queued",
      created_at: initial.created_at,
      updated_at: "2026-09-01T12:00:01.000Z"
    });

    clock.advance(1_000);
    const repeated = await store.update({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "project-a",
      last_external_status: "running"
    });
    expect(repeated).toMatchObject({
      ...bound,
      last_external_status: "running",
      created_at: initial.created_at,
      updated_at: "2026-09-01T12:00:02.000Z"
    });
  });

  test("rejects operation identity changes and concrete-to-null clearing", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const bound = await store.create({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "project-a",
      last_external_status: "running"
    });
    const path = statePath(fixture.root, RUN_ID);
    const before = await readFile(path, "utf8");

    await expect(store.update({
      ...baseInput(),
      operation_id: "operation-b",
      project_id: "project-a",
      last_external_status: "running"
    })).rejects.toBeDefined();
    await expect(store.update({
      ...baseInput(),
      operation_id: null,
      project_id: "project-a",
      last_external_status: "running"
    })).rejects.toBeDefined();

    expect(await readFile(path, "utf8")).toBe(before);
    await expect(store.read(REPO_ID, RUN_ID)).resolves.toEqual(bound);
  });

  test("applies equivalent monotonic rules to project identity", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    await store.create({ ...baseInput(), project_id: "project-a" });

    await expect(store.update({ ...baseInput(), project_id: "project-a" })).resolves.toMatchObject({
      project_id: "project-a"
    });
    await expect(store.update({ ...baseInput(), project_id: "project-b" })).rejects.toBeDefined();
    await expect(store.update({ ...baseInput(), project_id: null })).rejects.toBeDefined();
  });

  test("binds a legacy provisional project only with a concrete operation", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const initial = await store.create({ ...baseInput(), project_id: "legacy-project" });
    clock.advance(1_000);

    const bound = await store.bindSubmission({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "canonical-project",
      last_external_status: "queued"
    });

    expect(bound).toMatchObject({
      ...initial,
      operation_id: "operation-a",
      project_id: "canonical-project",
      last_external_status: "queued",
      created_at: initial.created_at,
      updated_at: "2026-09-01T12:00:01.000Z"
    });
  });

  test("submission binding rejects non-exact transitions and immutable identity changes", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    await store.create({ ...baseInput(), project_id: "legacy-project" });
    await store.bindSubmission({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "canonical-project",
      last_external_status: "queued"
    });

    await expect(store.bindSubmission({
      ...baseInput(),
      operation_id: "operation-b",
      project_id: "canonical-project",
      last_external_status: "running"
    })).rejects.toBeDefined();
    await expect(store.bindSubmission({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "other-project",
      last_external_status: "running"
    })).rejects.toBeDefined();
    await expect(store.bindSubmission({
      ...baseInput(),
      client_request_id: "gpt-repo:other:2026-09-01T120000Z-control-plane-state",
      operation_id: "operation-a",
      project_id: "canonical-project",
      last_external_status: "running"
    })).rejects.toBeDefined();

    const provisional = await createStore(fixture.root, clock).read(REPO_ID, RUN_ID);
    expect(provisional).toMatchObject({ operation_id: "operation-a", project_id: "canonical-project" });
  });

  test("accepts every supported operation status and rejects unsupported or unbounded values", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const statuses = [
      "queued",
      "starting_app_server",
      "starting_thread",
      "starting_review",
      "starting_turn",
      "accepted",
      "started",
      "running",
      "first_message_received",
      "waiting_for_approval",
      "waiting_for_user_input",
      "completed",
      "failed",
      "aborted",
      "cancelled",
      "canceled",
      "interrupted",
      "orphaned",
      "unknown_after_app_server_exit"
    ] as const;

    await store.create(baseInput());
    for (const status of statuses) {
      await expect(store.update({ ...baseInput(), last_external_status: status })).resolves.toMatchObject({ last_external_status: status });
    }
    await expect(store.update({ ...baseInput(), last_external_status: "not-a-status" as never })).rejects.toBeDefined();
    await expect(store.update({ ...baseInput(), project_id: "x".repeat(1_025) })).rejects.toBeDefined();
  });

  test("rejects repository, run, client, provider, and operation identity mismatches", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    await store.create(baseInput());

    await expect(store.read("other-repo", RUN_ID)).rejects.toBeDefined();
    await expect(store.update({ ...baseInput(), client_request_id: "gpt-repo:fixture:other-run" })).rejects.toBeDefined();

    const path = statePath(fixture.root, RUN_ID);
    const valid = await readState(path);
    for (const override of [
      { repo_id: "other-repo", client_request_id: `gpt-repo:other-repo:${RUN_ID}` },
      { client_request_id: "wrong-request" },
      { run_id: OTHER_RUN_ID, client_request_id: `gpt-repo:${REPO_ID}:${OTHER_RUN_ID}` },
      { provider: "codex_sdk" },
      { operation_type: "send_message" }
    ]) {
      await writeFile(path, JSON.stringify({ ...valid, ...override }), "utf8");
      await expect(store.read(REPO_ID, RUN_ID)).rejects.toBeDefined();
    }
  });

  test("a positional patch cannot redirect the selected run or set a server-managed revision", async () => {
    const { root } = await createFixture();
    const store = createStore(root, fakeClock());
    const initial = await store.create(baseInput());
    const patch = { run_id: RUN_ID, operation_id: "operation-a", project_id: "project-a" };

    await expect(store.update(REPO_ID, OTHER_RUN_ID, patch)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    await expect(store.bindSubmission(REPO_ID, OTHER_RUN_ID, patch)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    const unsupported = { ...baseInput(), observation_revision: 1 };
    await expect(store.update(unsupported)).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
    expect(await store.read(REPO_ID, RUN_ID)).toEqual(initial);
  });

  test("fails closed on malformed and oversized artifacts", async () => {
    const fixture = await createFixture();
    const store = createStore(fixture.root, fakeClock());
    const path = statePath(fixture.root, RUN_ID);

    await writeFile(path, "{ malformed\n", "utf8");
    await expect(store.read(REPO_ID, RUN_ID)).rejects.toBeDefined();

    await writeFile(path, "x".repeat(200_000), "utf8");
    await expect(store.read(REPO_ID, RUN_ID)).rejects.toBeDefined();
  });

  test("fails closed on an unsafe directory and preserves a symlink target where supported", async ({ skip }) => {
    const fixture = await createFixture();
    const store = createStore(fixture.root, fakeClock());
    const path = statePath(fixture.root, RUN_ID);

    await mkdir(path);
    await expect(store.read(REPO_ID, RUN_ID)).rejects.toBeDefined();
    await rm(path, { recursive: true, force: true });

    const outsideRoot = await mkdtemp(join(tmpdir(), "control-plane-state-outside-"));
    tempRoots.push(outsideRoot);
    const outsidePath = join(outsideRoot, "outside-state.json");
    const outsideContent = "outside control-plane state\n";
    await writeFile(outsidePath, outsideContent, "utf8");
    try {
      await symlink(outsidePath, path);
    } catch (error) {
      if (isSymlinkUnavailable(error)) {
        skip("Symlink creation is unavailable on this platform.");
        return;
      }
      throw error;
    }

    await expect(store.read(REPO_ID, RUN_ID)).rejects.toBeDefined();
    await expect(store.create(baseInput())).rejects.toBeDefined();
    expect(await readFile(outsidePath, "utf8")).toBe(outsideContent);
  });

  test("updates atomically while preserving created_at and advancing updated_at", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const initial = await store.create(baseInput());
    clock.advance(10_000);

    const updated = await store.update({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "project-a",
      last_external_status: "accepted"
    });

    expect(updated.created_at).toBe(initial.created_at);
    expect(updated.updated_at).toBe("2026-09-01T12:00:10.000Z");
    expect(updated.updated_at).not.toBe(initial.updated_at);
    expect(AgentRunnerControlPlaneStateSchema.parse(JSON.parse(await readFile(statePath(fixture.root, RUN_ID), "utf8")))).toEqual(updated);
    expect((await readdir(join(fixture.root, runPaths(RUN_ID).run_dir))).some((name) => name.includes(".tmp-") && name.startsWith("runner.control-plane.json"))).toBe(false);
  });

  test("does not represent prompt, output, secret, or arbitrary metadata fields", () => {
    const base = completeState();
    expect(AgentRunnerControlPlaneStateSchema.parse(base)).toEqual(base);

    for (const [field, value] of [
      ["prompt", "prompt contents"],
      ["output", "command output"],
      ["secret", "access-token"],
      ["environment", { API_KEY: "secret" }],
      ["metadata", { arbitrary: true }]
    ] as const) {
      expect(AgentRunnerControlPlaneStateSchema.safeParse({ ...base, [field]: value }).success).toBe(false);
    }
    expect(Object.keys(base).sort()).toEqual([
      "client_request_id",
      "created_at",
      "last_external_status",
      "operation_id",
      "operation_type",
      "project_id",
      "provider",
      "repo_id",
      "run_id",
      "schema_version",
      "updated_at"
    ]);
  });

  test.each([1, 2])("a fresh v%i update mutex blocks updates and remains untouched", async (version) => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    await store.create(baseInput());
    const path = mutexPath(fixture.root);
    const marker = updateMutexMarker(INITIAL_TIME, version);
    await writeFile(path, `${JSON.stringify(marker)}\n`, "utf8");
    const before = await readFile(path, "utf8");

    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toBeDefined();

    expect(await readFile(path, "utf8")).toBe(before);
    await expect(store.read(REPO_ID, RUN_ID)).resolves.toMatchObject({ operation_id: null });
  });

  test("a mutex with reversed timestamps is not a stale claim", async () => {
    const { root } = await createFixture();
    const store = createStore(root, fakeClock());
    await store.create(baseInput());
    const marker = { ...updateMutexMarker(INITIAL_TIME), updated_at: staleTimestamp() };
    await writeFile(mutexPath(root), JSON.stringify(marker));

    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
    expect(await readState(mutexPath(root))).toEqual(marker);
  });

  test("restores a mutex that was refreshed between observation and quarantine", async () => {
    const { root } = await createFixture();
    await createStore(root, fakeClock()).create(baseInput());
    const stale = updateMutexMarker(staleTimestamp());
    const refreshed = { ...stale, updated_at: INITIAL_TIME };
    const path = mutexPath(root);
    await writeFile(path, JSON.stringify(stale));
    let reads = 0;
    const store = new ControlPlaneStateStore(root, {
      now: () => {
        // The first read creates our candidate; the second checks the incumbent.
        if (++reads === 2) writeFileSync(path, JSON.stringify(refreshed));
        return new Date(INITIAL_TIME);
      }
    });

    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST", retryable: true
    });
    expect(await readState(path)).toEqual(refreshed);
    await expect(store.read(REPO_ID, RUN_ID)).resolves.toMatchObject({ operation_id: null });
  });

  test.each([1, 2])("a stale v%i update mutex is recovered before applying an update", async (version) => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    await store.create(baseInput());
    await writeFile(mutexPath(fixture.root), `${JSON.stringify(updateMutexMarker(staleTimestamp(), version))}\n`, "utf8");

    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).resolves.toMatchObject({
      operation_id: "operation-a"
    });
    await expect(readFile(mutexPath(fixture.root), "utf8")).rejects.toBeDefined();
  });

  test("two stores contending after a crashed mutex leave one durable operation binding", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    await createStore(fixture.root, clock).create(baseInput());
    await writeFile(mutexPath(fixture.root), `${JSON.stringify(updateMutexMarker(staleTimestamp()))}\n`, "utf8");

    const results = await Promise.allSettled([
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { operation_id: "operation-a" }),
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { operation_id: "operation-b" })
    ]);
    const accepted = results.filter((result): result is PromiseFulfilledResult<AgentRunnerControlPlaneState> => result.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    await expect(createStore(fixture.root, clock).read(REPO_ID, RUN_ID)).resolves.toMatchObject({
      operation_id: accepted[0]!.value.operation_id
    });
  });

  test("concurrent conflicting project bindings accept one winner", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    await createStore(fixture.root, clock).create(baseInput());

    const results = await Promise.allSettled([
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { project_id: "project-a" }),
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { project_id: "project-b" })
    ]);
    const accepted = results.filter((result): result is PromiseFulfilledResult<AgentRunnerControlPlaneState> => result.status === "fulfilled");
    expect(accepted).toHaveLength(1);
    await expect(createStore(fixture.root, clock).read(REPO_ID, RUN_ID)).resolves.toMatchObject({
      project_id: accepted[0]!.value.project_id
    });
  });

  test("concurrent identical bindings remain idempotent", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    await createStore(fixture.root, clock).create(baseInput());

    const results = await Promise.allSettled([
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { operation_id: "operation-a", project_id: "project-a" }),
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { operation_id: "operation-a", project_id: "project-a" })
    ]);
    const accepted = results.filter((result): result is PromiseFulfilledResult<AgentRunnerControlPlaneState> => result.status === "fulfilled");
    expect(accepted.length).toBeGreaterThanOrEqual(1);
    expect(new Set(accepted.map((result) => `${result.value.operation_id}:${result.value.project_id}`))).toEqual(new Set(["operation-a:project-a"]));
    await expect(createStore(fixture.root, clock).read(REPO_ID, RUN_ID)).resolves.toMatchObject({
      operation_id: "operation-a",
      project_id: "project-a"
    });
  });

  test("a stale writer cannot overwrite a concrete binding established by another store", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const staleWriter = createStore(fixture.root, clock);
    await staleWriter.create(baseInput());
    await staleWriter.read(REPO_ID, RUN_ID);
    await createStore(fixture.root, clock).update(REPO_ID, RUN_ID, { operation_id: "operation-b" });

    await expect(staleWriter.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toBeDefined();
    await expect(staleWriter.read(REPO_ID, RUN_ID)).resolves.toMatchObject({ operation_id: "operation-b" });
  });

  test("concurrent status updates preserve the established operation and project identities", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    await createStore(fixture.root, clock).create({
      ...baseInput(),
      operation_id: "operation-a",
      project_id: "project-a"
    });

    const results = await Promise.allSettled([
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, {
        operation_id: "operation-a",
        project_id: "project-a",
        last_external_status: "running"
      }),
      createStore(fixture.root, clock).update(REPO_ID, RUN_ID, {
        operation_id: "operation-a",
        project_id: "project-a",
        last_external_status: "completed"
      })
    ]);
    expect(results.some((result) => result.status === "fulfilled")).toBe(true);
    await expect(createStore(fixture.root, clock).read(REPO_ID, RUN_ID)).resolves.toMatchObject({
      operation_id: "operation-a",
      project_id: "project-a"
    });
  });

  test("fails closed on malformed or unsafe update mutex artifacts", async ({ skip }) => {
    const fixture = await createFixture();
    const store = createStore(fixture.root, fakeClock());
    await store.create(baseInput());
    const path = mutexPath(fixture.root);

    await writeFile(path, "{ malformed\n", "utf8");
    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toBeDefined();
    await rm(path, { force: true });

    await mkdir(path);
    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toBeDefined();
    await rm(path, { recursive: true, force: true });

    const outsideRoot = await mkdtemp(join(tmpdir(), "control-plane-mutex-outside-"));
    tempRoots.push(outsideRoot);
    const outsidePath = join(outsideRoot, "outside-mutex.json");
    await writeFile(outsidePath, `${JSON.stringify(updateMutexMarker(INITIAL_TIME))}\n`, "utf8");
    try {
      await symlink(outsidePath, path);
    } catch (error) {
      if (isSymlinkUnavailable(error)) {
        skip("Symlink creation is unavailable on this platform.");
        return;
      }
      throw error;
    }
    await expect(store.update(REPO_ID, RUN_ID, { operation_id: "operation-a" })).rejects.toBeDefined();
    expect(await readFile(outsidePath, "utf8")).toContain("owner_id");
  });
});

type FakeClock = {
  now: () => Date;
  advance: (milliseconds: number) => void;
};

function fakeClock(initial = INITIAL_TIME): FakeClock {
  let current = new Date(initial);
  return {
    now: () => new Date(current),
    advance: (milliseconds) => {
      current = new Date(current.getTime() + milliseconds);
    }
  };
}

function createStore(root: string, clock: FakeClock): ControlPlaneStateStore {
  return new ControlPlaneStateStore(root, { now: clock.now });
}

function baseInput(): Omit<AgentRunnerControlPlaneState, "schema_version" | "created_at" | "updated_at"> {
  return {
    repo_id: REPO_ID,
    run_id: RUN_ID,
    provider: "codex_app_server",
    client_request_id: `gpt-repo:${REPO_ID}:${RUN_ID}`,
    operation_type: "start_chat",
    operation_id: null,
    project_id: null,
    last_external_status: null
  };
}

function completeState(): AgentRunnerControlPlaneState {
  return AgentRunnerControlPlaneStateSchema.parse({
    schema_version: 1,
    ...baseInput(),
    created_at: INITIAL_TIME,
    updated_at: INITIAL_TIME
  });
}

function statePath(root: string, runId: string): string {
  return join(root, runPaths(runId).control_plane_path);
}

function mutexPath(root: string, runId = RUN_ID): string {
  return join(root, controlPlaneUpdateMutexPath(runId));
}

function updateMutexMarker(timestamp: string, version = 1): Record<string, unknown> {
  if (version === 2) {
    return {
      schema_version: 2,
      token: "00000000-0000-4000-8000-000000000003",
      created_at: timestamp,
      updated_at: timestamp
    };
  }
  return {
    schema_version: 1,
    owner_id: "00000000-0000-4000-8000-000000000001",
    lease_token: "00000000-0000-4000-8000-000000000002",
    created_at: timestamp,
    updated_at: timestamp
  };
}

function staleTimestamp(): string {
  return new Date(Date.parse(INITIAL_TIME) - CONTROL_PLANE_UPDATE_MUTEX_STALE_AFTER_MS - 1).toISOString();
}

async function createFixture(): Promise<{ root: string }> {
  const root = await mkdtemp(join(tmpdir(), "control-plane-state-store-"));
  tempRoots.push(root);
  await mkdir(join(root, runPaths(RUN_ID).run_dir), { recursive: true });
  return { root };
}

async function readState(path: string): Promise<Record<string, unknown>> {
  return JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
}

function isSymlinkUnavailable(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOSYS");
}
