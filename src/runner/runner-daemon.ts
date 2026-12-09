import { hostname } from "node:os";
import type { RunnerStartupEnabled } from "./runner-config.js";
import { DelegationConsumer } from "./delegation-consumer.js";
import {
  DelegationSupervisorStore,
  isForeignPublisherRefusal,
  type SupervisorPublishInput
} from "../delegation/supervisor-store.js";
import { RepoReaderError, type RepoReaderErrorCode } from "../runtime/errors.js";
import { DelegationAttemptStore } from "../delegation/attempt-store.js";
import type { AgentRunnerAttempt, AgentRunnerSupervisorState } from "../delegation/artifact-contracts.js";
import {
  isRecoveryDeferred,
  isRecoveryExpired,
  RUNNER_RECOVERY_EXHAUSTED
} from "../delegation/recovery-policy.js";
import {
  DelegationRunDiscovery,
  type DiscoveredRun,
  type DiscoveryPass
} from "./runner-discovery.js";
import { progressAdmittedRun, type AdmittedRun, type RunProgressOutcome } from "./runner-progress.js";
import { sleepUntil } from "./runner-sleep.js";

export { sleepUntil } from "./runner-sleep.js";

export type RunnerDaemonStopReason = "signal" | "requested";

export type RunnerDaemonIo = {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

export type RunnerDaemonOptions = {
  startup: RunnerStartupEnabled;
  io?: RunnerDaemonIo;
  /**
   * Publisher identity for this daemon instance. It defaults to the process
   * identity, which is what distinguishes two daemons on one machine; a caller
   * that hosts more than one instance in a single process supplies its own.
   */
  publisherId?: string;
};

export type RunnerDaemonResult = {
  stopReason: RunnerDaemonStopReason;
  passes: number;
  /** Discovery outcome of the most recent pass; null until the first pass runs. */
  lastPass: DiscoveryPass | null;
};

/**
 * Bounded lifecycle evidence for one daemon instance. Stage 6C only records it;
 * Stage 6D publishes it from the heartbeat point.
 */
export type RunnerDaemonSnapshot = {
  status: "starting" | "ready" | "running" | "degraded" | "stopping" | "stopped";
  admission: "idle" | "active" | "parked";
  activeRunId: string | null;
  lastClaimedRunId: string | null;
  lastScanAt: string | null;
  lastHeartbeatAt: string | null;
  upstreamStatus: "unknown" | "healthy" | "degraded";
  warnings: string[];
};

/** Bounded diagnostic for a failure without an owning error code. */
const WARNING_PASS_FAILED = "RUNNER_DAEMON_PASS_FAILED";
/** A publication refused because another live publisher owns the repository. */
const PUBLISHER_CONFLICT_CODE = "RUNNER_DAEMON_ACTIVE";
/** A configured repository whose root no longer resolves publishes nothing. */
const WARNING_SUPERVISOR_REPO_UNRESOLVED = "RUNNER_SUPERVISOR_REPO_UNRESOLVED";
/** A supervisor publication that failed without an owning error code. */
const WARNING_SUPERVISOR_PUBLISH_FAILED = "RUNNER_SUPERVISOR_PUBLISH_FAILED";
/**
 * A lease refresh that failed without an owning error code. The lease replace
 * protocol can lose a rename race with a concurrent reader, so this stays
 * distinct from a genuinely unexpected pass failure.
 */
const WARNING_LEASE_REFRESH_FAILED = "RUNNER_LEASE_REFRESH_FAILED";
/** Maximum distinct warning codes one daemon instance retains. */
const MAX_WARNINGS = 20;
const CONTROL_PLANE_CODE_PREFIX = "RUNNER_CONTROL_PLANE_";

/**
 * An admission that can no longer make progress: the lease was lost or taken
 * over, or the run left the eligible lifecycle. Everything else keeps its slot
 * so a transient failure cannot demote a run to a second logical operation.
 */
const LOST_ADMISSION_CODES: Partial<Record<RepoReaderErrorCode, true>> = {
  RUNNER_LOCK_LOST: true,
  RUNNER_LOCK_ACTIVE: true,
  RUNNER_POLICY_BLOCKED: true,
  UNKNOWN_REPO: true,
  AGENT_RUN_ARTIFACT_INVALID: true,
  RUNNER_RUN_ID_INVALID: true
};

/**
 * Process-lifetime seam for the multi-repository Delegation runner.
 *
 * Stage 6A owns the start, idle cadence, and clean stop of the process. Stage 6B
 * adds bounded discovery and recovery selection per pass. Stage 6C claims,
 * submits, polls, and finalizes at most one admitted run per pass by reusing the
 * accepted consumer flow, keeps lease liveness on a heartbeat, and converges
 * restart cycles on the existing binding. Stage 6D publishes one bounded
 * supervisor state per configured repository - at start, after every pass, and
 * on exit - so liveness, readiness, and run waiting are observable without
 * touching a run artifact, a lease, or the pass cadence. Stage 7D bounds the
 * recovery of a run whose control plane keeps failing: its durable episode is
 * read before anything can be launched, its backoff holds every launch, and an
 * expired window ends the run as `failed` instead of retrying it forever. That
 * same window expires into a durable, repository-wide admission block: the
 * ended run's upstream operation may still be live, so no automatic pass may
 * admit replacement work against its repository until an operator clears the
 * block, which the daemon reads from the supervisor record and honors before
 * any admission. Daemon stop is never task cancellation: no run is
 * interrupted, and no binding, pending interaction, or status artifact is
 * rewritten or deleted.
 */
export class DelegationRunnerDaemon {
  private readonly controller = new AbortController();
  private readonly discovery: DelegationRunDiscovery;
  private readonly consumer: DelegationConsumer;
  /** One supervisor writer per configured repository root, built once. */
  private readonly supervisors: Map<string, DelegationSupervisorStore>;
  /** Same shape as the consumer lease owner, so one process has one identity. */
  private readonly publisherId: string;
  /**
   * Supervisor ownership per repository, refreshed before every admission.
   * `owned` may admit and progress work; `foreign` must not touch the
   * repository at all; `uncertain` may not admit new work and keeps an existing
   * admission, because an unreadable record is not proof that ownership moved.
   */
  private readonly ownership = new Map<string, "owned" | "foreign" | "uncertain">();
  private readonly heartbeatIntervalMs: number;
  private stopReason: RunnerDaemonStopReason | null = null;
  private passes = 0;
  private lastPass: DiscoveryPass | null = null;
  private admitted: AdmittedRun | null = null;
  private lastClaimedRunId: string | null = null;
  /** Last claim per repository, so one repository never reports another's work. */
  private readonly lastClaimedByRepo = new Map<string, string>();
  private lastScanAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private upstreamStatus: RunnerDaemonSnapshot["upstreamStatus"] = "unknown";
  /**
   * Publication codes per repository. A conflict is published only while it is
   * still true for that repository: each attempt clears it and only a refusal
   * re-establishes it, so a repository never keeps claiming a foreign owner that
   * has already been replaced. Other publication failures stay as retained
   * history for the repository that hit them.
   */
  private readonly publishWarnings = new Map<string, string[]>();
  /**
   * Repository-wide admission block, keyed by repository: exactly the runs
   * whose expired recovery window this daemon ended with
   * `RUNNER_RECOVERY_EXHAUSTED`. Their upstream operation may still be live, so
   * no automatic pass may admit replacement work against their repository. The
   * durable supervisor record is the source of truth: the set is seeded from it
   * at startup and re-read on every pass, so a restart cannot forget a block and
   * an operator clear takes effect. This daemon only ever adds, and only for the
   * runs its own single terminal write ended.
   */
  private readonly blockedRunIds = new Map<string, Set<string>>();
  /**
   * Ids this daemon blocked but has not made durable in the record yet. They
   * stay part of the block until the store's atomic add succeeds, so a lost or
   * refused write can never turn into admitted replacement work.
   */
  private readonly pendingBlockedRunIds = new Map<string, Set<string>>();
  private readonly warnings: string[] = [];
  private exited = false;

  constructor(private readonly options: RunnerDaemonOptions) {
    this.discovery = new DelegationRunDiscovery({
      registry: options.startup.registry,
      repoIds: options.startup.settings.repoIds
    });
    this.supervisors = this.openSupervisors(options.startup);
    this.publisherId = options.publisherId ?? `gpt-repo-runner:${process.pid}:${hostname()}`.slice(0, 128);
    this.heartbeatIntervalMs = options.startup.settings.heartbeatIntervalMs;
    // One long-lived consumer pays startup once and holds the admitted run's
    // lease across passes. `run()` closes it exactly once.
    this.consumer = new DelegationConsumer({
      registry: options.startup.registry,
      controlPlane: options.startup.settings.controlPlane
    });
  }

  requestStop(reason: RunnerDaemonStopReason): void {
    this.stopReason ??= reason;
    this.controller.abort();
  }

  snapshot(): RunnerDaemonSnapshot {
    return {
      status: this.snapshotStatus(),
      admission: this.admitted === null ? "idle" : this.admitted.parked ? "parked" : "active",
      activeRunId: this.admitted?.runId ?? null,
      lastClaimedRunId: this.lastClaimedRunId,
      lastScanAt: this.lastScanAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      upstreamStatus: this.upstreamStatus,
      warnings: this.boundedWarnings()
    };
  }

  /** Daemon codes plus every repository's outstanding publication codes. */
  private boundedWarnings(): string[] {
    const published = [...this.publishWarnings.values()].flat();
    return [...new Set([...this.warnings, ...published])].slice(0, MAX_WARNINGS);
  }

  async run(): Promise<RunnerDaemonResult> {
    const { scanIntervalMs, pollIntervalMs } = this.options.startup.settings;
    try {
      // The durable admission block is read before the first publication: the
      // record is its only home, and the startup write would otherwise replace
      // it with this process's empty view.
      await this.seedAdmissionBlocks();
      // The startup publication makes a fresh process visible as `starting`
      // before its first pass, exactly like the snapshot it publishes.
      await this.publishSupervisor();
      while (!this.controller.signal.aborted) {
        this.passes += 1;
        let progressed = false;
        try {
          const pass = await this.discovery.scan();
          this.lastPass = pass;
          this.lastScanAt = pass.scannedAt;
          // A stop request never admits new work; the in-flight phase is the
          // bounded persistence point.
          if (this.controller.signal.aborted) break;
          // Supervisor ownership is this repository's execution fence. It is
          // refreshed before anything can be admitted, so a daemon that does not
          // own a repository never claims, submits, resumes, or progresses work
          // in it, while the repositories it does own keep running.
          await this.refreshOwnership();
          await this.enforceOwnershipFence();
          await this.heartbeat();
          // A heartbeat may observe a live foreign supervisor takeover between
          // the pre-admission fence and this pass's progression. Honor that
          // execution fence before selecting, reconciling, or submitting again.
          await this.enforceOwnershipFence();
          progressed = await this.progress();
          // A takeover that happened while this pass was in flight is honored
          // at the first safe point, before the next admission can be made.
          await this.enforceOwnershipFence();
        } catch (error) {
          // `progress()` bounds its own failures; this is the last resort so a
          // single bad pass can never end the daemon.
          this.recordWarning(this.boundedCode(error) ?? WARNING_PASS_FAILED);
        }
        // Publish the pass outcome before the cadence wait, so a stopping
        // daemon reports `stopping` while it still owns the repository.
        await this.publishSupervisor();
        if (this.controller.signal.aborted) break;
        await sleepUntil(progressed ? pollIntervalMs : scanIntervalMs, this.controller.signal);
      }
      return {
        stopReason: this.stopReason ?? "requested",
        passes: this.passes,
        lastPass: this.lastPass
      };
    } finally {
      try {
        // Release only the leases this daemon owns. A lease another owner took
        // over is already benign and ignored by the consumer.
        await this.consumer.close();
      } catch (error) {
        this.recordWarning(this.boundedCode(error) ?? WARNING_PASS_FAILED);
      }
      this.exited = true;
      // The exit publication is the daemon's last write: a stopped process is
      // distinguishable from a crashed one without probing a lease.
      await this.publishSupervisor();
    }
  }

  /**
   * Admit and progress at most one run per pass. A parked run keeps its slot
   * until it is reconciled, and an unfinished run keeps its slot across passes,
   * so a daemon never runs two logical operations at once.
   */
  private async progress(): Promise<boolean> {
    if (this.admitted === null && !this.admitCandidate()) {
      return false;
    }
    const admitted = this.admitted;
    if (admitted === null) {
      return false;
    }

    // The bounded recovery gate runs before anything can be launched for the
    // run. A deferred recovery attempt ends the pass without progress - the
    // admission keeps its slot and the loop keeps its cadence - and an expired
    // window ends the episode instead of retrying it forever.
    const recovery = await this.applyRecoveryGate(admitted);
    if (recovery === "deferred") return false;
    if (recovery === "exhausted") return true;

    const progressController = new AbortController();
    const stopProgress = (): void => progressController.abort();
    if (this.controller.signal.aborted) {
      progressController.abort();
    } else {
      this.controller.signal.addEventListener("abort", stopProgress, { once: true });
    }

    try {
      const outcome = await progressAdmittedRun(this.consumer, admitted, {
        signal: progressController.signal,
        onIdle: async () => {
          await this.heartbeat();
          // `heartbeat()` publishes the supervisor record. If that publication
          // was refused by a live foreign owner, stop only this run's poll at
          // the existing signal safe point; do not interrupt the upstream turn.
          if (this.ownership.get(admitted.repoId) === "foreign") {
            progressController.abort();
          }
        }
      });
      if (outcome.kind === "stopped" && this.ownership.get(admitted.repoId) === "foreign") {
        await this.releaseAdmission();
      }
      this.applyOutcome(outcome);
    } catch (error) {
      await this.applyFailure(admitted.runId, error);
    } finally {
      this.controller.signal.removeEventListener("abort", stopProgress);
    }
    return true;
  }

  /**
   * The bounded recovery gate (Stage 7D). It reads the run's durable recovery
   * episode - the one artifact a restart cannot reset - and answers one of
   * three things: `progress` when there is no episode or its backoff has
   * elapsed, `deferred` while the next attempt is still in the future, and
   * `exhausted` once the window expired without terminal evidence.
   *
   * Deferral launches nothing at all, so the upstream sees no retry inside the
   * backoff no matter how often the pass cadence comes around, and exhaustion
   * goes through the single bounded terminal write for a run whose evidence is
   * missing. An attempt record the gate cannot read is not its decision: the
   * normal progression path keeps every failure it already classifies.
   */
  private async applyRecoveryGate(admitted: AdmittedRun): Promise<"progress" | "deferred" | "exhausted"> {
    let attempt: AgentRunnerAttempt | undefined;
    try {
      attempt = await new DelegationAttemptStore(admitted.root).read(admitted.repoId, admitted.runId);
    } catch {
      return "progress";
    }
    // Only a recorded episode - a positive attempt count and the deadlines that
    // come with it - may hold a launch or end a run. Anything else, including an
    // artifact this runner did not write, is left to the progression path.
    if (attempt === undefined || attempt.recovery_attempts === 0) return "progress";
    if (isRecoveryExpired(attempt, Date.now())) {
      return await this.finalizeExhaustedRecovery(admitted) ? "exhausted" : "progress";
    }
    return isRecoveryDeferred(attempt, Date.now()) ? "deferred" : "progress";
  }

  /**
   * Finalize a run whose bounded recovery window expired without authoritative
   * evidence. The consumer performs the single terminal write under a lease
   * this daemon owns; this daemon then publishes the bounded code, blocks the
   * repository against replacement work, and drops the admission, because a
   * terminal run has nothing left to progress but its upstream operation may
   * still be live. The block is durable before the admission is released, so no
   * later pass of this or any other daemon can submit a second run against the
   * same repository while the evidence is missing. A refusal by the consumer -
   * ownership, lifecycle, or artifact state it will not write under - is
   * reported as `false` and left to the progression path's own classification,
   * so a failed gate can never change what the admission does next and never
   * blocks anything.
   */
  private async finalizeExhaustedRecovery(admitted: AdmittedRun): Promise<boolean> {
    try {
      const finalized = await this.consumer.finalizeExhaustedRecovery({
        repoId: admitted.repoId,
        runId: admitted.runId
      });
      if (finalized === undefined) return false;
      this.recordWarning(RUNNER_RECOVERY_EXHAUSTED);
      this.blockAdmission(admitted.repoId, admitted.runId);
      // The block becomes durable before the admission is released, so no later
      // pass of this or any other daemon can submit against the repository while
      // the evidence is missing. The publication then happens after the release,
      // so the record never shows this daemon still holding the ended run.
      const store = this.supervisors.get(admitted.repoId);
      if (store !== undefined) await this.flushAdmissionBlocks(admitted.repoId, store);
      await this.releaseAdmission();
      await this.publishSupervisor();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Adopt each repository's durable admission block before the first
   * publication. A record this process cannot read contributes nothing, exactly
   * like every other supervisor read: the repository simply publishes its own
   * view and the ordinary ownership rules decide what happens next.
   */
  private async seedAdmissionBlocks(): Promise<void> {
    if (this.supervisors.size === 0) return;
    await Promise.all([...this.supervisors].map(async ([repoId, store]) => {
      const owner = await store.readOwnership().catch(() => undefined);
      if (owner === undefined) return;
      this.blockedRunIds.set(repoId, new Set(owner.blocked_run_ids));
    }));
  }

  /**
   * Reconcile one repository's in-memory block with the durable record it just
   * read: the record's ids, plus the ids this daemon blocked and has not made
   * durable yet. An operator clear therefore takes effect on the next pass
   * without a restart, while a failed block write can never lose the block.
   */
  private adoptAdmissionBlock(repoId: string, durable: string[]): void {
    const pending = this.pendingBlockedRunIds.get(repoId);
    this.blockedRunIds.set(repoId, new Set([...durable, ...(pending ?? [])]));
  }

  /**
   * Add one run id to a repository's block. Only the single terminal write of
   * an exhausted recovery window calls this, and the id is pending until the
   * record carries it, so the gate stays closed even if that write fails.
   */
  private blockAdmission(repoId: string, runId: string): void {
    this.blockedRunIds.set(repoId, new Set([...(this.blockedRunIds.get(repoId) ?? []), runId]));
    this.pendingBlockedRunIds.set(repoId, new Set([...(this.pendingBlockedRunIds.get(repoId) ?? []), runId]));
  }

  /**
   * Make every pending block durable through the store's atomic add. The block
   * must outlive this process, so it is retried on every publication until the
   * record carries it. A write that keeps failing leaves the id pending and the
   * gate closed: the repository publishes with the block missing rather than
   * admitting replacement work, which is the only safe direction.
   */
  private async flushAdmissionBlocks(repoId: string, store: DelegationSupervisorStore): Promise<void> {
    const pending = this.pendingBlockedRunIds.get(repoId);
    if (pending === undefined || pending.size === 0) return;
    let durable: AgentRunnerSupervisorState | undefined;
    try {
      for (const runId of pending) {
        durable = await store.addAdmissionBlock(runId) ?? durable;
      }
    } catch (error) {
      this.recordPublishWarning(repoId, this.boundedCode(error) ?? WARNING_SUPERVISOR_PUBLISH_FAILED);
      return;
    }
    this.pendingBlockedRunIds.delete(repoId);
    if (durable !== undefined) this.adoptAdmissionBlock(repoId, durable.blocked_run_ids);
  }

  /**
   * Admit the first candidate of an owned repository, in discovery order. A
   * repository with a non-empty admissible block is skipped entirely: a run
   * whose recovery window expired without terminal evidence may still have a
   * live upstream operation, so admitting a second run against the same
   * repository could run two logical operations at once. The pass then simply
   * finds no candidate; nothing is released, mutated, or auto-cleared.
   */
  private admitCandidate(): boolean {
    const candidate: DiscoveredRun | undefined = this.lastPass?.repos
      .filter((outcome) => this.ownership.get(outcome.repoId) === "owned")
      .filter((outcome) => (this.blockedRunIds.get(outcome.repoId)?.size ?? 0) === 0)
      .flatMap((repo) => repo.candidates)[0];
    if (candidate === undefined) {
      return false;
    }
    this.admitted = {
      repoId: candidate.repoId,
      runId: candidate.runId,
      root: candidate.root,
      kind: candidate.kind,
      parked: false
    };
    // Discovery reports work without an active state as `queued`, which is
    // exactly the pending/absent status that runs the claim path.
    if (candidate.kind === "queued") {
      this.lastClaimedRunId = candidate.runId;
      this.lastClaimedByRepo.set(candidate.repoId, candidate.runId);
    }
    return true;
  }

  private applyOutcome(outcome: RunProgressOutcome): void {
    // The progression reached upstream without a failure, so the last upstream
    // exchange is healthy again.
    this.upstreamStatus = "healthy";
    // Bounded codes the consumer observed while progressing this run (never a
    // path or operator text) are retained exactly like any other daemon warning.
    for (const code of outcome.warnings ?? []) this.recordWarning(code);
    switch (outcome.kind) {
      case "terminal":
      case "stopped":
        this.admitted = null;
        return;
      case "parked":
        if (this.admitted !== null) {
          this.admitted.parked = true;
        }
        return;
      case "incomplete":
        // Still owned: keep the slot so the next pass resumes the same run.
        // The run is no longer parked once it is progressing again.
        if (this.admitted !== null) {
          this.admitted.parked = false;
        }
        return;
    }
  }

  private async applyFailure(runId: string, error: unknown): Promise<void> {
    if (!(error instanceof RepoReaderError)) {
      this.recordWarning(WARNING_PASS_FAILED);
      return;
    }
    const { code } = error;
    if (LOST_ADMISSION_CODES[code] === true) {
      this.recordWarning(code);
      await this.releaseAdmission();
      return;
    }
    if (code.startsWith(CONTROL_PLANE_CODE_PREFIX)) {
      this.upstreamStatus = "degraded";
      this.recordWarning(code);
      if (code === "RUNNER_CONTROL_PLANE_CALL_FAILED") {
        const { tool, category, upstream_code } = error.diagnostics;
        // The upstream code is untrusted text; log only code-shaped values.
        this.options.io?.stderr?.(JSON.stringify({
          code,
          run_id: runId,
          tool: typeof tool === "string" ? tool : undefined,
          category: typeof category === "string" ? category : undefined,
          upstream_code: typeof upstream_code === "string" && /^[A-Z][A-Z0-9_]{0,199}$/.test(upstream_code)
            ? upstream_code : undefined
        }));
      }
      return;
    }
    this.recordWarning(code);
  }

  /**
   * Drop the slot and forget this consumer instance's in-memory ownership of the
   * run. The ownership maps are cleared before any token-bound store release
   * runs, so a lease that was lost, taken over, or belongs to an ineligible run
   * cannot poison every later pass of this daemon: the run becomes admissible
   * again as soon as the durable lease allows it. A store failure after the maps
   * are cleared stays bounded and is never allowed to escape.
   */
  private async releaseAdmission(): Promise<void> {
    const admitted = this.admitted;
    this.admitted = null;
    if (admitted === null) {
      return;
    }
    await this.consumer
      .releaseOwned({ repoId: admitted.repoId, runId: admitted.runId })
      .catch(() => undefined);
  }

  /**
   * Refresh liveness when due: the admitted run's lease, and the durable
   * supervisor record. Handed to the poll seam as `onIdle`, so neither a long
   * upstream recommendation nor a parked run can starve either one. It never
   * throws: a contested lease releases the admission with a bounded warning
   * instead of failing the pass, and a refused publication fences the
   * repository it belongs to.
   *
   * Lease liveness stays separate from supervisor publication: the lease keeps
   * one run's `RunnerLockStore` ownership alive, while `publishSupervisor()`
   * records repository-level liveness, readiness, and the execution fence.
   */
  private async heartbeat(): Promise<void> {
    if (
      this.lastHeartbeatAtMs !== null
      && Date.now() - this.lastHeartbeatAtMs < this.heartbeatIntervalMs
    ) {
      return;
    }
    const admitted = this.admitted;
    if (admitted !== null && !this.controller.signal.aborted) {
      try {
        await this.consumer.refreshOwned({ repoId: admitted.repoId, runId: admitted.runId });
      } catch (error) {
        const code = this.boundedCode(error);
        this.recordWarning(code ?? WARNING_LEASE_REFRESH_FAILED);
        if (code !== null && LOST_ADMISSION_CODES[code] === true) {
          await this.releaseAdmission();
        }
      }
    }
    this.lastHeartbeatAt = new Date().toISOString();
    this.lastHeartbeatAtMs = Date.parse(this.lastHeartbeatAt);
    // The durable supervisor heartbeat rides the same cadence, so a long
    // upstream poll cannot leave a live daemon observable as stale: the write
    // is bounded by `heartbeatIntervalMs`, never by the poll's wait slices.
    await this.publishSupervisor();
  }

  /**
   * The bounded lifecycle status. `repoId === null` is the daemon-wide view;
   * a repository only reports `running` while it owns the admitted run, so a
   * second repository never inherits another repository's work.
   */
  private statusFor(repoId: string | null): RunnerDaemonSnapshot["status"] {
    if (this.exited) return "stopped";
    if (this.stopReason !== null) return "stopping";
    if (this.upstreamStatus === "degraded") return "degraded";
    if (this.admitted !== null) {
      return repoId === null || this.admitted.repoId === repoId ? "running" : "ready";
    }
    return this.lastPass === null ? "starting" : "ready";
  }

  private snapshotStatus(): RunnerDaemonSnapshot["status"] {
    return this.statusFor(null);
  }

  /**
   * One supervisor store per configured repository root. A root that no longer
   * resolves is a bounded warning: the repository publishes nothing while the
   * remaining repositories keep publishing.
   */
  private openSupervisors(startup: RunnerStartupEnabled): Map<string, DelegationSupervisorStore> {
    const supervisors = new Map<string, DelegationSupervisorStore>();
    for (const repoId of startup.settings.repoIds) {
      try {
        supervisors.set(repoId, new DelegationSupervisorStore(startup.registry.get(repoId).root));
      } catch {
        this.recordWarning(WARNING_SUPERVISOR_REPO_UNRESOLVED);
      }
    }
    return supervisors;
  }

  /**
   * Refresh supervisor ownership per repository before any admission. A record
   * this process owns is kept; a live foreign publisher fences the repository;
   * an absent, stale, exited, or unreadable record is an acquisition attempt.
   * One read per repository per pass keeps this bounded, and only an actual
   * acquisition or a due heartbeat writes.
   */
  private async refreshOwnership(): Promise<void> {
    if (this.supervisors.size === 0) return;
    const at = new Date().toISOString();
    await Promise.all([...this.supervisors].map(async ([repoId, store]) => {
      const holder = await store.readOwnership().catch(() => undefined);
      if (holder === undefined) {
        await this.publishRepo(repoId, store, at);
        return;
      }
      // The record is the durable home of the admission block, so this read is
      // also where an operator's clear becomes visible to a running daemon.
      this.adoptAdmissionBlock(repoId, holder.blocked_run_ids);
      if (holder.publisher_id === this.publisherId) {
        this.ownership.set(repoId, "owned");
        return;
      }
      if (holder.live) {
        this.ownership.set(repoId, "foreign");
        this.recordPublishWarning(repoId, PUBLISHER_CONFLICT_CODE);
        return;
      }
      await this.publishRepo(repoId, store, at);
    }));
  }

  /**
   * Stop executing a run whose repository is owned by a live foreign publisher.
   * The lease this daemon holds is released, so the repository's real owner is
   * never blocked by a run this daemon may no longer progress.
   */
  private async enforceOwnershipFence(): Promise<void> {
    const admitted = this.admitted;
    if (admitted === null || this.ownership.get(admitted.repoId) !== "foreign") return;
    this.recordWarning(PUBLISHER_CONFLICT_CODE);
    await this.releaseAdmission();
  }

  /**
   * Publish one bounded supervisor state per configured repository. Publishing
   * is the ownership decision as well as evidence: a refusal is recorded for
   * that repository only, never a reason to end the daemon or to skip the other
   * repositories, and it never writes a run artifact or touches a lease.
   */
  private async publishSupervisor(): Promise<void> {
    if (this.supervisors.size === 0) return;
    const at = new Date().toISOString();
    await Promise.all([...this.supervisors].map(([repoId, store]) => this.publishRepo(repoId, store, at)));
  }

  /** One publication attempt, plus the ownership state it implies. */
  private async publishRepo(repoId: string, store: DelegationSupervisorStore, at: string): Promise<void> {
    try {
      // Pending blocks become durable first, so the publication below carries
      // them and the record is truthful the moment it is written.
      await this.flushAdmissionBlocks(repoId, store);
      await store.publish(this.supervisorInput(repoId, at));
      // Ownership of this repository is this process's, so the conflict the
      // refused attempts reported is no longer true.
      this.clearPublishWarning(repoId, PUBLISHER_CONFLICT_CODE);
      this.ownership.set(repoId, "owned");
    } catch (error) {
      this.recordPublishWarning(repoId, this.boundedCode(error) ?? WARNING_SUPERVISOR_PUBLISH_FAILED);
      if (isForeignPublisherRefusal(error)) {
        this.ownership.set(repoId, "foreign");
        return;
      }
      // A contended, unavailable, or otherwise bounded failure is not proof
      // that ownership moved: keep it only while the record still names this
      // publisher, and otherwise fail closed for this repository.
      const holder = await store.readPublisher().catch(() => undefined);
      this.ownership.set(repoId, holder?.publisher_id === this.publisherId ? "owned" : "uncertain");
    }
  }

  /** Bounded, deduplicated publication codes for one repository. */
  private recordPublishWarning(repoId: string, code: string): void {
    const recorded = this.publishWarnings.get(repoId) ?? [];
    if (recorded.includes(code) || recorded.length >= MAX_WARNINGS) return;
    this.publishWarnings.set(repoId, [...recorded, code]);
  }

  private clearPublishWarning(repoId: string, code: string): void {
    const recorded = this.publishWarnings.get(repoId);
    if (recorded === undefined || !recorded.includes(code)) return;
    this.publishWarnings.set(repoId, recorded.filter((candidate) => candidate !== code));
  }

  /** Bounded, path-free evidence for one repository at the publication moment. */
  private supervisorInput(repoId: string, at: string): SupervisorPublishInput {
    const admitted = this.admitted;
    return {
      repo_id: repoId,
      runner: this.options.startup.settings.provider,
      status: this.statusFor(repoId),
      heartbeat_at: at,
      updated_at: at,
      last_scan_at: this.lastScanAt,
      last_claimed_run_id: this.lastClaimedByRepo.get(repoId) ?? null,
      active_run_id: admitted !== null && admitted.repoId === repoId ? admitted.runId : null,
      stale_after_ms: this.options.startup.settings.supervisorStaleAfterMs,
      upstream_status: this.upstreamStatus,
      warnings: this.supervisorWarnings(repoId),
      // `blocked_run_ids` is deliberately omitted: the record keeps the block it
      // already carries, and this daemon adds ids only through the store's
      // atomic add, so no pass can re-block a run an operator cleared.
      publisher_id: this.publisherId,
      publisher_pid: process.pid
    };
  }

  /**
   * Deduplicated diagnostic codes only: this daemon's codes, this repository's
   * publication codes, and its own discovery codes, never paths or values. The
   * ownership conflict is excluded because a record this process wrote is proof
   * that the conflict is already resolved; it stays visible in `snapshot()`
   * until a publication of ours succeeds.
   */
  private supervisorWarnings(repoId: string): string[] {
    const discovery = this.lastPass?.repos.find((outcome) => outcome.repoId === repoId)?.warnings ?? [];
    const published = (this.publishWarnings.get(repoId) ?? []).filter((code) => code !== PUBLISHER_CONFLICT_CODE);
    return [...new Set([...this.warnings, ...published, ...discovery])].slice(0, MAX_WARNINGS);
  }

  /** Bounded, deduplicated diagnostic codes; never paths or operator values. */
  private recordWarning(code: string): void {
    if (this.warnings.includes(code) || this.warnings.length >= MAX_WARNINGS) {
      return;
    }
    this.warnings.push(code);
  }

  private boundedCode(error: unknown): RepoReaderErrorCode | null {
    return error instanceof RepoReaderError ? error.code : null;
  }
}
