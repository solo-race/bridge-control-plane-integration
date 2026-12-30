import { access, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test } from "vitest";
import {
  AGENT_RUNNER_RUNS_DIR,
  type AgentRunnerStatus,
  type AgentRunnerStatusInput
} from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationFailureStore } from "../src/delegation/failure-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { resolveRunnerStartup } from "../src/runner/runner-config.js";
import { ObservingDaemon } from "./fixtures/observing-daemon.js";
import { DelegationRunDiscovery } from "../src/runner/runner-discovery.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  runnerStatusBinding,
  writeManualV3Run,
  writeQueuedV3Run
} from "./fixtures/delegation-v3-run-fixture.js";

const SCAN_AT = "2026-08-28T12:00:00.000Z";
/** One minute before SCAN_AT: inside the seven-day lease staleness window. */
const LIVE_LEASE_AT = "2026-08-28T11:59:00.000Z";
/** Well outside the lease staleness window. */
const STALE_LEASE_AT = "2026-08-01T00:00:00.000Z";
const TERMINAL_STATUSES: AgentRunnerStatus["status"][] = [
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
];

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("DelegationRunDiscovery", () => {
  test("reports no work for a missing or empty runs directory without writing artifacts", async () => {
    const { registry, roots } = await createRegistry(["alpha", "beta"]);
    await mkdir(join(roots.beta, AGENT_RUNNER_RUNS_DIR), { recursive: true });

    const pass = await discover(registry, ["alpha", "beta"]).scan();

    expect(pass).toEqual({
      scannedAt: SCAN_AT,
      repos: [
        { repoId: "alpha", root: roots.alpha, candidates: [], blocked: [], skipped: [], warnings: [] },
        { repoId: "beta", root: roots.beta, candidates: [], blocked: [], skipped: [], warnings: [] }
      ]
    });
    expect(await listRunArtifacts(roots.alpha)).toEqual([]);
    expect(await listRunArtifacts(roots.beta)).toEqual([]);
  });

  test("discovers an eligible queued v3 codex_app_server run read-only", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const runId = "2026-08-28T120000Z-discovery-queued";
    await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
    const before = await snapshotArtifacts(roots.fixture, runId);

    const pass = await discover(registry, ["fixture"]).scan();
    const outcome = pass.repos[0]!;

    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({
      repoId: "fixture",
      runId,
      root: roots.fixture,
      kind: "queued"
    });
    expect(outcome.candidates[0]!.status).toBeUndefined();
    expect(outcome.candidates[0]!.run).toEqual(await new DelegationRunStore(roots.fixture).readRun(runId));
    expect(outcome).toMatchObject({ blocked: [], skipped: [], warnings: [] });
    await expectArtifactsUnchanged(roots.fixture, runId, before);
  });

  test("keeps an existing pending status on a queued candidate unchanged", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const runId = "2026-08-28T120050Z-discovery-pending";
    await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
    const pending = await writeStatus(roots.fixture, runId, { status: "pending" });
    const before = await snapshotArtifacts(roots.fixture, runId);

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome.candidates).toHaveLength(1);
    expect(outcome.candidates[0]).toMatchObject({ runId, kind: "queued", status: pending });
    expect(outcome.skipped).toEqual([]);
    await expectArtifactsUnchanged(roots.fixture, runId, before);
  });

  test("excludes every terminal runner status", async () => {
    for (const [index, status] of TERMINAL_STATUSES.entries()) {
      const { registry, roots } = await createRegistry(["fixture"]);
      const runId = `2026-08-28T1201${String(index).padStart(2, "0")}Z-discovery-terminal-${status.replaceAll("_", "-")}`;
      await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
      await writeStatus(roots.fixture, runId, { status });
      const before = await snapshotArtifacts(roots.fixture, runId);

      const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

      expect(outcome.candidates, status).toEqual([]);
      expect(outcome.blocked, status).toEqual([]);
      expect(outcome.skipped, status).toEqual([{ runId, reason: "terminal" }]);
      await expectArtifactsUnchanged(roots.fixture, runId, before);
    }
  });

  test("excludes manual v3 runs and legacy v1/v2 manifests", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const manualRunId = "2026-08-28T120200Z-discovery-manual";
    await writeManualV3Run(roots.fixture, manualRunId);
    const legacyRunIds = ["2026-08-28T120201Z-discovery-legacy-v1", "2026-08-28T120202Z-discovery-legacy-v2"];
    await writeLegacyRun(roots.fixture, legacyRunIds[0]!, 1);
    await writeLegacyRun(roots.fixture, legacyRunIds[1]!, 2);
    const snapshots = new Map<string, Record<string, string | undefined>>([
      [manualRunId, await snapshotArtifacts(roots.fixture, manualRunId)],
      ...await Promise.all(legacyRunIds.map(async (runId) =>
        [runId, await snapshotArtifacts(roots.fixture, runId)] as const))
    ]);

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome.candidates).toEqual([]);
    expect(outcome.blocked).toEqual([]);
    expect(outcome.skipped).toEqual([
      { runId: manualRunId, reason: "manual" },
      { runId: legacyRunIds[0], reason: "legacy_manifest" },
      { runId: legacyRunIds[1], reason: "legacy_manifest" }
    ]);
    for (const [runId, before] of snapshots) {
      await expectArtifactsUnchanged(roots.fixture, runId, before);
    }
  });

  test("selects recoverable claims without a binding and bound running/awaiting_input runs", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const claimedRunId = "2026-08-28T120300Z-discovery-claimed";
    const runningRunId = "2026-08-28T120301Z-discovery-running";
    const awaitingRunId = "2026-08-28T120302Z-discovery-awaiting-input";
    const unboundRunId = "2026-08-28T120303Z-discovery-unbound-running";

    for (const runId of [claimedRunId, runningRunId, awaitingRunId, unboundRunId]) {
      await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
    }
    await writeStatus(roots.fixture, claimedRunId, { status: "claimed", started_at: SCAN_AT });
    await writeStatus(roots.fixture, runningRunId, { status: "running", started_at: SCAN_AT });
    await writeStatus(roots.fixture, awaitingRunId, { status: "awaiting_input", started_at: SCAN_AT });
    await writeStatus(roots.fixture, unboundRunId, { status: "running", started_at: SCAN_AT });
    const stateStore = new ControlPlaneStateStore(roots.fixture);
    await stateStore.create({ provider: "codex_app_server", repo_id: "fixture", run_id: runningRunId, operation_id: "operation-running" });
    await stateStore.create({ provider: "codex_app_server", repo_id: "fixture", run_id: awaitingRunId, operation_id: "operation-awaiting" });

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome.candidates.map((candidate) => [candidate.runId, candidate.kind])).toEqual([
      [claimedRunId, "recoverable"],
      [runningRunId, "recoverable"],
      [awaitingRunId, "recoverable"]
    ]);
    expect(outcome.candidates[0]!.status).toMatchObject({ status: "claimed" });
    expect(outcome.candidates[1]!.status).toMatchObject({ status: "running" });
    expect(outcome.candidates[2]!.status).toMatchObject({ status: "awaiting_input" });
    expect(outcome.skipped).toEqual([{ runId: unboundRunId, reason: "missing_binding" }]);
    expect(outcome.warnings).toEqual([]);
  });

  test("records blocked_policy for an unsupported queued runner request exactly once", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const runId = "2026-08-28T120400Z-discovery-unsupported";
    const manifest = await writeQueuedV3Run(roots.fixture, runId, { runner: "opencode_sdk" });

    const pass = await discover(registry, ["fixture"]).scan();
    const outcome = pass.repos[0]!;

    expect(outcome.candidates).toEqual([]);
    expect(outcome.skipped).toEqual([]);
    expect(outcome.blocked).toEqual([{ runId, requestedRunner: "opencode_sdk" }]);
    expect(outcome.warnings).toEqual(["RUNNER_UNSUPPORTED_REQUESTED_RUNNER:opencode_sdk"]);

    const store = new DelegationRunStore(roots.fixture);
    const status = await store.readStatus(runId);
    expect(status).toMatchObject({
      schema_version: 2,
      manifest_version: 3,
      review_requirement: "technical_only",
      repo_id: "fixture",
      run_id: runId,
      runner: "opencode_sdk",
      status: "blocked_policy",
      revision: 1,
      started_at: null,
      completed_at: null,
      result_found: false,
      prompt_path: manifest.prompt_path,
      result_json_path: manifest.result_json_path,
      head_before: null,
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: ["RUNNER_UNSUPPORTED_REQUESTED_RUNNER:opencode_sdk"]
    });
    expect(status?.updated_at).toBe(SCAN_AT);
    expect((await store.readEvents(runId)).map((event) => event.event_type)).toEqual(["policy_blocked"]);
    // The lease is released, not left behind for the next scan to fight over.
    const recorded = await snapshotArtifacts(roots.fixture, runId);
    expect(recorded[runPaths(runId).lock_path]).toBeUndefined();

    const second = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(second).toMatchObject({
      candidates: [],
      blocked: [],
      skipped: [{ runId, reason: "terminal" }],
      warnings: []
    });
    await expectArtifactsUnchanged(roots.fixture, runId, recorded);
  });

  test("keeps an unsupported recovery untouched", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const runId = "2026-08-28T120500Z-discovery-unsupported-recovery";
    await writeQueuedV3Run(roots.fixture, runId, { runner: "opencode_sdk" });
    await writeStatus(roots.fixture, runId, {
      runner: "opencode_sdk",
      status: "running",
      started_at: SCAN_AT
    });
    const before = await snapshotArtifacts(roots.fixture, runId);

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome).toMatchObject({
      candidates: [],
      blocked: [],
      skipped: [{ runId, reason: "unsupported_recovery" }],
      warnings: []
    });
    await expectArtifactsUnchanged(roots.fixture, runId, before);
  });

  test("skips a fresh run lease and still discovers a stale one", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const liveRunId = "2026-08-28T120600Z-discovery-live-lease";
    const staleRunId = "2026-08-28T120601Z-discovery-stale-lease";
    await writeQueuedV3Run(roots.fixture, liveRunId, { runner: "codex_app_server" });
    await writeQueuedV3Run(roots.fixture, staleRunId, { runner: "codex_app_server" });
    await acquireLease(roots.fixture, liveRunId, LIVE_LEASE_AT);
    await acquireLease(roots.fixture, staleRunId, STALE_LEASE_AT);
    const liveBefore = await snapshotArtifacts(roots.fixture, liveRunId);
    const staleBefore = await snapshotArtifacts(roots.fixture, staleRunId);

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome.candidates.map((candidate) => candidate.runId)).toEqual([staleRunId]);
    expect(outcome.skipped).toEqual([{ runId: liveRunId, reason: "live_lease" }]);
    await expectArtifactsUnchanged(roots.fixture, liveRunId, liveBefore);
    // A stale lease never excludes the run, and discovery never replaces it:
    // stale replacement belongs to the consumer's own claim path.
    await expectArtifactsUnchanged(roots.fixture, staleRunId, staleBefore);
  });

  test("isolates a malformed run from a healthy one in the same repository", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const healthyRunId = "2026-08-28T120700Z-discovery-healthy";
    const corruptManifestRunId = "2026-08-28T120701Z-discovery-corrupt-manifest";
    const corruptStatusRunId = "2026-08-28T120702Z-discovery-corrupt-status";
    const unsafeStatusRunId = "2026-08-28T120703Z-discovery-unsafe-status";
    for (const runId of [healthyRunId, corruptManifestRunId, corruptStatusRunId, unsafeStatusRunId]) {
      await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
    }
    await writeFile(join(roots.fixture, codexRunPaths(corruptManifestRunId).manifestPath), "{ malformed\n", "utf8");
    await writeFile(join(roots.fixture, runPaths(corruptStatusRunId).status_path), "{ malformed\n", "utf8");
    // A directory where a status artifact belongs is unsafe, not just invalid.
    await mkdir(join(roots.fixture, runPaths(unsafeStatusRunId).status_path), { recursive: true });
    const snapshots = new Map<string, Record<string, string | undefined>>(
      await Promise.all([corruptManifestRunId, corruptStatusRunId].map(async (runId) =>
        [runId, await snapshotArtifacts(roots.fixture, runId)] as const))
    );

    const outcome = (await discover(registry, ["fixture"]).scan()).repos[0]!;

    expect(outcome.candidates.map((candidate) => candidate.runId)).toEqual([healthyRunId]);
    expect(outcome.blocked).toEqual([]);
    expect(outcome.warnings).toEqual([]);
    expect(outcome.skipped).toEqual([
      { runId: corruptManifestRunId, reason: "malformed" },
      { runId: corruptStatusRunId, reason: "malformed" },
      { runId: unsafeStatusRunId, reason: "malformed" }
    ]);
    for (const [runId, before] of snapshots) {
      await expectArtifactsUnchanged(roots.fixture, runId, before);
    }
  });

  test("degrades a failing repository to a bounded warning and keeps scanning", async () => {
    const { registry, roots } = await createRegistry(["alpha", "broken"]);
    const runId = "2026-08-28T120800Z-discovery-survivor";
    await writeQueuedV3Run(roots.alpha, runId, { runner: "codex_app_server" });
    // A runs path that is not a directory makes the repository unreadable.
    await mkdir(join(roots.broken, ".chatgpt"), { recursive: true });
    await writeFile(join(roots.broken, AGENT_RUNNER_RUNS_DIR), "not a directory\n", "utf8");

    const pass = await discover(registry, ["alpha", "broken", "unknown"]).scan();

    expect(pass.repos.map((repo) => repo.repoId)).toEqual(["alpha", "broken", "unknown"]);
    expect(pass.repos[0]!.candidates.map((candidate) => candidate.runId)).toEqual([runId]);
    expect(pass.repos[1]).toEqual({
      repoId: "broken",
      root: roots.broken,
      candidates: [],
      blocked: [],
      skipped: [],
      warnings: ["RUNNER_REPO_SCAN_FAILED"]
    });
    expect(pass.repos[2]).toEqual({
      repoId: "unknown",
      root: "",
      candidates: [],
      blocked: [],
      skipped: [],
      warnings: ["RUNNER_REPO_SCAN_FAILED"]
    });
  });

  test("rotates repositories across passes", async () => {
    const { registry, roots } = await createRegistry(["alpha", "beta"]);
    await writeQueuedV3Run(roots.alpha, "2026-08-28T120900Z-discovery-alpha", { runner: "codex_app_server" });
    await writeQueuedV3Run(roots.beta, "2026-08-28T120901Z-discovery-beta", { runner: "codex_app_server" });
    const discovery = discover(registry, ["alpha", "beta"]);

    const first = await discovery.scan();
    const second = await discovery.scan();

    expect(first.repos.map((repo) => repo.repoId)).toEqual(["alpha", "beta"]);
    expect(second.repos.map((repo) => repo.repoId)).toEqual(["beta", "alpha"]);
    // Rotation changes the order only: every repository is still inspected.
    for (const pass of [first, second]) {
      expect(pass.repos.map((repo) => repo.candidates.length)).toEqual([1, 1]);
    }
  });

  test("bounds per-pass work and covers every run across passes", async () => {
    const { registry, roots } = await createRegistry(["fixture"]);
    const runIds = Array.from({ length: 51 }, (_, index) => `2026-08-28T121000Z-discovery-bounded-${index}`);
    for (const runId of runIds) {
      await writeQueuedV3Run(roots.fixture, runId, { runner: "codex_app_server" });
    }
    const discovery = discover(registry, ["fixture"]);

    const inspected = [
      await discovery.scan(),
      await discovery.scan(),
      await discovery.scan()
    ].map((pass) => pass.repos[0]!.candidates.map((candidate) => candidate.runId));

    expect(inspected.map((ids) => ids.length)).toEqual([50, 50, 50]);
    for (const ids of inspected) {
      expect(new Set(ids).size).toBe(ids.length);
    }
    expect([...new Set(inspected.flat())].sort()).toEqual([...runIds].sort());
  });

  test("rediscovers the same eligible runs with a fresh instance", async () => {
    const { registry, roots } = await createRegistry(["alpha", "beta"]);
    await writeQueuedV3Run(roots.alpha, "2026-08-28T121100Z-discovery-restart-alpha", { runner: "codex_app_server" });
    await writeQueuedV3Run(roots.beta, "2026-08-28T121101Z-discovery-restart-beta", { runner: "codex_app_server" });

    const first = await discover(registry, ["alpha", "beta"]).scan();
    const restarted = await discover(registry, ["alpha", "beta"]).scan();

    expect(restarted).toEqual(first);
  });

  test("scans every daemon pass read-only and exposes the last pass", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "runner-discovery-daemon-"));
    tempRoots.push(sandbox);
    const root = join(sandbox, "approved repo");
    await mkdir(join(root, "src"), { recursive: true });
    const runId = "2026-08-28T121200Z-discovery-daemon-pass";
    await writeQueuedV3Run(root, runId, { runner: "codex_app_server" });
    const startup = await enabledStartup(sandbox, root);
    const approvedRoot = startup.registry.get("fixture").root;
    const before = await listRunArtifacts(approvedRoot);

    // A discovery pass is read-only for eligible work: no lock, status, or
    // event artifact may appear from a pass. Claiming and submission belong to
    // the consumer loop that consumes the pass (Stage 6C).
    const pass = await new DelegationRunDiscovery({ registry: startup.registry, repoIds: ["fixture"] }).scan();
    expect(pass.repos[0]).toMatchObject({
      repoId: "fixture",
      root: approvedRoot,
      candidates: [{ repoId: "fixture", runId, root: approvedRoot, kind: "queued" }],
      blocked: [],
      skipped: [],
      warnings: []
    });
    expect(await listRunArtifacts(approvedRoot)).toEqual(before);

    const daemon = new ObservingDaemon({ startup });
    const running = daemon.run();
    // Wait for an observable pass instead of a fixed window. The claim
    // checkpoint proves the in-flight phase entered the consumer's flow, and the
    // stop is then honored at the pass boundary once that phase returned.
    await waitForFirstScan(daemon);
    await waitForArtifact(join(approvedRoot, runPaths(runId).status_path));
    daemon.requestStop("requested");
    const result = await running;

    expect(result.stopReason).toBe("requested");
    expect(result.passes).toBeGreaterThanOrEqual(1);
    expect(result.lastPass).not.toBeNull();
    expect(result.lastPass!.repos).toHaveLength(1);
    expect(result.lastPass!.repos[0]).toMatchObject({
      repoId: "fixture",
      root: approvedRoot,
      candidates: [{ repoId: "fixture", runId, root: approvedRoot, kind: "queued" }],
      blocked: [],
      skipped: [],
      warnings: []
    });
    // The daemon pass adds only the claim checkpoints the consumer owns, plus
    // its own Stage 6D supervisor state, and the clean stop releases the lease,
    // so no lock artifact survives. A first-contact outage records its bounded
    // recovery episode and a separate last failure for the same claim.
    expect(await listRunArtifacts(approvedRoot)).toEqual([
      ".runner-supervisor.json",
      ...before,
      `${runId}/runner.attempt.json`,
      `${runId}/runner.control-plane.json`,
      `${runId}/runner.events.jsonl`,
      `${runId}/runner.failure.json`,
      `${runId}/runner.status.json`
    ].sort());
    const failure = await new DelegationFailureStore(approvedRoot).read("fixture", runId);
    expect(failure?.last_failure).toEqual({
      category: "spawn", tool: null, upstream_code: null, occurred_at: expect.any(String), retry_count: 0
    });
  });
});

async function createRegistry(
  repoIds: string[]
): Promise<{ registry: RootRegistry; roots: Record<string, string> }> {
  const repos = [];
  for (const repoId of repoIds) {
    const root = await mkdtemp(join(tmpdir(), `runner-discovery-${repoId}-`));
    tempRoots.push(root);
    repos.push({ repo_id: repoId, display_name: "Discovery fixture", root });
  }
  const registry = await RootRegistry.fromConfig({ repos });
  const roots: Record<string, string> = {};
  for (const repoId of repoIds) {
    roots[repoId] = registry.get(repoId).root;
  }
  return { registry, roots };
}

function discover(registry: RootRegistry, repoIds: string[]): DelegationRunDiscovery {
  return new DelegationRunDiscovery({ registry, repoIds, now: () => new Date(SCAN_AT) });
}

async function enabledStartup(sandbox: string, root: string) {
  const configPath = join(sandbox, "config.json");
  await writeFile(configPath, `${JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Discovery fixture", root }],
    delegation_runner: {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: join(sandbox, "fake-control-plane") },
      scan_interval_ms: 1_000
    }
  }, null, 2)}\n`, "utf8");
  const startup = await resolveRunnerStartup({ configPath });
  if (!startup.enabled) throw new Error("Expected an enabled runner startup fixture.");
  return startup;
}

async function acquireLease(root: string, runId: string, updatedAt: string): Promise<void> {
  await new RunnerLockStore(root, { now: () => new Date(updatedAt) }).acquire({
    repo_id: "fixture",
    run_id: runId,
    owner_id: "other-runner"
  });
}

async function writeLegacyRun(root: string, runId: string, version: 1 | 2): Promise<void> {
  const paths = codexRunPaths(runId);
  const prompt = "# Legacy discovery fixture\n";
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
        title: "Legacy discovery fixture",
        objective: "Exercise legacy manifest exclusion.",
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
        created_at: SCAN_AT,
        runner: { mode: "manual" }
      };
  await writeFile(join(root, paths.manifestPath), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
}

async function writeStatus(
  root: string,
  runId: string,
  overrides: Partial<AgentRunnerStatusInput> = {}
): Promise<AgentRunnerStatus> {
  const store = new DelegationRunStore(root, { now: () => new Date(SCAN_AT) });
  const run = await store.readRun(runId);
  if (run.manifest.schema_version !== 3) throw new Error("Expected a v3 run for runner status fixture.");
  const binding = runnerStatusBinding(runId, 3, run.manifest.review_requirement);
  return store.writeStatus({
    ...binding,
    repo_id: run.repo_id,
    run_id: run.run_id,
    runner: "codex_app_server",
    status: "pending",
    revision: 0,
    started_at: null,
    completed_at: null,
    updated_at: SCAN_AT,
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
    runnerPaths.lock_path,
    runnerPaths.control_plane_path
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

/** Wait for the first observable scan so the stop never depends on a fixed delay. */
async function waitForFirstScan(daemon: ObservingDaemon): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (daemon.snapshot().lastScanAt !== null) return;
    await sleep(10);
  }
  throw new Error("The daemon did not complete a discovery pass.");
}

/**
 * Wait for an artifact the daemon writes, so the test never depends on a fixed
 * delay. `access` only stats the path, so it cannot conflict with a concurrent
 * atomic replacement.
 */
async function waitForArtifact(path: string): Promise<void> {
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    try {
      await access(path);
      return;
    } catch (error) {
      if (!isNotFound(error)) throw error;
    }
    await sleep(10);
  }
  throw new Error(`The daemon did not write ${path}.`);
}

/** Every artifact below the runs directory, normalised to forward slashes. */
async function listRunArtifacts(root: string): Promise<string[]> {
  try {
    const entries = await readdir(join(root, AGENT_RUNNER_RUNS_DIR), { recursive: true });
    return entries.map((entry) => entry.split(/[\\/]/).join("/")).sort();
  } catch (error) {
    if (isNotFound(error)) return [];
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}
