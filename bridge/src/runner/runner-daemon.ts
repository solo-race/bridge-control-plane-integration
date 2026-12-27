import { hostname } from "node:os";
import type { RunnerStartupEnabled } from "./runner-config.js";
import { DelegationConsumer } from "./delegation-consumer.js";
import {
  DelegationSupervisorStore,
  isForeignPublisherRefusal,
  type SupervisorPublishInput
} from "../delegation/supervisor-store.js";
import { ignoreArtifactReadError, RepoReaderError, type RepoReaderErrorCode } from "../runtime/errors.js";
import { DelegationAttemptStore } from "../delegation/attempt-store.js";
import { isRunnerLockLost } from "../delegation/runner-lock-store.js";
import type { AgentRunnerSupervisorState } from "../delegation/artifact-contracts.js";
import {
  isRecoveryDeferred,
  isRecoveryExpired,
  RUNNER_RECOVERY_EXHAUSTED
} from "../delegation/recovery-policy.js";
import {
  DelegationRunDiscovery,
  type DiscoveryPass
} from "./runner-discovery.js";
import { progressAdmittedRun, type AdmittedRun, type RunProgressOutcome } from "./runner-progress.js";
import { admissionCandidates, independentCheckouts, resolveCheckouts } from "./runner-admission.js";
import { sleepUntil } from "./runner-sleep.js";

export { sleepUntil } from "./runner-sleep.js";

export type RunnerDaemonStopReason = "signal" | "requested";

type RunnerDaemonIo = {
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

type RunnerDaemonOptions = {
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
 * Lifecycle evidence for one daemon, bounded by the configured repositories.
 */
type RunnerDaemonSnapshot = {
  status: "starting" | "ready" | "running" | "degraded" | "stopping" | "stopped";
  admission: "idle" | "active" | "parked";
  /** Oldest admission, retained for single-run callers. */
  activeRunId: string | null;
  activeRuns: Array<Pick<AdmittedRun, "repoId" | "runId" | "parked">>;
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
/** A failed supervisor publication, distinct from publisher contention. */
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

type Slot = AdmittedRun & {
  runner: AgentRunnerSupervisorState["runner"];
  controller: AbortController;
  inFlight?: Promise<void>;
  refreshedAt: number;
  nextPollAt: number;
};

/**
 * Each repository has at most one admission. The daemon owns discovery,
 * admission and supervisor publication; each slot owns its poll and lease.
 * Stopping drains local work without interrupting any upstream turn.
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
  private readonly admitted = new Map<string, Slot>();
  private checkouts: Awaited<ReturnType<typeof resolveCheckouts>> = new Map();
  private readonly maxConcurrentTasks: number;
  private lastClaimedRunId: string | null = null;
  /** Last claim per repository, so one repository never reports another's work. */
  private readonly lastClaimedByRepo = new Map<string, string>();
  private lastScanAt: string | null = null;
  private lastHeartbeatAt: string | null = null;
  private lastHeartbeatAtMs: number | null = null;
  private readonly upstream = new Map<string, RunnerDaemonSnapshot["upstreamStatus"]>();
  /**
   * Run and publication codes per repository. A conflict is published only while it is
   * still true for that repository: each attempt clears it and only a refusal
   * re-establishes it, so a repository never keeps claiming a foreign owner that
   * has already been replaced. Other publication failures stay as retained
   * history for the repository that hit them.
   */
  private readonly repoWarnings = new Map<string, string[]>();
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
    this.maxConcurrentTasks = options.startup.settings.maxConcurrentTasks;
    // The consumer keys leases and bindings by (repository, run).
    this.consumer = new DelegationConsumer({
      registry: options.startup.registry,
      controlPlane: options.startup.settings.controlPlane
    });
  }

  requestStop(reason: RunnerDaemonStopReason): void {
    this.stopReason ??= reason;
    this.controller.abort();
    for (const slot of this.admitted.values()) slot.controller.abort();
  }

  snapshot(): RunnerDaemonSnapshot {
    const activeRuns = [...this.admitted.values()].map(({ repoId, runId, parked }) => ({ repoId, runId, parked }));
    return {
      status: this.statusFor(null),
      admission: !activeRuns.length ? "idle" : activeRuns.every((run) => run.parked) ? "parked" : "active",
      activeRunId: activeRuns[0]?.runId ?? null,
      activeRuns,
      lastClaimedRunId: this.lastClaimedRunId,
      lastScanAt: this.lastScanAt,
      lastHeartbeatAt: this.lastHeartbeatAt,
      upstreamStatus: this.upstreamFor(null),
      warnings: this.boundedWarnings()
    };
  }

  /** Daemon codes plus every repository's outstanding publication codes. */
  private boundedWarnings(): string[] {
    const published = [...this.repoWarnings.values()].flat();
    return [...new Set([...this.warnings, ...published])].slice(0, MAX_WARNINGS);
  }

  async run(): Promise<RunnerDaemonResult> {
    const { scanIntervalMs, pollIntervalMs } = this.options.startup.settings;
    try {
      if (this.maxConcurrentTasks > 1) {
        this.checkouts = await resolveCheckouts(this.options.startup.registry, this.supervisors.keys());
      }
      // The durable admission block is read before the first publication: the
      // record is its only home, and the startup write would otherwise replace
      // it with this process's empty view.
      await this.seedAdmissionBlocks();
      // The startup publication makes a fresh process visible as `starting`
      // before its first pass, exactly like the snapshot it publishes.
      await this.publishSupervisor();
      while (!this.controller.signal.aborted) {
        let progressed = false;
        try {
          // A worker can finish while discovery reads artifacts. Do not admit
          // from that potentially stale view until the next scan.
          const reserved = new Set(this.admitted.keys());
          const pass = await this.scan();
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
          progressed = await this.progress(pass, reserved);
          // A takeover that happened while this pass was in flight is honored
          // at the first safe point, before the next admission can be made.
          await this.enforceOwnershipFence();
        } catch (error) {
          this.recordPassFailure(error);
        }
        // Publish the pass outcome before the cadence wait, so a stopping
        // daemon reports `stopping` while it still owns the repository.
        await this.publishSupervisor();
        if (this.controller.signal.aborted) break;
        const cadence = progressed ? pollIntervalMs : scanIntervalMs;
        const interval = this.admitted.size ? Math.min(cadence, this.heartbeatIntervalMs) : cadence;
        await sleepUntil(interval, this.controller.signal);
      }
      return {
        stopReason: this.stopReason ?? "requested",
        passes: this.passes,
        lastPass: this.lastPass
      };
    } finally {
      for (const slot of this.admitted.values()) slot.controller.abort();
      // The scheduler already observes rejections; drain every slot before closing.
      await Promise.allSettled([...this.admitted.values()].map((slot) => slot.inFlight));
      this.admitted.clear();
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

  private async scan(): Promise<DiscoveryPass> {
    this.passes += 1;
    const pass = await this.discovery.scan();
    this.lastPass = pass;
    this.lastScanAt = pass.scannedAt;
    return pass;
  }

  /** A long upstream poll must not hold up other repositories or new work. */
  private async progress(pass: DiscoveryPass, reserved: Set<string>): Promise<boolean> {
    if (this.controller.signal.aborted) return false;
    this.admitCandidates(pass, reserved);
    let progressed = false;
    for (const slot of this.admitted.values()) {
      if (this.controller.signal.aborted) break;
      if (slot.inFlight || Date.now() < slot.nextPollAt) {
        progressed = true;
        continue;
      }
      const recovery = await this.applyRecoveryGate(slot);
      if (recovery === "deferred") {
        // A restarted daemon can discover backoff before it owns the lease.
        // Reserve that operation without contacting the control plane.
        if (!slot.refreshedAt && !slot.controller.signal.aborted) {
          try {
            await this.consumer.acquireLease(slot);
            slot.refreshedAt = Date.now();
          } catch (error) {
            this.applyFailure(slot, error);
            if (slot.controller.signal.aborted) await this.releaseAdmission(slot);
          }
        }
        continue;
      }
      progressed = true;
      if (recovery === "exhausted" || slot.controller.signal.aborted) continue;
      slot.refreshedAt = Date.now();
      slot.inFlight = this.progressSlot(slot).finally(() => {
        slot.inFlight = undefined;
        slot.nextPollAt = Date.now() + this.options.startup.settings.pollIntervalMs;
      });
      // The serial poll runs discovery at its idle points while it owns the
      // only slot. Publish the outcome before sleeping.
      if (this.maxConcurrentTasks === 1) {
        await slot.inFlight;
      } else {
        // Detached polls can reject after the pass's try/catch has returned.
        void slot.inFlight.catch((error) => this.recordPassFailure(error));
      }
    }
    return progressed;
  }

  private async progressSlot(slot: Slot): Promise<void> {
    try {
      const outcome = await progressAdmittedRun(this.consumer, slot, {
        signal: slot.controller.signal,
        onIdle: async () => {
          this.recordUpstream(slot.repoId, "healthy");
          await this.refreshLease(slot);
          // In serial mode the scheduler awaits this poll, potentially for
          // the entire turn. Keep discovery current without admitting work or
          // letting an advisory scan failure unwind the upstream operation.
          if (this.maxConcurrentTasks === 1) {
            if (!slot.controller.signal.aborted && this.lastScanAt !== null
              && Date.now() - Date.parse(this.lastScanAt) >= this.options.startup.settings.scanIntervalMs) {
              await this.scan().catch((error) => this.recordPassFailure(error));
            }
            await this.heartbeat();
          }
          if (this.ownership.get(slot.repoId) === "foreign") slot.controller.abort();
        }
      });
      this.applyOutcome(slot, outcome);
      if (outcome.kind === "terminal" || outcome.kind === "stopped") slot.controller.abort();
    } catch (error) {
      this.applyFailure(slot, error);
    } finally {
      if (slot.controller.signal.aborted) await this.releaseAdmission(slot);
    }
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
    const attempt = await new DelegationAttemptStore(admitted.root)
      .read(admitted.repoId, admitted.runId).catch(ignoreArtifactReadError);
    // Only a recorded episode - a positive attempt count and the deadlines that
    // come with it - may hold a launch or end a run. Anything else, including an
    // artifact this runner did not write, is left to the progression path.
    if (attempt === undefined || attempt.recovery_attempts === 0) return "progress";
    const now = Date.now();
    if (isRecoveryExpired(attempt, now)) {
      return await this.finalizeExhaustedRecovery(admitted) ? "exhausted" : "progress";
    }
    return isRecoveryDeferred(attempt, now) ? "deferred" : "progress";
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
   * reported as `false` and left to the progression path's own classification.
   * Once finalized, a failure to release or publish is a pass failure, not
   * permission to progress the same run.
   */
  private async finalizeExhaustedRecovery(admitted: AdmittedRun): Promise<boolean> {
    try {
      const finalized = await this.consumer.finalizeExhaustedRecovery(admitted);
      if (finalized === undefined) return false;
    } catch (error) {
      if (error instanceof RepoReaderError && error.code !== "INTERNAL_ERROR") return false;
      throw error;
    }
    this.recordRepoWarning(admitted.repoId, RUNNER_RECOVERY_EXHAUSTED);
    this.blockAdmission(admitted.repoId, admitted.runId);
    const store = this.supervisors.get(admitted.repoId);
    if (store !== undefined) await this.flushAdmissionBlocks(admitted.repoId, store);
    await this.releaseAdmission(admitted);
    await this.publishSupervisor();
    return true;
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
      const owner = await store.readOwnership().catch(ignoreArtifactReadError);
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
      this.recordPublishFailure(repoId, error);
      return;
    }
    this.pendingBlockedRunIds.delete(repoId);
    if (durable !== undefined) this.adoptAdmissionBlock(repoId, durable.blocked_run_ids);
  }

  private admitCandidates(pass: DiscoveryPass, reserved: Set<string>): void {
    // A foreign lease or exhausted recovery can still have a live upstream
    // operation. Do not admit an alias of its checkout in another slot.
    const occupied = new Set(this.admitted.keys());
    if (this.maxConcurrentTasks > 1) {
      for (const repo of pass.repos) {
        if (this.blockedRunIds.get(repo.repoId)?.size || this.ownership.get(repo.repoId) === "foreign"
          || repo.skipped.some(({ reason }) => reason === "live_lease")) occupied.add(repo.repoId);
      }
    }
    for (const { repoId, runId, root, kind, run } of admissionCandidates(pass)) {
      if (this.admitted.size >= this.maxConcurrentTasks) break;
      if (reserved.has(repoId) || this.ownership.get(repoId) !== "owned") continue;
      if (this.blockedRunIds.get(repoId)?.size) continue;
      if ([...occupied].some((other) => !independentCheckouts(this.checkouts, repoId, other))) continue;
      occupied.add(repoId);

      this.admitted.set(repoId, {
        repoId, runId, root, kind, parked: false,
        runner: run.runner.requested_runner ?? this.options.startup.settings.provider,
        controller: new AbortController(), refreshedAt: 0, nextPollAt: 0
      });
      if (kind === "queued") {
        this.lastClaimedRunId = runId;
        this.lastClaimedByRepo.set(repoId, runId);
      }
    }
  }

  private recordUpstream(repoId: string, status: "healthy" | "degraded"): void {
    // Serial mode publishes one shared upstream. An earlier repository may
    // never run again after losing its lease or exhausting recovery, so only
    // the latest observation counts. Parallel slots report independently.
    if (this.maxConcurrentTasks === 1) this.upstream.clear();
    this.upstream.set(repoId, status);
  }

  private applyOutcome(slot: Slot, outcome: RunProgressOutcome): void {
    if (outcome.kind !== "stopped") this.recordUpstream(slot.repoId, "healthy");
    for (const code of outcome.warnings ?? []) this.recordRepoWarning(slot.repoId, code);
    slot.parked = outcome.kind === "parked";
  }

  private applyFailure(slot: Slot, error: unknown): void {
    const { repoId, runId } = slot;
    if (!(error instanceof RepoReaderError)) {
      this.recordRepoWarning(repoId, WARNING_PASS_FAILED);
      return;
    }
    const { code } = error;
    this.recordRepoWarning(repoId, code);
    if (LOST_ADMISSION_CODES[code] === true) {
      slot.controller.abort();
      return;
    }
    if (code.startsWith(CONTROL_PLANE_CODE_PREFIX)) {
      this.recordUpstream(repoId, "degraded");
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
  }

  /** Hold capacity until the token-bound lease release has settled. */
  private async releaseAdmission(admitted: AdmittedRun): Promise<void> {
    try {
      await this.consumer.releaseOwned(admitted);
    } catch (error) {
      if (!isRunnerLockLost(error)) throw error;
    } finally {
      this.admitted.delete(admitted.repoId);
    }
  }

  /** Only the slot itself may refresh a lease while its consumer is in flight. */
  private async refreshLease(slot: Slot): Promise<void> {
    if (!slot.refreshedAt || slot.controller.signal.aborted || Date.now() - slot.refreshedAt < this.heartbeatIntervalMs) return;
    slot.refreshedAt = Date.now();
    try {
      await this.consumer.refreshOwned({ repoId: slot.repoId, runId: slot.runId });
    } catch (error) {
      const code = this.boundedCode(error);
      this.recordRepoWarning(slot.repoId, code ?? WARNING_LEASE_REFRESH_FAILED);
      if (code !== null && LOST_ADMISSION_CODES[code] === true) {
        slot.controller.abort();
        if (!slot.inFlight) await this.releaseAdmission(slot);
      }
    }
  }

  private async heartbeat(): Promise<void> {
    if (this.lastHeartbeatAtMs !== null && Date.now() - this.lastHeartbeatAtMs < this.heartbeatIntervalMs) return;
    for (const slot of this.admitted.values()) {
      if (!slot.inFlight) await this.refreshLease(slot);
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
    if (this.upstreamFor(repoId) === "degraded") return "degraded";
    if (repoId === null ? this.admitted.size > 0 : this.admitted.has(repoId)) return "running";
    return this.lastPass === null ? "starting" : "ready";
  }

  private upstreamFor(repoId: string | null): RunnerDaemonSnapshot["upstreamStatus"] {
    if (repoId !== null && this.maxConcurrentTasks > 1) return this.upstream.get(repoId) ?? "unknown";
    if ([...this.upstream.values()].includes("degraded")) return "degraded";
    return this.upstream.size ? "healthy" : "unknown";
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
      } catch (error) {
        if (!(error instanceof RepoReaderError && error.code === "UNKNOWN_REPO")) throw error;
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
      const holder = await store.readOwnership().catch(ignoreArtifactReadError);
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
        this.recordRepoWarning(repoId, PUBLISHER_CONFLICT_CODE);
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
    for (const slot of this.admitted.values()) {
      if (this.ownership.get(slot.repoId) !== "foreign") continue;
      slot.controller.abort();
      if (!slot.inFlight) await this.releaseAdmission(slot);
    }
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
      this.clearRepoWarning(repoId, PUBLISHER_CONFLICT_CODE);
      this.ownership.set(repoId, "owned");
    } catch (error) {
      this.recordPublishFailure(repoId, error);
      if (isForeignPublisherRefusal(error)) {
        this.ownership.set(repoId, "foreign");
        return;
      }
      // A contended, unavailable, or otherwise bounded failure is not proof
      // that ownership moved: keep it only while the record still names this
      // publisher, and otherwise fail closed for this repository.
      const holder = await store.readPublisher().catch(ignoreArtifactReadError);
      this.ownership.set(repoId, holder?.publisher_id === this.publisherId ? "owned" : "uncertain");
    }
  }

  private recordPublishFailure(repoId: string, error: unknown): void {
    const code = this.boundedCode(error);
    if (code !== PUBLISHER_CONFLICT_CODE) this.recordRepoWarning(repoId, WARNING_SUPERVISOR_PUBLISH_FAILED);
    if (code) this.recordRepoWarning(repoId, code);
  }

  /** Bounded, deduplicated warning codes for one repository. */
  private recordRepoWarning(repoId: string, code: string): void {
    const recorded = this.repoWarnings.get(repoId) ?? [];
    if (recorded.includes(code) || recorded.length >= MAX_WARNINGS) return;
    this.repoWarnings.set(repoId, [...recorded, code]);
  }

  private clearRepoWarning(repoId: string, code: string): void {
    const recorded = this.repoWarnings.get(repoId);
    if (recorded === undefined || !recorded.includes(code)) return;
    this.repoWarnings.set(repoId, recorded.filter((candidate) => candidate !== code));
  }

  /** Bounded, path-free evidence for one repository at the publication moment. */
  private supervisorInput(repoId: string, at: string): SupervisorPublishInput {
    const admitted = this.admitted.get(repoId);
    return {
      repo_id: repoId,
      runner: admitted?.runner ?? this.options.startup.settings.provider,
      status: this.statusFor(repoId),
      heartbeat_at: at,
      updated_at: at,
      last_scan_at: this.lastScanAt,
      last_claimed_run_id: this.lastClaimedByRepo.get(repoId) ?? null,
      active_run_id: admitted?.runId ?? null,
      stale_after_ms: this.options.startup.settings.supervisorStaleAfterMs,
      upstream_status: this.upstreamFor(repoId),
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
    const published = (this.repoWarnings.get(repoId) ?? []).filter((code) => code !== PUBLISHER_CONFLICT_CODE);
    return [...new Set([...this.warnings, ...published, ...discovery])].slice(0, MAX_WARNINGS);
  }

  private recordPassFailure(error: unknown): void {
    this.recordWarning(this.boundedCode(error) ?? WARNING_PASS_FAILED);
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
