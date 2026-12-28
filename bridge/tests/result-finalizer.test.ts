import { readFile, writeFile, mkdtemp, rm } from "node:fs/promises";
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
  finalizeDelegationResult,
  inspectDelegationResult
} from "../src/runner/result-finalizer.js";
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

describe("Delegation v3 result finalizer", () => {
  test("inspects a valid completed technical result", async () => {
    const fixture = await createRun("2026-08-31T120000Z-valid-technical");
    const result = await writeV3Result(fixture.root, fixture.runId);

    await expect(inspectDelegationResult(fixture.input())).resolves.toEqual({
      status: "valid",
      result,
      warnings: []
    });
  });

  test("inspects a valid completed product result with exact PAC and TAC evidence", async () => {
    const fixture = await createRun("2026-08-31T120001Z-valid-product", "product_slice");
    const result = await writeV3Result(fixture.root, fixture.runId);

    const inspection = await inspectDelegationResult(fixture.input());
    expect(inspection).toEqual({ status: "valid", result, warnings: [] });
    if (inspection.status !== "valid") throw new Error("Expected a valid product result.");
    expect(inspection.result.product_acceptance_criteria.map(({ id }) => id)).toEqual(["PAC-1", "PAC-2"]);
    expect(inspection.result.technical_acceptance_criteria.map(({ id }) => id)).toEqual(["TAC-1"]);
  });

  test("reports a missing RESULT.json without mutating the run", async () => {
    const fixture = await createRun("2026-08-31T120002Z-result-missing");

    await expect(inspectDelegationResult(fixture.input())).resolves.toEqual({
      status: "missing",
      warnings: []
    });
  });

  test("classifies malformed RESULT.json as result-invalid", async () => {
    const fixture = await createRun("2026-08-31T120003Z-result-malformed");
    await writeResultBytes(fixture, "{ malformed result\n");

    await expectInvalid(fixture, "result_invalid");
  });

  test("rejects a RESULT.json with the wrong repository identity", async () => {
    const fixture = await createRun("2026-08-31T120004Z-result-wrong-repo");
    await writeV3Result(fixture.root, fixture.runId);
    await rewriteResult(fixture, (value) => ({ ...value, repo_id: "other-repository" }));

    await expectInvalid(fixture, "result_invalid");
  });

  test("rejects a RESULT.json with the wrong run identity", async () => {
    const fixture = await createRun("2026-08-31T120005Z-result-wrong-run");
    await writeV3Result(fixture.root, fixture.runId);
    await rewriteResult(fixture, (value) => ({
      ...value,
      run_id: "2026-08-31T120099Z-result-other-run"
    }));

    await expectInvalid(fixture, "result_invalid");
  });

  test("rejects completed evidence missing a technical acceptance criterion", async () => {
    const fixture = await createRun("2026-08-31T120006Z-completed-missing-tac");
    await writeV3Result(fixture.root, fixture.runId, { omit_technical_ids: ["TAC-1"] });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects completed evidence with an extra technical acceptance criterion", async () => {
    const fixture = await createRun("2026-08-31T120007Z-completed-extra-tac");
    await writeV3Result(fixture.root, fixture.runId, { extra_technical_id: "TAC-99" });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects completed evidence with a failed technical criterion", async () => {
    const fixture = await createRun("2026-08-31T120008Z-completed-failed-tac");
    await writeV3Result(fixture.root, fixture.runId, { technical_status: "failed" });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects completed evidence with an unverified technical criterion", async () => {
    const fixture = await createRun("2026-08-31T120009Z-completed-unverified-tac");
    await writeV3Result(fixture.root, fixture.runId, { technical_status: "unverified" });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects product completion missing a product acceptance criterion", async () => {
    const fixture = await createRun("2026-08-31T120010Z-product-missing-pac", "product_slice");
    await writeV3Result(fixture.root, fixture.runId, { omit_product_ids: ["PAC-1"] });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects product completion with an extra product acceptance criterion", async () => {
    const fixture = await createRun("2026-08-31T120011Z-product-extra-pac", "product_slice");
    await writeV3Result(fixture.root, fixture.runId, { extra_product_id: "PAC-99" });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects product acceptance evidence injected into a technical-only task", async () => {
    const fixture = await createRun("2026-08-31T120012Z-technical-pac-injection");
    await writeV3Result(fixture.root, fixture.runId, { extra_product_id: "PAC-1" });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("accepts blocked results containing partial known acceptance evidence", async () => {
    const fixture = await createRun("2026-08-31T120013Z-blocked-partial-known", "product_slice");
    const result = await writeV3Result(fixture.root, fixture.runId, {
      status: "blocked",
      omit_product_ids: ["PAC-2"]
    });

    await expect(inspectDelegationResult(fixture.input())).resolves.toEqual({
      status: "valid",
      result,
      warnings: []
    });
  });

  test("rejects blocked evidence with an unknown technical criterion", async () => {
    const fixture = await createRun("2026-08-31T120014Z-blocked-unknown-tac");
    await writeV3Result(fixture.root, fixture.runId, {
      status: "blocked",
      extra_technical_id: "TAC-99"
    });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("rejects blocked technical work containing product acceptance evidence", async () => {
    const fixture = await createRun("2026-08-31T120015Z-blocked-technical-pac");
    await writeV3Result(fixture.root, fixture.runId, {
      status: "blocked",
      extra_product_id: "PAC-1"
    });

    await expectInvalid(fixture, "acceptance_mismatch");
  });

  test("normalizes verified compatibility statuses and reports the warning", async () => {
    const fixture = await createRun("2026-08-31T120016Z-verified-warning", "product_slice");
    await writeV3Result(fixture.root, fixture.runId);
    const resultPath = join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath);
    const verified = (await readFile(resultPath, "utf8")).replaceAll('"status": "passed"', '"status": "verified"');
    await writeFile(resultPath, verified, "utf8");

    const inspection = await inspectDelegationResult(fixture.input());
    expect(inspection.status).toBe("valid");
    if (inspection.status !== "valid") throw new Error("Expected verified compatibility to be valid.");
    expect(inspection.result.product_acceptance_criteria.every(({ status }) => status === "passed")).toBe(true);
    expect(inspection.result.technical_acceptance_criteria.every(({ status }) => status === "passed")).toBe(true);
    expect(inspection.warnings).toEqual(["DELEGATION_V3_STATUS_VERIFIED_NORMALIZED"]);
  });

  test("is a read-only single snapshot over result and lifecycle/task artifacts", async () => {
    const fixture = await createRun("2026-08-31T120017Z-read-only-snapshot", "product_slice");
    const result = await writeV3Result(fixture.root, fixture.runId);
    await writeSnapshotStatus(fixture);
    await writeSnapshotEvent(fixture);
    await writeSnapshotLock(fixture);
    const before = await snapshotArtifacts(fixture);

    const direct = await inspectDelegationResult(fixture.input());
    const decision = await finalizeDelegationResult(fixture.input());
    const after = await snapshotArtifacts(fixture);

    expect(direct).toEqual({ status: "valid", result, warnings: [] });
    expect(decision).toEqual({ status: "completion_eligible", result, warnings: [] });
    expect(after).toHaveLength(before.length);
    for (let index = 0; index < before.length; index += 1) {
      expect(Buffer.compare(after[index]!, before[index]!)).toBe(0);
    }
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
  const root = await mkdtemp(join(tmpdir(), "result-finalizer-"));
  tempRoots.push(root);
  await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Result fixture", root }]
  });
  await writeQueuedV3Run(root, runId, {
    runner: "codex_app_server",
    task_kind: taskKind
  });
  const run = await new DelegationRunStore(root).readRun(runId);
  return { root, runId, run, input: () => ({ root, run }) };
}

async function expectInvalid(fixture: ResultFixture, reason: "artifact_invalid" | "result_invalid" | "acceptance_mismatch"): Promise<void> {
  await expect(inspectDelegationResult(fixture.input())).resolves.toEqual({
    status: "invalid",
    reason,
    warnings: []
  });
}

async function writeResultBytes(fixture: ResultFixture, text: string): Promise<void> {
  await writeFile(join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath), text, "utf8");
}

async function rewriteResult(
  fixture: ResultFixture,
  transform: (value: Record<string, unknown>) => Record<string, unknown>
): Promise<void> {
  const path = join(fixture.root, codexRunPaths(fixture.runId).resultJsonPath);
  const value = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
  await writeFile(path, `${JSON.stringify(transform(value), null, 2)}\n`, "utf8");
}

async function writeSnapshotStatus(fixture: ResultFixture): Promise<void> {
  const store = new DelegationRunStore(fixture.root);
  if (fixture.run.manifest.schema_version !== 3) throw new Error("Expected a v3 run for snapshot status fixture.");
  const binding = runnerStatusBinding(fixture.runId, 3, fixture.run.manifest.review_requirement);
  const input: Omit<AgentRunnerStatusInput, "schema_version" | "updated_at"> & { updated_at?: string } = {
    ...binding,
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    runner: "codex_app_server",
    status: "running",
    revision: 2,
    started_at: SNAPSHOT_TIME,
    updated_at: SNAPSHOT_TIME,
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
  };
  await store.writeStatus(input);
}

async function writeSnapshotEvent(fixture: ResultFixture): Promise<void> {
  const event = await new DelegationRunStore(fixture.root).appendEvent({
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    event_type: "heartbeat",
    timestamp: SNAPSHOT_TIME,
    summary: "Snapshot remains unchanged."
  });
  expect(AgentRunnerEventSchema.parse(event)).toEqual(event);
}

async function writeSnapshotLock(fixture: ResultFixture): Promise<void> {
  const lock = AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: fixture.run.repo_id,
    run_id: fixture.run.run_id,
    owner_id: "result-finalizer-test-owner",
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
