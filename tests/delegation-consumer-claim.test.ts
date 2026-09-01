import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  AgentRunnerStatusSchema,
  type AgentRunnerLock,
  type AgentRunnerStatus,
  type AgentRunnerStatusInput
} from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { AgentRunsResultSchema } from "../src/contracts/agent-runs.contract.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  runnerStatusBinding,
  writeQueuedV3Run
} from "./fixtures/delegation-v3-run-fixture.js";

const CLAIMED_AT = "2026-08-28T12:00:00.000Z";
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationConsumer claim", () => {
  test("B1 claims the first eligible run and returns the canonical registry root", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120000Z-claim-first";
    await writeAppServerRun(fixture.root, runId);

    const claimed = await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    expect(claimed).toMatchObject({
      repoId: "fixture",
      runId,
      root: fixture.registry.get("fixture").root
    });
  });

  test("B2 writes a schema-valid claimed status with bounded defaults", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120001Z-claim-status-defaults";
    const manifest = await writeAppServerRun(fixture.root, runId);

    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    const status = await new DelegationRunStore(fixture.root).readStatus(runId);
    expect(status).toBeDefined();
    expect(AgentRunnerStatusSchema.parse(status)).toMatchObject({
      schema_version: 2,
      manifest_version: 3,
      review_requirement: manifest.review_requirement,
      repo_id: "fixture",
      run_id: runId,
      runner: "codex_app_server",
      status: "claimed",
      revision: 1,
      prompt_path: manifest.prompt_path,
      result_json_path: manifest.result_json_path,
      completed_at: null,
      result_found: false,
      head_before: null,
      head_after: null,
      worktree_fingerprint_before: null,
      worktree_fingerprint_after: null,
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: []
    });
  });

  test("B3 parses the internal lock contract while keeping owner and token private", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120002Z-claim-lock-contract";
    await writeAppServerRun(fixture.root, runId);

    const claimed = await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });
    const lock = await readLock(fixture.root, runId);

    expect(lock).toBeDefined();
    expect(AgentRunnerLockSchema.parse(lock)).toEqual(lock);
    expect(lock).toMatchObject({
      schema_version: 1,
      repo_id: "fixture",
      run_id: runId
    });
    expect(lock!.owner_id).toEqual(expect.any(String));
    expect(lock!.owner_id.length).toBeGreaterThan(0);
    expect(lock!.lease_token).toEqual(expect.any(String));
    expect(lock!.acquired_at).toEqual(expect.any(String));
    expect(lock!.updated_at).toEqual(expect.any(String));
    expect(lock!.updated_at).toBe(lock!.acquired_at);
    expect(claimed).not.toHaveProperty("lock");
    expect(JSON.stringify(claimed)).not.toContain(lock!.owner_id);
    expect(JSON.stringify(claimed)).not.toContain(lock!.lease_token);
  });

  test("B4 appends exactly one claimed event without lock secrets", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120003Z-claim-event";
    await writeAppServerRun(fixture.root, runId);

    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    const events = await readEvents(fixture.root, runId);
    const lock = await readLock(fixture.root, runId);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      repo_id: "fixture",
      run_id: runId,
      event_type: "claimed"
    });
    expect(JSON.stringify(events)).not.toContain(lock!.owner_id);
    expect(JSON.stringify(events)).not.toContain(lock!.lease_token);
  });

  test("B5 rejects a sequential duplicate claim and preserves lifecycle artifacts", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120004Z-claim-sequential-duplicate";
    await writeAppServerRun(fixture.root, runId);
    const consumer = new DelegationConsumer({ registry: fixture.registry });

    await consumer.claim({ repoId: "fixture", runId });
    const before = await snapshotLifecycleArtifacts(fixture.root, runId);

    await expect(consumer.claim({ repoId: "fixture", runId })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: expect.any(Object)
    });

    expect(await snapshotLifecycleArtifacts(fixture.root, runId)).toEqual(before);
    expect(await readEvents(fixture.root, runId)).toHaveLength(1);
  });

  test("B6 allows exactly one winner for true concurrent claims", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120005Z-claim-concurrent";
    await writeAppServerRun(fixture.root, runId);
    const first = new DelegationConsumer({ registry: fixture.registry });
    const second = new DelegationConsumer({ registry: fixture.registry });

    const outcomes = await Promise.allSettled([
      first.claim({ repoId: "fixture", runId }),
      second.claim({ repoId: "fixture", runId })
    ]);
    const winners = outcomes.filter((outcome) => outcome.status === "fulfilled");
    const losers = outcomes.filter((outcome) => outcome.status === "rejected");

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect((losers[0] as PromiseRejectedResult).reason).toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: expect.any(Object)
    });
    expect(await readLock(fixture.root, runId)).toBeDefined();
    expect(await readEvents(fixture.root, runId)).toHaveLength(1);
    expect((await new DelegationRunStore(fixture.root).readStatus(runId))?.status).toBe("claimed");
  });

  test("B7 preserves a preexisting valid lock and creates no status or event", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120006Z-claim-existing-lock";
    await writeAppServerRun(fixture.root, runId);
    const lock = await writeValidLock(fixture.root, runId);
    const before = await readRequired(join(fixture.root, runPaths(runId).lock_path));

    await expect(new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: expect.any(Object)
    });

    expect(await readRequired(join(fixture.root, runPaths(runId).lock_path))).toBe(before);
    expect(await readLock(fixture.root, runId)).toEqual(lock);
    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
  });

  test("replaces a stale lock through the lease store before writing lifecycle artifacts", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120007Z-claim-stale-lock";
    await writeAppServerRun(fixture.root, runId);
    const stale = await writeValidLock(fixture.root, runId, "2020-01-01T00:00:00.000Z");

    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    const replacement = await readLock(fixture.root, runId);
    expect(replacement).toBeDefined();
    expect(replacement!.lease_token).not.toBe(stale.lease_token);
    expect(replacement).toMatchObject({
      repo_id: "fixture",
      run_id: runId,
      owner_id: expect.any(String)
    });
    expect(await new DelegationRunStore(fixture.root).readStatus(runId)).toMatchObject({ status: "claimed" });
    expect(await readEvents(fixture.root, runId)).toHaveLength(1);
  });

  test("B8 preserves a malformed lock and fails closed without lifecycle artifacts", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120007Z-claim-malformed-lock";
    await writeAppServerRun(fixture.root, runId);
    const lockPath = join(fixture.root, runPaths(runId).lock_path);
    const malformed = "{ malformed lock\n";
    await writeFile(lockPath, malformed, "utf8");

    await expect(new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    })).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE",
      diagnostics: expect.any(Object)
    });

    expect(await readRequired(lockPath)).toBe(malformed);
    expect(await readOptional(join(fixture.root, runPaths(runId).status_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
  });

  test("B9 transitions pending to claimed with revision plus one and preserves fields", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120008Z-claim-pending-transition";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const pending = await writeStatus(fixture.root, runId, {
      status: "pending",
      revision: 7,
      started_at: "2026-08-28T11:00:00.000Z",
      updated_at: "2026-08-28T11:30:00.000Z",
      completed_at: null,
      result_found: true,
      head_before: "head-before",
      head_after: "head-after",
      worktree_fingerprint_before: "fingerprint-before",
      worktree_fingerprint_after: "fingerprint-after",
      changed_paths: ["src/changed.ts"],
      validation: { status: "passed", profile: "all", artifact_path: "validation/report.json" },
      commit: { attempted: true, allowed: false, status: "failed", commit_sha: "deadbeef" },
      warnings: ["Existing bounded warning."]
    });

    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    const claimed = await new DelegationRunStore(fixture.root).readStatus(runId);
    expect(claimed).toBeDefined();
    expect(claimed).toEqual({
      ...pending,
      status: "claimed",
      revision: pending.revision + 1,
      updated_at: claimed!.updated_at
    });
    expect(claimed).toMatchObject({
      prompt_path: manifest.prompt_path,
      result_json_path: manifest.result_json_path,
      started_at: pending.started_at,
      completed_at: pending.completed_at,
      head_before: pending.head_before,
      head_after: pending.head_after,
      worktree_fingerprint_before: pending.worktree_fingerprint_before,
      worktree_fingerprint_after: pending.worktree_fingerprint_after,
      changed_paths: pending.changed_paths,
      validation: pending.validation,
      commit: pending.commit,
      warnings: pending.warnings
    });
  });

  test("B10 rejects existing claimed, running, and awaiting_input statuses with lock diagnostics", async () => {
    for (const [index, status] of (["claimed", "running", "awaiting_input"] as const).entries()) {
      const fixture = await createFixture();
      const runId = `2026-08-28T1200${String(9 + index).padStart(2, "0")}Z-claim-active-${status.replaceAll("_", "-")}`;
      await writeAppServerRun(fixture.root, runId);
      const before = await writeStatus(fixture.root, runId, { status, revision: 3 });

      await expect(new DelegationConsumer({ registry: fixture.registry }).claim({
        repoId: "fixture",
        runId
      })).rejects.toMatchObject({
        code: "RUNNER_LOCK_ACTIVE",
        diagnostics: { reason: "existing_active_state" }
      });

      expect(await new DelegationRunStore(fixture.root).readStatus(runId)).toEqual(before);
      expect(await readOptional(join(fixture.root, runPaths(runId).lock_path))).toBeUndefined();
      expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
    }
  });

  test("B11 rejects a representative terminal status with policy blocked and no lock", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120012Z-claim-terminal";
    await writeAppServerRun(fixture.root, runId);
    const completed = await writeStatus(fixture.root, runId, {
      status: "completed",
      completed_at: CLAIMED_AT,
      result_found: true
    });

    await expect(new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    })).rejects.toMatchObject({
      code: "RUNNER_POLICY_BLOCKED",
      diagnostics: { reason: "terminal_status" }
    });

    expect(await new DelegationRunStore(fixture.root).readStatus(runId)).toEqual(completed);
    expect(await readOptional(join(fixture.root, runPaths(runId).lock_path))).toBeUndefined();
    expect(await readOptional(join(fixture.root, runPaths(runId).events_path))).toBeUndefined();
  });

  test("B12 exposes claimed as the effective public status without lock secrets", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120013Z-claim-public-status";
    await writeAppServerRun(fixture.root, runId);
    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });
    const lock = await readLock(fixture.root, runId);

    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root)).read({
      repo_id: "fixture",
      run_id: runId
    });

    expect(AgentRunsResultSchema.parse(result)).toMatchObject({
      ok: true,
      repo_id: "fixture",
      mode: "detail",
      run: {
        run_id: runId,
        effective_status: "claimed",
        status: { status: "claimed" }
      }
    });
    expect(result.run).not.toHaveProperty("lock");
    expect(JSON.stringify(result)).not.toContain(lock!.owner_id);
    expect(JSON.stringify(result)).not.toContain(lock!.lease_token);
  });

  test("B13 leaves PROMPT.md, run.json, and RESULT.json byte-identical", async () => {
    const fixture = await createFixture();
    const runId = "2026-08-28T120014Z-claim-artifact-integrity";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const resultBytes = Buffer.from("result fixture bytes\n", "utf8");
    await writeFile(join(fixture.root, manifest.result_json_path), resultBytes);
    const before = await snapshotTaskArtifacts(fixture.root, runId);

    await new DelegationConsumer({ registry: fixture.registry }).claim({
      repoId: "fixture",
      runId
    });

    const after = await snapshotTaskArtifacts(fixture.root, runId);
    expect(Buffer.compare(after.prompt, before.prompt)).toBe(0);
    expect(Buffer.compare(after.manifest, before.manifest)).toBe(0);
    expect(Buffer.compare(after.resultJson, before.resultJson)).toBe(0);
  });
});

async function createFixture(): Promise<{ root: string; registry: RootRegistry }> {
  const root = await mkdtemp(join(tmpdir(), "delegation-consumer-claim-"));
  tempRoots.push(root);
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Claim fixture", root }]
  });
  return { root, registry };
}

async function writeAppServerRun(
  root: string,
  runId: string
): Promise<Awaited<ReturnType<typeof writeQueuedV3Run>>> {
  return writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
}

async function writeStatus(
  root: string,
  runId: string,
  overrides: Partial<AgentRunnerStatusInput> = {}
): Promise<AgentRunnerStatus> {
  const run = await new DelegationRunStore(root).readRun(runId);
  if (run.manifest.schema_version !== 3) throw new Error("Expected a v3 run for claim status fixture.");
  const binding = runnerStatusBinding(runId, 3, run.manifest.review_requirement);
  return new DelegationRunStore(root).writeStatus({
    ...binding,
    repo_id: run.repo_id,
    run_id: run.run_id,
    runner: "codex_app_server",
    status: "pending",
    revision: 0,
    started_at: null,
    updated_at: CLAIMED_AT,
    completed_at: null,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing", profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
    warnings: [],
    ...overrides
  });
}

async function writeValidLock(root: string, runId: string, timestamp = new Date().toISOString()): Promise<AgentRunnerLock> {
  const lock = AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: "fixture",
    run_id: runId,
    owner_id: "claim-test-owner",
    lease_token: "550e8400-e29b-41d4-a716-446655440000",
    pid: null,
    hostname: null,
    acquired_at: timestamp,
    updated_at: timestamp
  });
  await writeFile(
    join(root, runPaths(runId).lock_path),
    `${JSON.stringify(lock, null, 2)}\n`,
    "utf8"
  );
  return lock;
}

async function readLock(root: string, runId: string): Promise<AgentRunnerLock | undefined> {
  const raw = await readOptional(join(root, runPaths(runId).lock_path));
  return raw === undefined ? undefined : AgentRunnerLockSchema.parse(JSON.parse(raw));
}

async function readEvents(root: string, runId: string) {
  const raw = await readOptional(join(root, runPaths(runId).events_path));
  if (raw === undefined) return [];
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function snapshotLifecycleArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = runPaths(runId);
  return {
    lock: await readOptional(join(root, paths.lock_path)),
    status: await readOptional(join(root, paths.status_path)),
    events: await readOptional(join(root, paths.events_path))
  };
}

async function snapshotTaskArtifacts(root: string, runId: string): Promise<{
  prompt: Buffer;
  manifest: Buffer;
  resultJson: Buffer;
}> {
  const paths = codexRunPaths(runId);
  return {
    prompt: await readFile(join(root, paths.promptPath)),
    manifest: await readFile(join(root, paths.manifestPath)),
    resultJson: await readFile(join(root, paths.resultJsonPath))
  };
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

async function readRequired(path: string): Promise<string> {
  return readFile(path, "utf8");
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
