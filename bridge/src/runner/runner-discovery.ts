import { ZodError } from "zod";
import { TERMINAL_RUNNER_STATUSES, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { RunnerLockStore } from "../delegation/runner-lock-store.js";
import { clockDate } from "../delegation/clock.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import type { RootRegistry } from "../services/root-registry.js";

/** Hard per-pass bound on the runs inspected for one repository. */
const RUNNER_DISCOVERY_MAX_RUNS_PER_REPO = 50;

const MAX_REPO_WARNINGS = 20;
const WARNING_REPO_SCAN_FAILED = "RUNNER_REPO_SCAN_FAILED";
const WARNING_RUN_SCAN_FAILED = "RUNNER_RUN_SCAN_FAILED";

export type DiscoveredRunKind = "queued" | "recoverable";

export type DiscoveredRun = {
  repoId: string;
  runId: string;
  root: string;
  kind: DiscoveredRunKind;
  run: DelegationRunRecord;
  /** Present only when the run already has a runner status artifact. */
  status?: AgentRunnerStatus;
};

type DiscoverySkipReason =
  | "admitted"
  | "terminal"
  | "legacy_manifest"
  | "missing_binding"
  | "live_lease"
  | "malformed"
  | "unreadable";

type DiscoverySkip = { runId: string; reason: DiscoverySkipReason };

export type RepoDiscoveryOutcome = {
  repoId: string;
  root: string;
  candidates: DiscoveredRun[];
  skipped: DiscoverySkip[];
  /** Bounded repo-level diagnostics: codes only, never paths or artifact values. */
  warnings: string[];
};

export type DiscoveryPass = { scannedAt: string; repos: RepoDiscoveryOutcome[] };

type RunnerDiscoveryOptions = {
  registry: RootRegistry;
  repoIds: string[];
  now?: () => Date;
};

type RunClassification =
  | { kind: "queued"; status: AgentRunnerStatus | undefined }
  | { kind: "recoverable"; status: AgentRunnerStatus }
  | { kind: "skip"; reason: DiscoverySkipReason };

/**
 * Bounded, read-only discovery of eligible Delegation v3 work.
 *
 * Discovery is advisory: it selects queued work and recoverable work that still
 * has a durable binding, and never claims, submits, or mutates a run. A
 * malformed artifact degrades that run to a bounded skip, and a failing
 * repository cannot terminate the pass. Cursors are in-memory only, so a fresh
 * instance re-discovers everything from disk after a restart.
 */
export class DelegationRunDiscovery {
  private readonly registry: RootRegistry;
  private readonly repoIds: readonly string[];
  private readonly now: () => Date;
  private readonly runCursors = new Map<string, number>();
  private passIndex = 0;

  constructor(options: RunnerDiscoveryOptions) {
    this.registry = options.registry;
    this.repoIds = [...options.repoIds];
    this.now = options.now ?? (() => new Date());
  }

  async scan(admitted?: ReadonlyMap<string, { runId: string }>): Promise<DiscoveryPass> {
    const scannedAt = clockDate(this.now).toISOString();
    const repos: RepoDiscoveryOutcome[] = [];
    const count = this.repoIds.length;
    const offset = count === 0 ? 0 : this.passIndex % count;
    this.passIndex += 1;

    for (let step = 0; step < count; step += 1) {
      const repoId = this.repoIds[(offset + step) % count]!;
      repos.push(await this.scanRepo(repoId, admitted?.get(repoId)?.runId));
    }
    return { scannedAt, repos };
  }

  private async scanRepo(repoId: string, admittedRunId?: string): Promise<RepoDiscoveryOutcome> {
    const outcome: RepoDiscoveryOutcome = {
      repoId,
      root: "",
      candidates: [],
      skipped: [],
      warnings: []
    };

    let root: string;
    try {
      root = this.registry.get(repoId).root;
    } catch {
      // The repository stayed configured but unresolvable: report no root and
      // keep the remaining repositories in the pass.
      pushWarning(outcome, WARNING_REPO_SCAN_FAILED);
      return outcome;
    }
    outcome.root = root;

    try {
      const store = new DelegationRunStore(root, { now: this.now });
      const runIds = await store.discoverRunIds();
      const [start, inspected] = this.reserveWindow(repoId, runIds.length);
      for (let offset = 0; offset < inspected; offset += 1) {
        const runId = runIds[(start + offset) % runIds.length]!;
        // The slot already owns validation and lease refresh. Opening its
        // artifacts here can block an atomic replacement on Windows.
        if (runId === admittedRunId) {
          outcome.skipped.push({ runId, reason: "admitted" });
          continue;
        }
        await this.inspectRun(outcome, repoId, root, store, runId);
      }
    } catch {
      pushWarning(outcome, WARNING_REPO_SCAN_FAILED);
    }
    return outcome;
  }

  /**
   * Deterministic per-pass window over the ascending run list. The cursor
   * advances by the inspected count only, so a repository with more runs than
   * the bound still has every run inspected across a bounded number of passes.
   */
  private reserveWindow(repoId: string, total: number): [start: number, inspected: number] {
    const cursor = this.runCursors.get(repoId) ?? 0;
    if (total === 0) {
      return [0, 0];
    }
    const inspected = Math.min(RUNNER_DISCOVERY_MAX_RUNS_PER_REPO, total);
    this.runCursors.set(repoId, cursor + inspected);
    return [cursor % total, inspected];
  }

  private async inspectRun(
    outcome: RepoDiscoveryOutcome,
    repoId: string,
    root: string,
    store: DelegationRunStore,
    runId: string
  ): Promise<void> {
    try {
      await this.classifyRun(outcome, repoId, root, store, runId);
    } catch (error) {
      // One bad run must never abort the repository scan or the pass.
      if (isArtifactInvalid(error)) {
        outcome.skipped.push({ runId, reason: "malformed" });
        return;
      }
      outcome.skipped.push({ runId, reason: "unreadable" });
      if (!isNotFoundError(error)) {
        pushWarning(outcome, WARNING_RUN_SCAN_FAILED);
      }
    }
  }

  private async classifyRun(
    outcome: RepoDiscoveryOutcome,
    repoId: string,
    root: string,
    store: DelegationRunStore,
    runId: string
  ): Promise<void> {
    const run = await store.readRun(runId);
    const status = await store.readStatus(runId);
    const classification = await this.classify(repoId, root, run, status);

    if (classification.kind === "skip") {
      outcome.skipped.push({ runId, reason: classification.reason });
      return;
    }
    // An existing live lease belongs to another owner: skip without stealing,
    // without mutating, and let the owning process finish or go stale.
    if (await this.hasLiveLease(root, repoId, runId)) {
      outcome.skipped.push({ runId, reason: "live_lease" });
      return;
    }

    outcome.candidates.push(discoveredRun(repoId, runId, root, run, classification.kind, classification.status));
  }

  private async classify(
    repoId: string,
    root: string,
    run: DelegationRunRecord,
    status: AgentRunnerStatus | undefined
  ): Promise<RunClassification> {
    if (run.manifest.schema_version !== 3 || run.manifest.historical) {
      return { kind: "skip", reason: "legacy_manifest" };
    }
    if (status !== undefined && TERMINAL_RUNNER_STATUSES.has(status.status)) {
      return { kind: "skip", reason: "terminal" };
    }

    const requestedRunner = run.manifest.task.runner.requested_runner;
    if (status === undefined || status.status === "pending") return { kind: "queued", status };
    if (status.status === "claimed") {
      // A claim is pre-binding by design, so recovery needs no operation yet.
      return { kind: "recoverable", status };
    }
    // Remaining nonterminal states are running and awaiting_input, which are
    // only recoverable while a durable control-plane operation is bound.
    const state = await new ControlPlaneStateStore(root, { now: this.now }).read(repoId, run.run_id);
    if (state?.operation_id == null || state.provider !== requestedRunner) {
      return { kind: "skip", reason: "missing_binding" };
    }
    return { kind: "recoverable", status };
  }

  private async hasLiveLease(root: string, repoId: string, runId: string): Promise<boolean> {
    const store = new RunnerLockStore(root, { now: this.now });
    const lock = await store.read(repoId, runId);
    return lock !== undefined && !store.isStale(lock);
  }

}

function discoveredRun(
  repoId: string,
  runId: string,
  root: string,
  run: DelegationRunRecord,
  kind: DiscoveredRunKind,
  status: AgentRunnerStatus | undefined
): DiscoveredRun {
  return {
    repoId,
    runId,
    root,
    kind,
    run,
    ...(status === undefined ? {} : { status })
  };
}

function isArtifactInvalid(error: unknown): boolean {
  if (error instanceof RepoReaderError) {
    return error.code === "AGENT_RUN_ARTIFACT_INVALID" || error.code === "RUNNER_RUN_ID_INVALID";
  }
  return error instanceof ZodError || error instanceof SyntaxError;
}

function pushWarning(outcome: RepoDiscoveryOutcome, code: string): void {
  if (outcome.warnings.includes(code) || outcome.warnings.length >= MAX_REPO_WARNINGS) {
    return;
  }
  outcome.warnings.push(code);
}
