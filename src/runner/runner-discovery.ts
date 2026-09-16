import { hostname } from "node:os";
import { ZodError } from "zod";
import type { AgentRunnerName, AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore, type DelegationRunRecord } from "../delegation/run-store.js";
import { RunnerLockStore, type RunnerLockOwnership } from "../delegation/runner-lock-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import type { RootRegistry } from "../services/root-registry.js";

/** Hard per-pass bound on the runs inspected for one repository. */
export const RUNNER_DISCOVERY_MAX_RUNS_PER_REPO = 50;

/** Only the Codex app-server control plane is supported by this runner. */
const SUPPORTED_RUNNER: AgentRunnerName = "codex_app_server";

/**
 * Terminal lifecycle states, mirroring the consumer's selection policy. The
 * consumer keeps its set private, so the vocabulary is duplicated here rather
 * than importing runner internals.
 */
const TERMINAL_STATUSES: Partial<Record<AgentRunnerStatus["status"], true>> = {
  completed: true,
  failed: true,
  blocked_policy: true,
  blocked_verification: true,
  timed_out: true,
  canceled: true,
  committed: true
};

const MAX_REPO_WARNINGS = 20;
const MAX_STATUS_WARNINGS = 20;
const WARNING_REPO_SCAN_FAILED = "RUNNER_REPO_SCAN_FAILED";
const WARNING_RUN_SCAN_FAILED = "RUNNER_RUN_SCAN_FAILED";
const WARNING_LEASE_RELEASE_FAILED = "RUNNER_LEASE_RELEASE_FAILED";
const WARNING_UNSUPPORTED_RUNNER = "RUNNER_UNSUPPORTED_REQUESTED_RUNNER";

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

export type DiscoverySkipReason =
  | "terminal"
  | "manual"
  | "legacy_manifest"
  | "unsupported_recovery"
  | "missing_binding"
  | "live_lease"
  | "malformed"
  | "unreadable";

export type DiscoveredBlock = { runId: string; requestedRunner: AgentRunnerName };

export type DiscoverySkip = { runId: string; reason: DiscoverySkipReason };

export type RepoDiscoveryOutcome = {
  repoId: string;
  root: string;
  candidates: DiscoveredRun[];
  blocked: DiscoveredBlock[];
  skipped: DiscoverySkip[];
  /** Bounded repo-level diagnostics: codes only, never paths or artifact values. */
  warnings: string[];
};

export type DiscoveryPass = { scannedAt: string; repos: RepoDiscoveryOutcome[] };

export type RunnerDiscoveryOptions = {
  registry: RootRegistry;
  repoIds: string[];
  maxRunsPerRepo?: number;
  now?: () => Date;
};

type RunClassification =
  | { kind: "queued"; status: AgentRunnerStatus | undefined }
  | { kind: "recoverable"; status: AgentRunnerStatus }
  | { kind: "unsupported_queued"; requestedRunner: AgentRunnerName }
  | { kind: "skip"; reason: DiscoverySkipReason };

/**
 * Bounded, read-only discovery of eligible Delegation v3 work.
 *
 * Discovery is advisory: it selects queued work and recoverable work that still
 * has a durable binding, records unsupported queued runner requests as
 * `blocked_policy`, and never claims, submits, or mutates an eligible run. A
 * malformed artifact degrades that run to a bounded skip, and a failing
 * repository cannot terminate the pass. Cursors are in-memory only, so a fresh
 * instance re-discovers everything from disk after a restart.
 */
export class DelegationRunDiscovery {
  private readonly registry: RootRegistry;
  private readonly repoIds: readonly string[];
  private readonly maxRunsPerRepo: number;
  private readonly now: () => Date;
  private readonly runCursors = new Map<string, number>();
  private passIndex = 0;

  constructor(options: RunnerDiscoveryOptions) {
    this.registry = options.registry;
    this.repoIds = [...options.repoIds];
    // A non-positive or fractional bound would stall rotation, so fall back to
    // the fixed per-pass bound instead of honouring it.
    const maxRuns = options.maxRunsPerRepo;
    this.maxRunsPerRepo = Number.isInteger(maxRuns) && (maxRuns as number) >= 1
      ? maxRuns as number
      : RUNNER_DISCOVERY_MAX_RUNS_PER_REPO;
    this.now = options.now ?? (() => new Date());
  }

  async scan(): Promise<DiscoveryPass> {
    const scannedAt = this.timestamp();
    const repos: RepoDiscoveryOutcome[] = [];
    const count = this.repoIds.length;
    const offset = count === 0 ? 0 : this.passIndex % count;
    this.passIndex += 1;

    for (let step = 0; step < count; step += 1) {
      repos.push(await this.scanRepo(this.repoIds[(offset + step) % count]!));
    }
    return { scannedAt, repos };
  }

  private async scanRepo(repoId: string): Promise<RepoDiscoveryOutcome> {
    const outcome: RepoDiscoveryOutcome = {
      repoId,
      root: "",
      candidates: [],
      blocked: [],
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
        await this.inspectRun(outcome, repoId, root, store, runIds[(start + offset) % runIds.length]!);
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
    const inspected = Math.min(this.maxRunsPerRepo, total);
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
    if (classification.kind === "unsupported_queued") {
      await this.recordBlockedPolicy(outcome, repoId, root, runId);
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
    if (run.manifest.schema_version !== 3) {
      return { kind: "skip", reason: "legacy_manifest" };
    }
    if (run.runner.mode !== "queued") {
      return { kind: "skip", reason: "manual" };
    }
    if (status !== undefined && TERMINAL_STATUSES[status.status] === true) {
      return { kind: "skip", reason: "terminal" };
    }

    // Delegation v3 queued manifests always carry a requested runner; a queued
    // run without one is not a request this runner may act on or record.
    const requestedRunner = run.runner.requested_runner;
    if (requestedRunner === undefined) {
      return { kind: "skip", reason: "malformed" };
    }
    const supported = requestedRunner === SUPPORTED_RUNNER;

    if (status === undefined || status.status === "pending") {
      return supported
        ? { kind: "queued", status }
        : { kind: "unsupported_queued", requestedRunner };
    }
    if (!supported) {
      // An existing operation stays bound to the runner it asked for. Never
      // reroute it or rewrite its status from a foreign runner.
      return { kind: "skip", reason: "unsupported_recovery" };
    }
    if (status.status === "claimed") {
      // A claim is pre-binding by design, so recovery needs no operation yet.
      return { kind: "recoverable", status };
    }
    // Remaining nonterminal states are running and awaiting_input, which are
    // only recoverable while a durable control-plane operation is bound.
    const state = await new ControlPlaneStateStore(root, { now: this.now }).read(repoId, run.run_id);
    if (state?.operation_id == null) {
      return { kind: "skip", reason: "missing_binding" };
    }
    return { kind: "recoverable", status };
  }

  private async hasLiveLease(root: string, repoId: string, runId: string): Promise<boolean> {
    const store = new RunnerLockStore(root, { now: this.now });
    const lock = await store.read(repoId, runId);
    return lock !== undefined && !store.isStale(lock);
  }

  /**
   * Record an unsupported queued runner request as `blocked_policy` under the
   * same lease ordering as a claim: acquire, re-derive, then mutate. The run is
   * never rerouted and never left owned by discovery.
   */
  private async recordBlockedPolicy(
    outcome: RepoDiscoveryOutcome,
    repoId: string,
    root: string,
    runId: string
  ): Promise<void> {
    const lockStore = new RunnerLockStore(root, { now: this.now });
    // Lease identity mirrors `DelegationConsumer.ensureRecoveryLease`, so
    // discovery and the consumer never fight over their own lease.
    const lockHostname = hostname();
    let lease: RunnerLockOwnership | undefined;
    try {
      lease = await lockStore.acquire({
        repo_id: repoId,
        run_id: runId,
        owner_id: `gpt-repo-runner:${process.pid}:${lockHostname}`.slice(0, 128),
        pid: process.pid,
        hostname: lockHostname
      });
    } catch (error) {
      if (isRunnerLockActive(error)) {
        outcome.skipped.push({ runId, reason: "live_lease" });
        return;
      }
      throw error;
    }

    try {
      const store = new DelegationRunStore(root, { now: this.now });
      const run = await store.readRun(runId);
      const status = await store.readStatus(runId);
      const current = await this.classify(repoId, root, run, status);

      if (current.kind === "skip") {
        outcome.skipped.push({ runId, reason: current.reason });
        return;
      }
      if (current.kind !== "unsupported_queued") {
        // The request changed while the lease was being acquired. Report the
        // run by its current classification; the consumer re-derives
        // eligibility again before it mutates anything.
        outcome.candidates.push(discoveredRun(repoId, runId, root, run, current.kind, current.status));
        return;
      }

      await store.writeStatus(buildBlockedPolicyStatus(repoId, runId, run, status, current.requestedRunner));
      await store.appendEventIfAbsent({
        repo_id: repoId,
        run_id: runId,
        event_type: "policy_blocked"
      });
      outcome.blocked.push({ runId, requestedRunner: current.requestedRunner });
      pushWarning(outcome, `${WARNING_UNSUPPORTED_RUNNER}:${current.requestedRunner}`);
    } finally {
      await this.releaseLease(lockStore, lease, outcome);
    }
  }

  private async releaseLease(
    store: RunnerLockStore,
    lease: RunnerLockOwnership | undefined,
    outcome: RepoDiscoveryOutcome
  ): Promise<void> {
    if (lease === undefined) {
      return;
    }
    try {
      await store.release(lease);
    } catch (error) {
      // Ownership already moved on, so this run is no longer discovery's to
      // unblock; anything else leaves a stale lease that expires on its own.
      if (!isRunnerLockLost(error)) {
        pushWarning(outcome, WARNING_LEASE_RELEASE_FAILED);
      }
    }
  }

  private timestamp(): string {
    const value = this.now();
    if (!(value instanceof Date) || !Number.isFinite(value.getTime())) {
      throw new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "Runner discovery clock returned an invalid timestamp.");
    }
    return value.toISOString();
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

type RunnerStatusWriteInput = Parameters<DelegationRunStore["writeStatus"]>[0];

/** Bounded `blocked_policy` status, built the way the consumer's claim status is. */
function buildBlockedPolicyStatus(
  repoId: string,
  runId: string,
  run: DelegationRunRecord,
  existingStatus: AgentRunnerStatus | undefined,
  requestedRunner: AgentRunnerName
): RunnerStatusWriteInput {
  const warning = `${WARNING_UNSUPPORTED_RUNNER}:${requestedRunner}`;
  // Bound the retained history but never drop the code this write exists for.
  const retained = [...new Set(existingStatus?.warnings ?? [])]
    .filter((candidate) => candidate !== warning)
    .slice(0, MAX_STATUS_WARNINGS - 1);

  return {
    schema_version: 2,
    manifest_version: 3,
    review_requirement: run.manifest.schema_version === 3
      ? run.manifest.review_requirement
      : "technical_only",
    repo_id: repoId,
    run_id: runId,
    runner: requestedRunner,
    status: "blocked_policy",
    revision: existingStatus === undefined ? 1 : existingStatus.revision + 1,
    started_at: null,
    completed_at: null,
    prompt_path: run.prompt_path,
    result_json_path: run.result_json_path,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing", profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
    warnings: [...retained, warning]
  };
}

function isArtifactInvalid(error: unknown): boolean {
  if (error instanceof RepoReaderError) {
    return error.code === "AGENT_RUN_ARTIFACT_INVALID" || error.code === "RUNNER_RUN_ID_INVALID";
  }
  return error instanceof ZodError || error instanceof SyntaxError;
}

function isRunnerLockActive(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_ACTIVE";
}

function isRunnerLockLost(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "RUNNER_LOCK_LOST";
}

function pushWarning(outcome: RepoDiscoveryOutcome, code: string): void {
  if (outcome.warnings.includes(code) || outcome.warnings.length >= MAX_REPO_WARNINGS) {
    return;
  }
  outcome.warnings.push(code);
}
