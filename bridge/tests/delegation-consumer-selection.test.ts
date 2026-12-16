import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import type { AgentRunnerStatus, AgentRunnerStatusInput } from "../src/delegation/artifact-contracts.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  runnerStatusBinding,
  writeManualV3Run,
  writeQueuedV3Run
} from "./fixtures/delegation-v3-run-fixture.js";

const UPDATED_AT = "2026-08-28T12:00:00.000Z";
const TERMINAL_STATUSES: AgentRunnerStatus["status"][] = [
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
];

describe("DelegationConsumer selection", () => {
  test("T1 selects one eligible queued codex_app_server v3 run", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120000Z-selection-eligible";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const before = await snapshotArtifacts(fixture.root, runId);

    const selected = await new DelegationConsumer({ registry: fixture.registry }).select({
      repoId: "fixture",
      runId
    });
    const authoritative = await new DelegationRunStore(fixture.root).readRun(runId);

    expect(selected).toMatchObject({
      repoId: "fixture",
      runId,
      root: fixture.root,
      run: {
        repo_id: "fixture",
        run_id: runId,
        manifest: { schema_version: 3 },
        runner: { mode: "queued", requested_runner: "codex_app_server" },
        prompt_path: manifest.prompt_path,
        result_json_path: manifest.result_json_path
      }
    });
    expect(selected.run).toEqual(authoritative);
    expect(selected.root).toBe(fixture.registry.get("fixture").root);
    expect(selected.existingStatus).toBeUndefined();
    await expectArtifactsUnchanged(fixture.root, runId, before);
  });

  test("T2 rejects an unknown repository before reading run artifacts", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120001Z-selection-unknown-repo";
    await writeAppServerRun(fixture.root, runId);
    const before = await snapshotArtifacts(fixture.root, runId);

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "missing", runId }),
      "UNKNOWN_REPO"
    );
    await expectArtifactsUnchanged(fixture.root, runId, before);
  });

  test("T3 rejects a run whose repository identity differs from the selected registry entry", async () => {
    const fixture = await createFixture("other");
    const runId = "2026-08-28T120002Z-selection-repo-mismatch";
    await writeAppServerRun(fixture.root, runId);
    const before = await snapshotArtifacts(fixture.root, runId);

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "other", runId }),
      "RUNNER_POLICY_BLOCKED"
    );
    await expectArtifactsUnchanged(fixture.root, runId, before);
  });

  test("T4 rejects a manifest copied into a different run directory", async () => {
    const fixture = await createFixture("fixture");
    const sourceRunId = "2026-08-28T120003Z-selection-source";
    const requestedRunId = "2026-08-28T120004Z-selection-run-mismatch";
    await writeAppServerRun(fixture.root, sourceRunId);
    await copyRunArtifacts(fixture.root, sourceRunId, requestedRunId);
    const before = await snapshotArtifacts(fixture.root, requestedRunId);

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId: requestedRunId }),
      "RUNNER_RUN_ID_INVALID"
    );
    await expectArtifactsUnchanged(fixture.root, requestedRunId, before);
  });

  test("T5 rejects a valid manual v3 run", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120005Z-selection-manual-v3";
    const manifest = await writeManualV3Run(fixture.root, runId);
    expect(manifest.task.runner).toEqual({ mode: "manual" });
    expect(manifest.task.runner).not.toHaveProperty("requested_runner");
    expect(manifest.task.runner).not.toHaveProperty("max_runtime_ms");
    const before = await snapshotArtifacts(fixture.root, runId);

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
      "RUNNER_POLICY_BLOCKED"
    );
    await expectArtifactsUnchanged(fixture.root, runId, before);
  });

  test("T6 rejects every unsupported queued runner", async () => {
    const unsupported = ["codex_sdk", "opencode_sdk", "opencode_server"] as const;
    for (const [index, runner] of unsupported.entries()) {
      const fixture = await createFixture("fixture");
      const runId = `2026-08-28T12000${6 + index}Z-selection-${runner.replaceAll("_", "-")}`;
      await writeQueuedV3Run(fixture.root, runId, { runner });
      const before = await snapshotArtifacts(fixture.root, runId);

      await expectCode(
        new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
        "RUNNER_POLICY_BLOCKED"
      );
      await expectArtifactsUnchanged(fixture.root, runId, before);
    }
  });

  test("T7 rejects valid legacy v1 and v2 runs through the same policy boundary", async () => {
    for (const [index, version] of ([1, 2] as const).entries()) {
      const fixture = await createFixture("fixture");
      const runId = `2026-08-28T120${String(9 + index).padStart(3, "0")}Z-selection-legacy-v${version}`;
      await writeLegacyRun(fixture.root, runId, version);
      const before = await snapshotArtifacts(fixture.root, runId);

      await expectCode(
        new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
        "RUNNER_POLICY_BLOCKED"
      );
      await expectArtifactsUnchanged(fixture.root, runId, before);
    }
  });

  test("T8 rejects every terminal existing runner status", async () => {
    for (const [index, status] of TERMINAL_STATUSES.entries()) {
      const fixture = await createFixture("fixture");
      const runId = `2026-08-28T1201${String(index).padStart(2, "0")}Z-selection-terminal-${status.replaceAll("_", "-")}`;
      const manifest = await writeAppServerRun(fixture.root, runId);
      const written = await writeStatus(fixture.root, runId, {
        status,
        completed_at: UPDATED_AT,
        result_found: status === "completed" || status === "committed"
      });
      const before = await snapshotArtifacts(fixture.root, runId);

      await expectCode(
        new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
        "RUNNER_POLICY_BLOCKED"
      );
      expect(written).toMatchObject({
        manifest_version: 3,
        runner: "codex_app_server",
        prompt_path: manifest.prompt_path,
        result_json_path: manifest.result_json_path,
        status
      });
      await expectArtifactsUnchanged(fixture.root, runId, before);
    }
  });

  test("T9 rejects existing status repository, run, and runner identity mismatches", async () => {
    const mismatches = [
      { field: "repo_id", value: "other-repo" },
      { field: "run_id", value: "2026-08-28T120299Z-selection-status-other-run" },
      { field: "runner", value: "codex_sdk" }
    ] as const;

    for (const [index, mismatch] of mismatches.entries()) {
      const fixture = await createFixture("fixture");
      const runId = `2026-08-28T1202${String(index).padStart(2, "0")}Z-selection-status-identity-${index}`;
      await writeAppServerRun(fixture.root, runId);
      await writeStatus(fixture.root, runId);

      const statusPath = join(fixture.root, runPaths(runId).status_path);
      const status = JSON.parse(await readFile(statusPath, "utf8")) as Record<string, unknown>;
      status[mismatch.field] = mismatch.value;
      await writeFile(statusPath, `${JSON.stringify(status, null, 2)}\n`, "utf8");

      await expect(
        new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId })
      ).rejects.toMatchObject({
        code: "RUNNER_POLICY_BLOCKED",
        diagnostics: { reason: "status_identity_mismatch" }
      });
    }
  });

  test("T10 rejects existing status contract-binding mismatches independently", async () => {
    const mismatches: Array<{ overrides: Partial<AgentRunnerStatusInput> }> = [
      {
        overrides: { prompt_path: ".chatgpt/codex-runs/other-run/PROMPT.md" }
      },
      {
        overrides: { result_json_path: ".chatgpt/codex-runs/other-run/RESULT.json" }
      },
      {
        overrides: { review_requirement: "product_required" }
      },
      {
        overrides: { manifest_version: 2, review_requirement: "legacy_unavailable" }
      }
    ];

    for (const [index, mismatch] of mismatches.entries()) {
      const fixture = await createFixture("fixture");
      const runId = `2026-08-28T1203${String(index).padStart(2, "0")}Z-selection-status-binding-${index}`;
      await writeAppServerRun(fixture.root, runId);
      await writeStatus(fixture.root, runId, mismatch.overrides);

      await expect(
        new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId })
      ).rejects.toMatchObject({
        code: "RUNNER_POLICY_BLOCKED",
        diagnostics: { reason: "status_binding_mismatch" }
      });
    }
  });

  test("T11 returns a valid pending existing status unchanged", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120202Z-selection-pending";
    const manifest = await writeAppServerRun(fixture.root, runId);
    const expected = await writeStatus(fixture.root, runId, { status: "pending" });

    const selected = await new DelegationConsumer({ registry: fixture.registry }).select({
      repoId: "fixture",
      runId
    });

    expect(selected.existingStatus).toEqual(expected);
    expect(selected.run.prompt_path).toBe(manifest.prompt_path);
  });

  test("T12 preserves AGENT_RUN_ARTIFACT_INVALID for a malformed run.json artifact", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120203Z-selection-malformed";
    await writeAppServerRun(fixture.root, runId);
    const manifestPath = join(fixture.root, codexRunPaths(runId).manifestPath);
    await writeFile(manifestPath, "{ malformed\n", "utf8");

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
      "AGENT_RUN_ARTIFACT_INVALID"
    );
  });

  test("T13 fails closed for unsafe artifact binding and creates no lifecycle or prompt side effects", async () => {
    const fixture = await createFixture("fixture");
    const runId = "2026-08-28T120204Z-selection-unsafe-binding";
    await writeAppServerRun(fixture.root, runId);
    const manifestPath = join(fixture.root, codexRunPaths(runId).manifestPath);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as Record<string, unknown>;
    await writeFile(manifestPath, `${JSON.stringify({
      ...manifest,
      prompt_path: `${runPaths(runId).run_dir}/different-prompt.md`
    }, null, 2)}\n`, "utf8");
    const before = await snapshotArtifacts(fixture.root, runId);

    await expectCode(
      new DelegationConsumer({ registry: fixture.registry }).select({ repoId: "fixture", runId }),
      "RUNNER_RUN_ID_INVALID"
    );
    await expectArtifactsUnchanged(fixture.root, runId, before);

    const eligibleFixture = await createFixture("fixture");
    const eligibleRunId = "2026-08-28T120205Z-selection-no-side-effects";
    await writeAppServerRun(eligibleFixture.root, eligibleRunId);
    const eligibleBefore = await snapshotArtifacts(eligibleFixture.root, eligibleRunId);
    await new DelegationConsumer({ registry: eligibleFixture.registry }).select({
      repoId: "fixture",
      runId: eligibleRunId
    });
    await expectArtifactsUnchanged(eligibleFixture.root, eligibleRunId, eligibleBefore);
  });
});

async function createFixture(repoId: string): Promise<{ root: string; registry: RootRegistry }> {
  const root = await mkdtemp(join(tmpdir(), "delegation-consumer-selection-"));
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: repoId, display_name: "Selection fixture", root }]
  });
  return { root, registry };
}

async function writeAppServerRun(
  root: string,
  runId: string,
): Promise<Awaited<ReturnType<typeof writeQueuedV3Run>>> {
  return writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
}

async function writeLegacyRun(
  root: string,
  runId: string,
  version: 1 | 2
): Promise<void> {
  const paths = codexRunPaths(runId);
  const prompt = "# Legacy selection fixture\n";
  await mkdir(join(root, paths.runDir), { recursive: true });
  await writeFile(join(root, paths.promptPath), prompt, "utf8");
  const manifest = version === 1
    ? {
        schema_version: 1,
        repo_id: "fixture",
        run_id: runId,
        prompt_path: paths.promptPath,
        result_path: paths.resultPath,
        allowed_paths: [],
        forbidden_paths: []
      }
    : {
        schema_version: 2,
        repo_id: "fixture",
        run_id: runId,
        title: "Legacy selection fixture",
        objective: "Exercise legacy selection rejection.",
        prompt_path: paths.promptPath,
        result_path: paths.resultPath,
        result_json_path: paths.resultJsonPath,
        manifest_path: paths.manifestPath,
        inspect_first: [],
        allowed_paths: [],
        caller_forbidden_paths: [],
        effective_forbidden_paths: [],
        acceptance_criteria: [],
        verification_commands: [],
        baseline: {
          head_sha: "a".repeat(40),
          worktree_fingerprint: "clean",
          initial_changed_paths: []
        },
        baseline_sha256: "a".repeat(64),
        prompt_sha256: "a".repeat(64),
        prompt_byte_count: Buffer.byteLength(prompt, "utf8"),
        created_at: UPDATED_AT,
        runner: { mode: "manual" }
      };
  await writeFile(join(root, paths.manifestPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function copyRunArtifacts(root: string, sourceRunId: string, targetRunId: string): Promise<void> {
  const source = codexRunPaths(sourceRunId);
  const target = codexRunPaths(targetRunId);
  await mkdir(join(root, target.runDir), { recursive: true });
  await writeFile(join(root, target.promptPath), await readFile(join(root, source.promptPath)));
  await writeFile(join(root, target.manifestPath), await readFile(join(root, source.manifestPath)));
}

async function writeStatus(
  root: string,
  runId: string,
  overrides: Partial<AgentRunnerStatusInput> = {}
): Promise<AgentRunnerStatus> {
  const run = await new DelegationRunStore(root).readRun(runId);
  if (run.manifest.schema_version !== 3) throw new Error("Expected a v3 run for runner status fixture.");
  const binding = runnerStatusBinding(runId, 3, run.manifest.review_requirement);
  return new DelegationRunStore(root).writeStatus({
    ...binding,
    repo_id: run.repo_id,
    run_id: run.run_id,
    runner: "codex_app_server",
    status: "pending",
    revision: 0,
    started_at: null,
    updated_at: UPDATED_AT,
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

async function snapshotArtifacts(root: string, runId: string): Promise<Record<string, string | undefined>> {
  const paths = codexRunPaths(runId);
  const runnerPaths = runPaths(runId);
  const relativePaths = [
    paths.promptPath,
    paths.manifestPath,
    runnerPaths.status_path,
    runnerPaths.events_path,
    runnerPaths.lock_path
  ];
  const snapshot: Record<string, string | undefined> = {};
  for (const relativePath of relativePaths) {
    try {
      snapshot[relativePath] = await readFile(join(root, relativePath), "utf8");
    } catch (error) {
      if (isNotFound(error)) {
        snapshot[relativePath] = undefined;
        continue;
      }
      throw error;
    }
  }
  return snapshot;
}

async function expectArtifactsUnchanged(
  root: string,
  runId: string,
  before: Record<string, string | undefined>
): Promise<void> {
  expect(await snapshotArtifacts(root, runId)).toEqual(before);
}

async function expectCode(
  operation: Promise<unknown>,
  code: string
): Promise<void> {
  await expect(operation).rejects.toMatchObject({ code });
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
