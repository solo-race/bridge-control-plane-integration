import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import type { AgentRunnerAttempt, AgentRunnerStatus } from "../src/delegation/artifact-contracts.js";
import { DelegationAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore } from "../src/delegation/run-store.js";
import {
  accrueAttemptRuntime,
  attemptRuntimeChargeMs,
  reanchorAttemptRuntime
} from "../src/delegation/runtime-accounting.js";
import type { DelegationRuntimeBudget } from "../src/delegation/runtime-budget.js";
import { AgentRunRuntimeReader } from "../src/services/agent-run-runtime-reader.js";
import { runnerStatusBinding, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const REPO_ID = "fixture";
const FIXTURE_RUNTIME_BUDGET_MS = 900_000;
const T0 = Date.parse("2026-09-16T10:00:00.000Z");
const HOUR_MS = 3_600_000;

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("runtime accounting", () => {
  test("accrues bounded deltas over repeated chargeable observations without re-anchoring the start", async () => {
    const fixture = await createFixture("2026-09-16T100000Z-runtime-deltas", 10_000);
    const started = await writeAttempt(fixture, { state: "in_flight", startedAt: iso(T0) });

    const first = await accrue(fixture, T0 + 2_000, 10_000);
    expect(first).toMatchObject({ runtime_active_ms: 2_000, runtime_active_at: iso(T0 + 2_000), started_at: iso(T0) });

    const repeated = await accrue(fixture, T0 + 2_000, 10_000);
    expect(repeated?.runtime_active_ms).toBe(2_000);

    const resumed = await accrue(fixture, T0 + 5_000, 8_000);
    expect(resumed).toMatchObject({ runtime_active_ms: 5_000, runtime_active_at: iso(T0 + 5_000), started_at: iso(T0) });
    expect(resumed?.updated_at).toBe(started.updated_at);
  });

  test("adds only post-anchor time after an in-flight restart", async () => {
    const fixture = await createFixture("2026-09-16T100001Z-runtime-restart");
    await writeAttempt(fixture, {
      state: "in_flight",
      startedAt: iso(T0 - HOUR_MS),
      runtimeActiveMs: 600_000,
      runtimeActiveAt: iso(T0)
    });
    await writeStatus(fixture, "running", iso(T0 - HOUR_MS));

    const restarted = await readBudget(fixture, T0);
    expect(restarted).toMatchObject({ active_runtime_ms: 600_000, remaining_runtime_ms: FIXTURE_RUNTIME_BUDGET_MS - 600_000 });

    const afterRestart = await readBudget(fixture, T0 + 30_000);
    expect(afterRestart.active_runtime_ms).toBe(630_000);
    expect(afterRestart.remaining_runtime_ms).toBe(FIXTURE_RUNTIME_BUDGET_MS - 630_000);
  });

  test("caps a multi-hour offline interval at the remaining budget and never resets it", async () => {
    const fixture = await createFixture("2026-09-16T100002Z-runtime-offline", 900_000);
    await writeAttempt(fixture, { state: "in_flight", startedAt: iso(T0 - 5 * HOUR_MS) });
    await writeStatus(fixture, "running", iso(T0 - 5 * HOUR_MS));

    const charged = await accrue(fixture, T0, 900_000);
    expect(charged).toMatchObject({ runtime_active_ms: 900_000, runtime_active_at: iso(T0) });
    expect((await readBudget(fixture, T0)).remaining_runtime_ms).toBe(0);

    const exhausted = await accrue(fixture, T0 + 60_000, 0);
    expect(exhausted).toMatchObject({ runtime_active_ms: 900_000, runtime_active_at: iso(T0) });
    expect((await readBudget(fixture, T0 + HOUR_MS)).remaining_runtime_ms).toBe(0);
  });

  test("charges nothing when the clock moved backwards", async () => {
    const fixture = await createFixture("2026-09-16T100003Z-runtime-backwards");
    await writeAttempt(fixture, { state: "in_flight", startedAt: iso(T0) });
    await writeStatus(fixture, "running", iso(T0));

    const backwards = await readBudget(fixture, T0 - 60_000);
    expect(backwards.active_runtime_ms).toBe(0);

    const unchanged = await accrue(fixture, T0 - 60_000, FIXTURE_RUNTIME_BUDGET_MS);
    expect(unchanged).toMatchObject({ runtime_active_ms: 0 });
    expect(unchanged?.runtime_active_at).toBeUndefined();

    const forward = await accrue(fixture, T0 + 10_000, FIXTURE_RUNTIME_BUDGET_MS);
    expect(forward).toMatchObject({ runtime_active_ms: 10_000, runtime_active_at: iso(T0 + 10_000) });
  });

  test("never moves the anchor backwards across a re-anchor", async () => {
    const fixture = await createFixture("2026-09-16T100008Z-runtime-anchor-rewind", 2 * HOUR_MS);
    await writeAttempt(fixture, {
      state: "in_flight",
      startedAt: iso(T0 - HOUR_MS),
      runtimeActiveMs: HOUR_MS,
      runtimeActiveAt: iso(T0)
    });
    await writeStatus(fixture, "running", iso(T0 - HOUR_MS));

    // The clock steps backwards across a resume boundary: the anchor must not
    // follow it into the interval that is already charged, or the same hour
    // would be charged a second time by the next accrual.
    const rewound = await reanchorAttemptRuntime(new DelegationAttemptStore(fixture.root), REPO_ID, fixture.runId, {
      now: new Date(T0 - 20 * 60_000)
    });
    expect(rewound).toMatchObject({ runtime_active_ms: HOUR_MS, runtime_active_at: iso(T0) });
    expect((await readBudget(fixture, T0)).active_runtime_ms).toBe(HOUR_MS);
    expect((await readBudget(fixture, T0 + 120_000)).active_runtime_ms).toBe(HOUR_MS + 120_000);

    // A forward re-anchor still moves the anchor without charging anything, so
    // only the interval after it is left to charge.
    const forwarded = await reanchorAttemptRuntime(new DelegationAttemptStore(fixture.root), REPO_ID, fixture.runId, {
      now: new Date(T0 + 600_000)
    });
    expect(forwarded).toMatchObject({ runtime_active_ms: HOUR_MS, runtime_active_at: iso(T0 + 600_000) });
    expect((await readBudget(fixture, T0 + 900_000)).active_runtime_ms).toBe(HOUR_MS + 300_000);
  });

  test("caps an anchor that precedes the attempt start", async () => {
    const fixture = await createFixture("2026-09-16T100004Z-runtime-anchor");
    const attempt = await writeAttempt(fixture, {
      state: "in_flight",
      startedAt: iso(T0),
      runtimeActiveMs: 1_000,
      runtimeActiveAt: iso(T0 - HOUR_MS)
    });
    await writeStatus(fixture, "running", iso(T0));

    expect(attemptRuntimeChargeMs(attempt, T0 + 5_000)).toBe(6_000);
    expect((await readBudget(fixture, T0 + 5_000)).active_runtime_ms).toBe(6_000);

    const accrued = await accrue(fixture, T0 + 5_000, FIXTURE_RUNTIME_BUDGET_MS);
    expect(accrued).toMatchObject({ runtime_active_ms: 6_000, runtime_active_at: iso(T0 + 5_000) });
  });

  test("counts a settled attempt span once when no session was created", async () => {
    const fixture = await createFixture("2026-09-16T100005Z-runtime-settled");
    await writeAttempt(fixture, {
      state: "settled",
      startedAt: iso(T0 - 900_000),
      updatedAt: iso(T0)
    });
    await writeStatus(fixture, "completed", iso(T0 - 900_000));

    const settled = await readBudget(fixture, T0 + HOUR_MS);
    expect(settled.active_runtime_ms).toBe(900_000);
    expect(settled.remaining_runtime_ms).toBe(0);

    await new DelegationInteractionStore(fixture.root).writeSession({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      provider: "codex_app_server",
      thread_id: "thread-1",
      turn_index: 1,
      max_runtime_ms: FIXTURE_RUNTIME_BUDGET_MS,
      active_runtime_ms: 240_000,
      last_consumed_reply_turn_index: null,
      created_at: iso(T0 - 900_000)
    });

    const checkpointed = await readBudget(fixture, T0 + HOUR_MS);
    expect(checkpointed.active_runtime_ms).toBe(240_000);
  });

  test.each(["completed", "failed", "timed_out", "canceled", "blocked_verification"] as const)(
    "freezes the full active charge on %s instead of the 516 ms submission span", async (status) => {
      const fixture = await createFixture("2026-09-16T100009Z-runtime-long", 12 * HOUR_MS);
      const duration = 11 * HOUR_MS + 48 * 60_000;
      await writeAttempt(fixture, {
        state: "settled", startedAt: iso(T0), updatedAt: iso(T0 + 516),
        runtimeActiveAt: iso(T0 + duration), runtimeActiveMs: duration
      });
      await writeStatus(fixture, status, iso(T0));
      for (const hoursLater of [12, 24]) {
        expect(await readBudget(fixture, T0 + hoursLater * HOUR_MS)).toMatchObject({
          active_runtime_ms: duration, remaining_runtime_ms: 12 * 60_000
        });
      }
    }
  );

  test("adds only the unabsorbed attempt charge to the terminal session checkpoint", async () => {
    const fixture = await createFixture("2026-09-16T100010Z-runtime-settled-resume");
    await new DelegationInteractionStore(fixture.root).writeSession({
      repo_id: REPO_ID, run_id: fixture.runId, provider: "codex_app_server",
      thread_id: "thread-1", turn_index: 1, last_consumed_reply_turn_index: 1,
      active_runtime_ms: 240_000, created_at: iso(T0 + 240_000)
    });
    await writeAttempt(fixture, {
      state: "settled", startedAt: iso(T0), updatedAt: iso(T0 + 516),
      runtimeActiveAt: iso(T0 + HOUR_MS), runtimeActiveMs: 0
    });
    await writeStatus(fixture, "canceled", iso(T0));
    expect((await readBudget(fixture, T0 + 5 * HOUR_MS)).active_runtime_ms).toBe(240_000);
    await accrue(fixture, T0 + HOUR_MS + 20_000, 660_000);
    await writeStatus(fixture, "completed", iso(T0));
    expect(await readBudget(fixture, T0 + 6 * HOUR_MS)).toMatchObject({
      active_runtime_ms: 260_000, remaining_runtime_ms: 640_000
    });
  });

  test("uses the run's completion for historical settled starts without a runtime anchor", async () => {
    const fixture = await createFixture("2026-09-16T100011Z-runtime-legacy");
    await writeAttempt(fixture, { state: "settled", startedAt: iso(T0), updatedAt: iso(T0 + 516) });
    const status = await writeStatus(fixture, "completed", iso(T0));
    await new DelegationRunStore(fixture.root).writeStatus({ ...status, completed_at: iso(T0 + 600_000) });
    expect((await readBudget(fixture, T0 + 24 * HOUR_MS)).active_runtime_ms).toBe(600_000);
  });

  test("ignores another provider's checkpoint and cap without hiding a matching terminal attempt", async () => {
    const fixture = await createFixture("2026-09-16T100012Z-runtime-provider", 2 * HOUR_MS);
    const attempt = await writeAttempt(fixture, {
      state: "settled", startedAt: iso(T0), updatedAt: iso(T0 + 516),
      runtimeActiveAt: iso(T0 + HOUR_MS), runtimeActiveMs: HOUR_MS
    });
    const status = await writeStatus(fixture, "completed", iso(T0));
    const session = await new DelegationInteractionStore(fixture.root).writeSession({
      repo_id: REPO_ID, run_id: fixture.runId, provider: "pi_rpc",
      thread_id: "private-thread", turn_index: 1, last_consumed_reply_turn_index: null,
      max_runtime_ms: 20_000, active_runtime_ms: 10_000, created_at: iso(T0)
    });
    const runtime = new AgentRunRuntimeReader(fixture.root);
    const record = await new DelegationRunStore(fixture.root).readRun(fixture.runId);
    const warnings: string[] = [];
    expect(await runtime.read(record, status, warnings)).toMatchObject({
      effective_max_runtime_ms: 2 * HOUR_MS, active_runtime_ms: HOUR_MS, remaining_runtime_ms: HOUR_MS
    });
    expect(warnings).toEqual(["AGENT_RUN_RUNTIME_INVALID"]);
    warnings.length = 0;
    await new DelegationInteractionStore(fixture.root).writeSession({ ...session, provider: "codex_app_server" });
    await new DelegationAttemptStore(fixture.root).write({ ...attempt, provider: "pi_rpc" });
    expect(await runtime.read(record, status, warnings)).toMatchObject({
      effective_max_runtime_ms: 20_000, active_runtime_ms: 10_000, remaining_runtime_ms: 10_000
    });
    expect(warnings).toEqual(["AGENT_RUN_RUNTIME_INVALID"]);
  });

  test("does not charge a parked interval and restarts the charge at the resume boundary", async () => {
    const fixture = await createFixture("2026-09-16T100006Z-runtime-park");
    await writeAttempt(fixture, {
      state: "in_flight",
      startedAt: iso(T0 - 120_000),
      runtimeActiveMs: 120_000,
      runtimeActiveAt: iso(T0)
    });
    await new DelegationInteractionStore(fixture.root).writeSession({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      provider: "codex_app_server",
      thread_id: "thread-1",
      turn_index: 1,
      max_runtime_ms: FIXTURE_RUNTIME_BUDGET_MS,
      active_runtime_ms: 120_000,
      last_consumed_reply_turn_index: null,
      created_at: iso(T0)
    });
    await writeStatus(fixture, "awaiting_input", iso(T0 - 120_000));

    const parked = await readBudget(fixture, T0 + 600_000);
    expect(parked.active_runtime_ms).toBe(120_000);

    const resumeAt = T0 + 600_000;
    await reanchorAttemptRuntime(new DelegationAttemptStore(fixture.root), REPO_ID, fixture.runId, {
      now: new Date(resumeAt)
    });
    await writeStatus(fixture, "running", iso(T0 - 120_000));

    const resumed = await readBudget(fixture, resumeAt + 5_000);
    expect(resumed.active_runtime_ms).toBe(245_000);
  });

  test("leaves the budget whole for a claimed run that was never attempted, then charges from the attempt anchor", async () => {
    const fixture = await createFixture("2026-09-16T100007Z-runtime-unstarted", 10_000);
    // Claiming is not upstream work and no attempt checkpoint exists yet, so no
    // interval is charged however long the run has been waiting: the whole
    // budget is still there, which is why an unstarted run can never report a
    // spent budget to a submission decision.
    await writeStatus(fixture, "claimed", iso(T0 - HOUR_MS));
    expect(await readBudget(fixture, T0)).toMatchObject({
      effective_max_runtime_ms: 10_000,
      active_runtime_ms: 0,
      remaining_runtime_ms: 10_000
    });
    const waited = await readBudget(fixture, T0 + HOUR_MS);
    expect(waited.active_runtime_ms).toBe(0);
    expect(waited.remaining_runtime_ms).toBe(10_000);

    // A running status without an attempt anchor charges nothing either: only
    // an anchored attempt interval accrues.
    await writeStatus(fixture, "running", iso(T0 - HOUR_MS));
    const unanchored = await readBudget(fixture, T0 + HOUR_MS);
    expect(unanchored.active_runtime_ms).toBe(0);
    expect(unanchored.remaining_runtime_ms).toBe(10_000);

    // The first in-flight attempt anchors the charge: the accumulated and the
    // remaining runtime follow the attempt from there, never the claim.
    await writeAttempt(fixture, {
      state: "in_flight",
      startedAt: iso(T0),
      runtimeActiveMs: 2_000,
      runtimeActiveAt: iso(T0)
    });
    const charged = await readBudget(fixture, T0 + 3_000);
    expect(charged.active_runtime_ms).toBe(5_000);
    expect(charged.remaining_runtime_ms).toBe(5_000);

    const accrued = await accrue(fixture, T0 + 3_000, 5_000);
    expect(accrued).toMatchObject({ runtime_active_ms: 5_000, runtime_active_at: iso(T0 + 3_000) });
    expect((await readBudget(fixture, T0 + 3_000)).active_runtime_ms).toBe(5_000);
  });
});

type Fixture = {
  root: string;
  runId: string;
  maxRuntimeMs: number;
};

async function createFixture(runId: string, maxRuntimeMs = FIXTURE_RUNTIME_BUDGET_MS): Promise<Fixture> {
  const tempRoot = await createTempDirectory("runtime-accounting-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  await writeQueuedV3Run(root, runId, { runner: "codex_app_server", max_runtime_ms: maxRuntimeMs });
  return { root, runId, maxRuntimeMs };
}

async function writeAttempt(
  fixture: Fixture,
  input: {
    state: "in_flight" | "settled";
    startedAt: string;
    runtimeActiveMs?: number;
    runtimeActiveAt?: string;
    updatedAt?: string;
  }
): Promise<AgentRunnerAttempt> {
  return new DelegationAttemptStore(fixture.root).write({
    repo_id: REPO_ID,
    run_id: fixture.runId,
    provider: "codex_app_server",
    operation: "start",
    turn_index: 0,
    state: input.state,
    started_at: input.startedAt,
    runtime_active_ms: input.runtimeActiveMs ?? 0,
    ...(input.runtimeActiveAt === undefined ? {} : { runtime_active_at: input.runtimeActiveAt }),
    ...(input.updatedAt === undefined ? {} : { updated_at: input.updatedAt })
  });
}

async function writeStatus(
  fixture: Fixture,
  status: AgentRunnerStatus["status"],
  startedAt: string
): Promise<AgentRunnerStatus> {
  return new DelegationRunStore(fixture.root).writeStatus({
    repo_id: REPO_ID,
    run_id: fixture.runId,
    runner: "codex_app_server",
    status,
    started_at: startedAt,
    ...runnerStatusBinding(fixture.runId, 3),
    result_found: false,
    validation: { status: "missing" },
    commit: { attempted: false, allowed: false, status: "skipped" }
  });
}

async function readBudget(fixture: Fixture, nowMs: number): Promise<DelegationRuntimeBudget> {
  const runs = new DelegationRunStore(fixture.root);
  const record = await runs.readRun(fixture.runId);
  const status = await runs.readStatus(fixture.runId);
  return new AgentRunRuntimeReader(fixture.root, { now: () => new Date(nowMs) })
    .read(record, status, []);
}

async function accrue(
  fixture: Fixture,
  nowMs: number,
  remainingMs: number
): Promise<AgentRunnerAttempt | undefined> {
  return accrueAttemptRuntime(new DelegationAttemptStore(fixture.root), REPO_ID, fixture.runId, {
    now: new Date(nowMs),
    remainingMs
  });
}

function iso(milliseconds: number): string {
  return new Date(milliseconds).toISOString();
}
