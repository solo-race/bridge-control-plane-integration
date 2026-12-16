import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  type AgentRunnerStatusInput
} from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import {
  inspectDelegationResult,
  ResultFinalizer,
  type ResultInspection
} from "../src/runner/result-finalizer.js";
import { mapResultInspection } from "../src/runner/status-mapper.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  runnerStatusBinding,
  writeQueuedV3Run,
  writeV3Result
} from "./fixtures/delegation-v3-run-fixture.js";

const tempRoots: string[] = [];
const SNAPSHOT_TIME = "2026-08-31T12:00:00.000Z";

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Delegation v3 result-finalizer decision", () => {
  test("maps an immediately available completed result to completion eligibility", async () => {
    const fixture = await createRun("2026-08-31T130000Z-decision-immediate");
    const result = await writeV3Result(fixture.root, fixture.runId);

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "completion_eligible",
      result,
      warnings: []
    });
  });

  test("finalizes a long Unicode summary within the RESULT.json byte limit without truncating it", async () => {
    const fixture = await createRun("2026-08-31T130012Z-decision-long-summary");
    const original = await writeV3Result(fixture.root, fixture.runId);
    const result = { ...original, summary: "已完成。\n".repeat(8_000) };
    await writeResultBytes(fixture, JSON.stringify(result));

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "completion_eligible",
      result,
      warnings: []
    });
  });

  test("rejects a RESULT.json over the UTF-8 byte limit even when its character count is below it", async () => {
    const fixture = await createRun("2026-08-31T130013Z-decision-oversized-result");
    const original = await writeV3Result(fixture.root, fixture.runId);
    await writeResultBytes(fixture, JSON.stringify({ ...original, summary: "界".repeat(45_000) }));

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "verification_blocked",
      reason: "artifact_invalid",
      warnings: []
    });
  });

  test("waits for a missing RESULT.json that appears inside the bounded window", async () => {
    const fixture = await createRun("2026-08-31T130001Z-decision-delayed");
    const resultPromise = new Promise<Awaited<ReturnType<typeof writeV3Result>>>((resolve, reject) => {
      setTimeout(() => {
        void writeV3Result(fixture.root, fixture.runId).then(resolve, reject);
      }, 150);
    });

    const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);
    const result = await resultPromise;

    expect(decision).toEqual({
      status: "completion_eligible",
      result,
      warnings: []
    });
  });

  test("bounds a missing RESULT.json decision to verification blocked", async () => {
    const fixture = await createRun("2026-08-31T130002Z-decision-missing");
    const startedAt = Date.now();

    const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);

    expect(decision).toEqual({
      status: "verification_blocked",
      reason: "missing_result",
      warnings: []
    });
    expect(Date.now() - startedAt).toBeLessThan(3_500);
  }, 5_000);

  test("does not accept RESULT.json published at the finalization deadline", async () => {
    const fixture = await createRun("2026-08-31T130011Z-decision-late-result");
    const resultPath = join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath);
    await writeV3Result(fixture.root, fixture.runId);
    const resultBytes = await readFile(resultPath);
    await unlink(resultPath);

    const finalization = new ResultFinalizer(fixture.root).finalize(fixture.run);
    const publication = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        try {
          writeFileSync(resultPath, resultBytes);
          resolve();
        } catch (error) {
          reject(error);
        }
      }, 2_000);
    });

    await expect(finalization).resolves.toEqual({
      status: "verification_blocked",
      reason: "missing_result",
      warnings: []
    });
    await publication;
    await expect(inspectDelegationResult(fixture.input())).resolves.toMatchObject({ status: "valid" });
  }, 5_000);

  test("stops immediately on malformed evidence without retrying a later repair", async () => {
    const fixture = await createRun("2026-08-31T130003Z-decision-malformed");
    await writeResultBytes(fixture, "{ malformed result\n");
    const repair = new Promise<void>((resolve, reject) => {
      setTimeout(() => {
        void writeV3Result(fixture.root, fixture.runId).then(() => resolve(), reject);
      }, 150);
    });

    const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);

    expect(decision).toEqual({
      status: "verification_blocked",
      reason: "result_invalid",
      warnings: []
    });
    await repair;
    await expect(inspectDelegationResult(fixture.input())).resolves.toMatchObject({ status: "valid" });
  });

  test("maps acceptance mismatch to immediate verification blocked", async () => {
    const fixture = await createRun("2026-08-31T130004Z-decision-acceptance-mismatch");
    await writeV3Result(fixture.root, fixture.runId, { omit_technical_ids: ["TAC-1"] });

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "verification_blocked",
      reason: "acceptance_mismatch",
      warnings: []
    });
  });

  test("maps a valid blocked result with partial known evidence to agent blocked", async () => {
    const fixture = await createRun("2026-08-31T130005Z-decision-agent-blocked", "product_slice");
    const result = await writeV3Result(fixture.root, fixture.runId, {
      status: "blocked",
      omit_product_ids: ["PAC-2"]
    });

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "agent_blocked",
      result,
      warnings: []
    });
  });

  test("preserves verified compatibility warnings through finalization", async () => {
    const fixture = await createRun("2026-08-31T130006Z-decision-verified-warning", "product_slice");
    await writeV3Result(fixture.root, fixture.runId);
    const resultPath = join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath);
    const verified = (await readFile(resultPath, "utf8"))
      .replaceAll('"status": "passed"', '"status": "verified"');
    await writeFile(resultPath, verified, "utf8");

    const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);

    expect(decision.status).toBe("completion_eligible");
    if (decision.status !== "completion_eligible") throw new Error("Expected completion eligibility.");
    expect(decision.warnings).toEqual(["DELEGATION_V3_STATUS_VERIFIED_NORMALIZED"]);
    expect(decision.result.technical_acceptance_criteria.every(({ status }) => status === "passed")).toBe(true);
    expect(decision.result.product_acceptance_criteria.every(({ status }) => status === "passed")).toBe(true);
  });

  test("maps completed, blocked, missing, and every invalid inspection reason purely", async () => {
    const completedFixture = await createRun("2026-08-31T130007Z-decision-map-completed");
    const blockedFixture = await createRun("2026-08-31T130008Z-decision-map-blocked");
    const completed = await writeV3Result(completedFixture.root, completedFixture.runId);
    const blocked = await writeV3Result(blockedFixture.root, blockedFixture.runId, { status: "blocked" });
    const cases: Array<{
      name: string;
      inspection: ResultInspection;
      expected: Record<string, unknown>;
    }> = [
      {
        name: "completed",
        inspection: { status: "valid", result: completed, warnings: ["completed-warning"] },
        expected: { status: "completion_eligible", result: completed, warnings: ["completed-warning"] }
      },
      {
        name: "blocked",
        inspection: { status: "valid", result: blocked, warnings: ["blocked-warning"] },
        expected: { status: "agent_blocked", result: blocked, warnings: ["blocked-warning"] }
      },
      {
        name: "missing",
        inspection: { status: "missing", warnings: ["missing-warning"] },
        expected: { status: "verification_blocked", reason: "missing_result", warnings: ["missing-warning"] }
      },
      ...(["artifact_invalid", "result_invalid", "acceptance_mismatch"] as const).map((reason) => ({
        name: reason,
        inspection: { status: "invalid" as const, reason, warnings: [`${reason}-warning`] },
        expected: { status: "verification_blocked", reason, warnings: [`${reason}-warning`] }
      }))
    ];

    for (const testCase of cases) {
      expect(mapResultInspection(testCase.inspection), testCase.name).toEqual(testCase.expected);
    }
  });

  test("keeps task and lifecycle artifacts byte-identical during finalization", async () => {
    const fixture = await createRun("2026-08-31T130009Z-decision-immutable", "product_slice");
    const result = await writeV3Result(fixture.root, fixture.runId);
    await writeLifecycleSnapshot(fixture, "running");
    const before = await snapshotArtifacts(fixture);

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "completion_eligible",
      result,
      warnings: []
    });

    const after = await snapshotArtifacts(fixture);
    expect(after).toHaveLength(before.length);
    for (let index = 0; index < before.length; index += 1) {
      expect(Buffer.compare(after[index]!, before[index]!)).toBe(0);
    }
  });

  test("leaves an existing failed execution status unchanged", async () => {
    const fixture = await createRun("2026-08-31T130010Z-decision-existing-failed");
    const result = await writeV3Result(fixture.root, fixture.runId);
    await writeLifecycleSnapshot(fixture, "failed");
    const before = await snapshotArtifacts(fixture);

    await expect(new ResultFinalizer(fixture.root).finalize(fixture.run)).resolves.toEqual({
      status: "completion_eligible",
      result,
      warnings: []
    });

    const after = await snapshotArtifacts(fixture);
    for (let index = 0; index < before.length; index += 1) {
      expect(Buffer.compare(after[index]!, before[index]!)).toBe(0);
    }
    const status = JSON.parse(after[3]!.toString("utf8")) as { status: string };
    expect(status.status).toBe("failed");
  });
});

type ResultFixture = {
  root: string;
  runId: string;
  run: Awaited<ReturnType<DelegationRunStore["readRun"]>>;
  input: () => { root: string; run: Awaited<ReturnType<DelegationRunStore["readRun"]>> };
};

async function createRun(
  runId: string,
  taskKind: "technical_infrastructure" | "product_slice" = "technical_infrastructure"
): Promise<ResultFixture> {
  const root = await mkdtemp(join(tmpdir(), "result-finalizer-decision-"));
  tempRoots.push(root);
  await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Result decision fixture", root }]
  });
  await writeQueuedV3Run(root, runId, {
    runner: "codex_app_server",
    task_kind: taskKind
  });
  const run = await new DelegationRunStore(root).readRun(runId);
  return { root, runId, run, input: () => ({ root, run }) };
}

async function writeResultBytes(fixture: ResultFixture, text: string): Promise<void> {
  await writeFile(join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath), text, "utf8");
}

async function writeLifecycleSnapshot(fixture: ResultFixture, status: "running" | "failed"): Promise<void> {
  const store = new DelegationRunStore(fixture.root);
  const reviewRequirement = fixture.run.manifest.schema_version === 3
    ? fixture.run.manifest.review_requirement
    : "technical_only";
  const binding = runnerStatusBinding(fixture.runId, 3, reviewRequirement);
  const input: Omit<AgentRunnerStatusInput, "schema_version" | "updated_at"> & { updated_at?: string } = {
    ...binding,
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    runner: "codex_app_server",
    status,
    revision: status === "failed" ? 3 : 2,
    started_at: SNAPSHOT_TIME,
    updated_at: SNAPSHOT_TIME,
    completed_at: status === "failed" ? SNAPSHOT_TIME : null,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing", profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
    warnings: []
  };
  await store.writeStatus(input);
  const event = await store.appendEvent({
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    event_type: status === "failed" ? "failed" : "heartbeat",
    timestamp: SNAPSHOT_TIME,
    summary: status === "failed" ? "Execution failed before finalization." : "Finalization snapshot remains unchanged."
  });
  expect(AgentRunnerEventSchema.parse(event)).toEqual(event);
  const lock = AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    owner_id: "result-finalizer-decision-test-owner",
    lease_token: "550e8400-e29b-41d4-a716-446655440000",
    pid: null,
    hostname: null,
    acquired_at: SNAPSHOT_TIME,
    updated_at: SNAPSHOT_TIME
  });
  await writeFile(
    join(fixture.root, runPaths(fixture.runId).lock_path),
    `${JSON.stringify(lock, null, 2)}\n`,
    "utf8"
  );
}

async function snapshotArtifacts(fixture: ResultFixture): Promise<Buffer[]> {
  const paths = runPaths(fixture.runId);
  return Promise.all([
    readFile(join(fixture.root, paths.prompt_path)),
    readFile(join(fixture.root, paths.manifest_path)),
    readFile(join(fixture.root, paths.result_json_path)),
    readFile(join(fixture.root, paths.status_path)),
    readFile(join(fixture.root, paths.events_path)),
    readFile(join(fixture.root, paths.lock_path))
  ]);
}
