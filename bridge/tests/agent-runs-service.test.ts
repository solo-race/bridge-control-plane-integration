import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { DelegationAttemptStore as AgentRunnerAttemptStore } from "../src/delegation/attempt-store.js";
import { DelegationInteractionStore as AgentRunnerInteractionStore } from "../src/delegation/interaction-store.js";
import { DelegationRunStore as AgentRunnerRunStore } from "../src/delegation/run-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationFailureStore } from "../src/delegation/failure-store.js";
import { DelegationSupervisorStore as AgentRunnerSupervisorStore, type SupervisorPublishInput } from "../src/delegation/supervisor-store.js";
import { AgentRunsInputSchema, AgentRunsResultSchema } from "../src/contracts/agent-runs.contract.js";
import { RepoReaderError } from "../src/runtime/errors.js";
import { AgentReplyService } from "../src/services/agent-reply-service.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { CodexResultService } from "../src/services/codex-result-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";
import { runnerStatusBinding, writeHistoricalV3Run, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const RUN_A = "2026-07-13T090000Z-manual-task";
const RUN_B = "2026-07-13T100000Z-queued-task";
const RUN_C = "2026-07-13T110000Z-latest-task";

function supervisorInput(lastClaimedRunId: string | null = null): SupervisorPublishInput {
  const at = "2026-07-13T10:03:00.000Z";
  return {
    repo_id: "fixture",
    publisher_id: "agent-runs-test",
    runner: "codex_sdk",
    status: "ready",
    heartbeat_at: at,
    updated_at: at,
    last_scan_at: at,
    last_claimed_run_id: lastClaimedRunId,
    active_run_id: null,
    stale_after_ms: 30_000,
    upstream_status: "unknown",
    warnings: []
  };
}

describe("AgentRunsService", () => {
  test("lists the same last failure as detail and wakes both waits on a failure-only change", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, RUN_B, { runner: "codex_app_server" });
    const input = { repo_id: "fixture", run_id: RUN_B };
    const runs = new AgentRunsService(root, new PathSandbox(root), {
      sleep: async () => { throw new Error("Missed the failure revision"); }
    });
    const before = await runs.read({ repo_id: "fixture" });
    expect(before.runs?.[0]?.last_failure).toBeNull();
    const failure = {
      tool: "codex_get_operation_status", category: "upstream_error", upstream_code: "CODEX_BUSY",
      occurred_at: "2026-07-13T10:00:00.000Z", retry_count: 0
    } as const;
    const store = new DelegationFailureStore(root);
    await store.write({ ...input, provider: "codex_app_server", last_failure: failure });
    const detail = await runs.read({ ...input, wait_after_revision: 0 });
    expect(AgentRunsResultSchema.parse(detail).run?.last_failure).toEqual(failure);
    const list = await runs.read({ repo_id: "fixture", wait_after_revision: before.revision });
    expect(AgentRunsResultSchema.parse(list).runs?.[0]?.last_failure).toEqual(failure);
    expect(list.revision).not.toBe(before.revision);

    const retry = { ...failure, retry_count: 1, occurred_at: "2026-07-13T10:00:02.000Z" };
    await store.write({ ...input, provider: "codex_app_server", last_failure: retry });
    const changed = await runs.read({ ...input, wait_after_revision: detail.revision });
    expect(changed.run?.last_failure).toEqual(retry);
    expect(changed.revision).toBeGreaterThan(detail.revision!);
  });

  test("rejects mismatched, malformed or secret-bearing failure artifacts without hiding the run", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, RUN_B, {
      runner: "pi_rpc"
    });
    const input = { repo_id: "fixture", run_id: RUN_B };
    const path = join(root, ".chatgpt/codex-runs", RUN_B, "runner.failure.json");
    const failure = {
      tool: "codex_submit_task", category: "upstream_error", upstream_code: "CODEX_BUSY",
      occurred_at: "2026-07-13T10:00:00.000Z", retry_count: 0
    };
    const record = { ...input, provider: "pi_rpc", revision: 1, schema_version: 1, last_failure: failure };
    const secret = "AKIA" + "Z".repeat(16);
    for (const override of [
      { run_id: RUN_C }, { repo_id: "another" }, { provider: "codex_app_server" },
      { last_failure: { ...failure, upstream_code: secret } },
      { last_failure: { ...failure, tool: "/private/path" } },
      { last_failure: { ...failure, category: "/private/path" } },
      { last_failure: { ...failure, message: "/private/path" } }
    ]) {
      await writeFile(path, JSON.stringify({ ...record, ...override }));
      const result = await service(root).read(input);
      expect(result.run?.last_failure).toBeNull();
      expect(result.warnings).toContain("AGENT_RUN_FAILURE_INVALID");
      expect(JSON.stringify(result)).not.toContain(secret);
      expect(JSON.stringify(result)).not.toContain("/private/path");
    }
  });

  test("does not present an old running artifact as live without a Plane binding", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, RUN_B, { runner: "codex_app_server" });
    await new AgentRunnerRunStore(root).writeStatus({
      repo_id: "fixture", run_id: RUN_B, runner: "codex_app_server", status: "running",
      ...runnerStatusBinding(RUN_B, 3), result_found: false,
      validation: { status: "missing" },
      commit: { attempted: false, allowed: false, status: "skipped" }
    });
    expect((await service(root).read({ repo_id: "fixture", run_id: RUN_B })).run).toMatchObject({
      effective_status: "running", control_plane: { activity: "outcome_unknown" }
    });
  });

  test("a contradictory or untrusted completion is neither success nor an unclaimed task", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, RUN_B);
    const store = new AgentRunnerRunStore(root);
    const input = { repo_id: "fixture", run_id: RUN_B };
    const review = new CodexResultService(root);
    expect((await review.review(input)).status).toBe("queued");
    for (const [operation_status, trusted_terminal] of [["completed", false], ["failed", true], ["running", true]] as const) {
      await store.writeStatus({
        ...input, runner: "codex_app_server", status: "completed",
        ...runnerStatusBinding(RUN_B, 3), result_found: false,
        execution: {
          operation_status, trusted_terminal, outcome: "completed",
          process_exit_code: 0, session_result: null, evidence: null, tests: "passed",
          report: "success", report_truncated: false, git_diff: null, artifacts: []
        }
      });
      expect((await service(root).read(input)).run).toMatchObject({
        effective_status: "unknown", warnings: ["AGENT_RUN_STATUS_INVALID"]
      });
      expect(await review.review(input)).toMatchObject({
        status: "unknown", execution: null, warnings: ["AGENT_RUN_STATUS_INVALID"]
      });
    }
  });

  test("reports the assigned Codex thread name without exposing private thread ids", async () => {
    const fixture = await createRepoFixture();
    const threadName = "SQLite migration [2026-07-13 10:00:00Z]";
    await writeQueuedV3Run(fixture.root, RUN_B, { runner: "codex_app_server" });
    const state = new ControlPlaneStateStore(fixture.root);
    await state.create({
      provider: "codex_app_server",
      repo_id: "fixture", run_id: RUN_B, thread_name: threadName,
      operation_id: "operation-private", project_id: "project-private", last_external_status: "queued"
    });
    const queued = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });
    expect(queued.run?.thread_name).toBeUndefined();
    expect(queued.run?.control_plane_status).toBe("queued");
    await state.update("fixture", RUN_B, { last_external_status: "completed" });
    await new AgentRunnerRunStore(fixture.root).writeStatus({
      repo_id: "fixture", run_id: RUN_B, runner: "codex_app_server", status: "completed",
      ...runnerStatusBinding(RUN_B, 3), result_found: false,
      execution: {
        operation_status: "completed", trusted_terminal: true, outcome: "completed",
        process_exit_code: null, session_result: null, evidence: null, tests: "not_observed",
        report: null, report_truncated: false, git_diff: null, artifacts: []
      }
    });
    await writeQueuedV3Run(fixture.root, RUN_C, {
      runner: "codex_app_server", resume_from_run_id: RUN_B
    });
    await state.create({
      provider: "codex_app_server",
      repo_id: "fixture", run_id: RUN_C, resume_from_run_id: RUN_B,
      resume_thread_id: "private-resume-thread", thread_name: threadName,
      operation_id: "operation-continuation", project_id: "project-private", last_external_status: "queued"
    });
    const detail = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_C });
    expect(detail.run?.thread_name).toBe(threadName);
    expect(detail.run?.runner.resume_from_run_id).toBe(RUN_B);
    const list = await service(fixture.root).read({ repo_id: "fixture" });
    expect(list.runs?.filter(run => [RUN_B, RUN_C].includes(run.run_id)).map(run => run.thread_name)).toEqual([threadName, threadName]);
    expect(list.runs?.find(({ run_id }) => run_id === RUN_B)?.control_plane_status).toBe("completed");
    expect(JSON.stringify(list)).not.toContain("private-resume-thread");
    expect(JSON.stringify(detail)).not.toContain("private-resume-thread");
  });

  test("retains a historical status without rejudging it from later observations", async () => {
    const fixture = await createRepoFixture();
    await writeHistoricalV3Run(fixture.root, RUN_B, "codex_app_server");
    await new AgentRunnerRunStore(fixture.root).writeStatus({
      repo_id: "fixture",
      run_id: RUN_B,
      runner: "codex_app_server",
      status: "blocked_verification",
      started_at: "2026-07-13T10:00:00.000Z",
      completed_at: "2026-07-13T10:01:00.000Z",
      ...runnerStatusBinding(RUN_B, 3),
      result_found: false,
      head_before: "head",
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: []
    });
    const state = new ControlPlaneStateStore(fixture.root);
    await state.create({
      provider: "codex_app_server",
      repo_id: "fixture",
      run_id: RUN_B,
      operation_id: "private-operation-id",
      project_id: "private-project-id",
      last_external_status: "running"
    });
    const before = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });
    await state.update("fixture", RUN_B, { last_external_status: "completed" });
    const result = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(AgentRunsResultSchema.parse(result).run).toMatchObject({
      effective_status: "blocked_verification",
      control_plane_status: "completed"
    });
    expect(result.revision).toBe(before.revision);
    expect(result.run?.thread_name).toBeUndefined();
    expect(JSON.stringify(result)).not.toMatch(/private-operation-id|private-project-id/);
  });

  test("returns an empty bounded list when no runs exist", async () => {
    const fixture = await createRepoFixture();

    const result = await service(fixture.root).read({ repo_id: "fixture" });

    expect(result).toEqual({
      ok: true,
      repo_id: "fixture",
      mode: "list",
      runs: [],
      matched_count: 0,
      returned_count: 0,
      truncated: false,
      revision: 0,
      next_tool_payloads: {},
      warnings: []
    });
    expect(() => AgentRunsResultSchema.parse(result)).not.toThrow();
  });

  test("returns the supervisor-bound list revision even before a runs directory exists", async () => {
    const fixture = await createRepoFixture();
    await new AgentRunnerSupervisorStore(fixture.root).publish(supervisorInput());

    const result = await service(fixture.root).read({ repo_id: "fixture" });

    expect(result.revision).not.toBe(0);
    expect(result.supervisor?.revision).toBe(1);
  });

  test.each(["link", "dangling link", "file"])("rejects a runs-root %s before listing, waiting, or reading detail", async (kind) => {
    const { root } = await createRepoFixture();
    await mkdir(join(root, ".chatgpt"));
    const path = join(root, ".chatgpt", "codex-runs");
    if (kind === "file") await writeFile(path, "not a directory");
    else await symlink(join(root, kind === "link" ? "src" : "absent"), path, "dir");
    const runs = new AgentRunsService(root, new PathSandbox(root), {
      sleep: async () => { throw new Error("unsafe roots must not be polled"); }
    });
    for (const input of [{}, { run_id: RUN_A }, { wait_after_revision: 0 }, { run_id: RUN_A, wait_after_revision: 0 }]) {
      await expect(runs.read({ repo_id: "fixture", ...input })).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    }
  });

  test("projects the durable admission block as bounded run ids", async () => {
    const fixture = await createRepoFixture();
    const blockedRunId = "2026-07-13T100400Z-blocked-admission";
    const supervisor = new AgentRunnerSupervisorStore(fixture.root);
    await supervisor.publish(supervisorInput());
    await supervisor.addAdmissionBlock(blockedRunId);

    const result = await service(fixture.root).read({ repo_id: "fixture" });

    // The public projection carries the block as run ids only: the supervisor
    // view is what tells an operator which run holds the repository closed.
    expect(result.supervisor?.blocked_run_ids).toEqual([blockedRunId]);
  });

  test("paginates newest-first with an opaque stable cursor", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "manual" });
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeRun(fixture.root, RUN_C, { mode: "manual" });

    const first = await service(fixture.root).read({ repo_id: "fixture", page_size: 2 });
    const second = await service(fixture.root).read({ repo_id: "fixture", page_size: 2, cursor: first.next_cursor });

    expect(first.runs?.map((run) => run.run_id)).toEqual([RUN_C, RUN_B]);
    expect(first).toMatchObject({ matched_count: 3, returned_count: 2, truncated: true });
    expect(first.next_cursor).toEqual(expect.any(String));
    expect(first.next_cursor).not.toContain(RUN_B);
    expect(second.runs?.map((run) => run.run_id)).toEqual([RUN_A]);
    expect(second).toMatchObject({ matched_count: 3, returned_count: 1, truncated: false });
    await expect(service(fixture.root).read({
      repo_id: "fixture",
      statuses: ["manual"],
      cursor: first.next_cursor
    })).rejects.toMatchObject({ code: "VALIDATION_ERROR" } satisfies Partial<RepoReaderError>);
  });

  test("distinguishes manual and queued missing-status runs and filters them", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "manual" });
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "opencode_sdk" });

    const all = await service(fixture.root).read({ repo_id: "fixture" });
    const queued = await service(fixture.root).read({ repo_id: "fixture", statuses: ["queued"] });

    expect(all.runs?.map((run) => [run.run_id, run.effective_status])).toEqual([
      [RUN_B, "queued"],
      [RUN_A, "manual"]
    ]);
    expect(all.runs?.find((run) => run.run_id === RUN_A)?.runtime).toBeUndefined();
    expect(all.runs?.find((run) => run.run_id === RUN_B)?.runtime).toMatchObject({
      effective_max_runtime_ms: null,
      active_runtime_ms: 0,
      remaining_runtime_ms: null
    });
    expect(queued.runs?.map((run) => run.run_id)).toEqual([RUN_B]);
  });

  test("uses the smaller persisted runtime budget while charging the active turn", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, {
      mode: "queued",
      requested_runner: "codex_sdk",
      max_runtime_ms: 30_000
    });
    const now = () => new Date("2026-07-13T10:00:10.000Z");
    await new AgentRunnerRunStore(fixture.root, { now }).writeStatus({
      repo_id: "fixture",
      run_id: RUN_B,
      runner: "codex_sdk",
      status: "running",
      started_at: "2026-07-13T10:00:00.000Z",
      ...runnerStatusBinding(RUN_B, 1),
      result_found: false,
      head_before: "head",
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: []
    });
    await new AgentRunnerInteractionStore(fixture.root, now).writeSession({
      repo_id: "fixture",
      run_id: RUN_B,
      provider: "codex_sdk",
      thread_id: "private-thread",
      turn_index: 1,
      max_runtime_ms: 20_000,
      active_runtime_ms: 5_000,
      last_consumed_reply_turn_index: null,
      created_at: "2026-07-13T10:00:00.000Z"
    });
    await new AgentRunnerAttemptStore(fixture.root, now).write({
      repo_id: "fixture",
      run_id: RUN_B,
      provider: "codex_sdk",
      operation: "resume",
      turn_index: 1,
      state: "in_flight",
      started_at: "2026-07-13T10:00:00.000Z"
    });

    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root), { now })
      .read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run?.runtime).toEqual({
      requested_max_runtime_ms: 30_000,
      effective_max_runtime_ms: 20_000,
      active_runtime_ms: 15_000,
      remaining_runtime_ms: 5_000
    });
    expect(JSON.stringify(result)).not.toContain("private-thread");
  });

  test("counts a settled failed first turn when no provider session was created", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, {
      mode: "queued",
      requested_runner: "codex_sdk",
      max_runtime_ms: 30_000
    });
    const now = () => new Date("2026-07-13T10:00:10.000Z");
    await new AgentRunnerRunStore(fixture.root, { now }).writeStatus({
      repo_id: "fixture",
      run_id: RUN_B,
      runner: "codex_sdk",
      status: "timed_out",
      started_at: "2026-07-13T10:00:00.000Z",
      completed_at: "2026-07-13T10:00:10.000Z",
      ...runnerStatusBinding(RUN_B, 1),
      result_found: false,
      head_before: "head",
      changed_paths: [],
      validation: { status: "missing", profile: null, artifact_path: null },
      commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
      warnings: ["RUNNER_TIMEOUT"]
    });
    await new AgentRunnerAttemptStore(fixture.root, now).write({
      repo_id: "fixture",
      run_id: RUN_B,
      provider: "codex_sdk",
      operation: "start",
      turn_index: 0,
      state: "settled",
      started_at: "2026-07-13T10:00:00.000Z"
    });

    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root), { now })
      .read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run?.runtime).toMatchObject({
      effective_max_runtime_ms: 30_000,
      active_runtime_ms: 10_000,
      remaining_runtime_ms: 20_000
    });
  });

  test("preserves an explicit budget above the former default", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, {
      mode: "queued",
      requested_runner: "codex_sdk",
      max_runtime_ms: 1_800_000
    });

    const result = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run?.runtime).toEqual({
      requested_max_runtime_ms: 1_800_000,
      effective_max_runtime_ms: 1_800_000,
      active_runtime_ms: 0,
      remaining_runtime_ms: 1_800_000
    });
  });

  test("reads selected detail with cursor-paged redacted events", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    const store = new AgentRunnerRunStore(fixture.root);
    await store.appendEvent({ repo_id: "fixture", run_id: RUN_B, event_type: "queued", summary: "Queued." });
    const paths = runArtifactPaths(RUN_B);
    await writeFile(join(fixture.root, paths.events), `${JSON.stringify({
      schema_version: 1,
      repo_id: "fixture",
      run_id: RUN_B,
      event_type: "adapter_event",
      timestamp: "2026-07-13T10:01:00.000Z",
      summary: "OPENAI_API_KEY=sk-realSecretValue123 at /Users/example/project"
    })}\n`, { flag: "a" });

    const first = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B, max_events: 1 });
    const second = await service(fixture.root).read({
      repo_id: "fixture",
      run_id: RUN_B,
      max_events: 1,
      events_after: first.run?.event_page.next_cursor
    });

    expect(first).not.toHaveProperty("drift_summary");
    expect(second).not.toHaveProperty("drift_summary");
    expect(first.run?.events.map((event) => event.event_type)).toEqual(["queued"]);
    expect(first.run?.event_page).toMatchObject({ returned_count: 1, truncated: true });
    expect(second.run?.events[0]?.summary).toContain("[REDACTED_SECRET]");
    expect(second.run?.events[0]?.summary).toContain("[REDACTED_PATH]");
    expect(JSON.stringify(second)).not.toContain("sk-realSecretValue123");
    expect(second.run?.event_page.truncated).toBe(false);
  });

  test("skips malformed runs, status, and events without losing valid runs", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "manual" });
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeFile(join(fixture.root, runArtifactPaths(RUN_A).manifest), "{ malformed\n");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_B).status), "{ malformed\n");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_B).events), "{ malformed\n");

    const list = await service(fixture.root).read({ repo_id: "fixture" });
    const detail = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(list.runs?.map((run) => run.run_id)).toEqual([RUN_B]);
    expect(list.warnings).toContain(`AGENT_RUN_INVALID:${RUN_A}`);
    expect(list.runs?.[0]?.warnings).toContain("AGENT_RUN_STATUS_INVALID");
    expect(detail.run?.events).toEqual([]);
    expect(detail.warnings).toContain("AGENT_RUN_EVENT_INVALID");
  });

  test("does not mask unexpected status-reader failures as invalid artifacts in list or detail", async () => {
    const { root } = await createRepoFixture();
    await writeRun(root, RUN_A, { mode: "manual" });
    const bug = new TypeError("unexpected reader failure");
    const status = vi.spyOn(AgentRunnerRunStore.prototype, "readStatus").mockRejectedValue(bug);
    onTestFinished(() => status.mockRestore());

    await expect(service(root).read({ repo_id: "fixture", run_id: RUN_A })).rejects.toBe(bug);
    await expect(service(root).read({ repo_id: "fixture" })).rejects.toBe(bug);
  });

  test("does not substitute a runtime budget when the attempt reader throws unexpectedly", async () => {
    const { root } = await createRepoFixture();
    await writeQueuedV3Run(root, RUN_B);
    const bug = new TypeError("unexpected attempt failure");
    const attempt = vi.spyOn(AgentRunnerAttemptStore.prototype, "read").mockRejectedValueOnce(bug);
    onTestFinished(() => attempt.mockRestore());

    await expect(service(root).read({ repo_id: "fixture", run_id: RUN_B })).rejects.toBe(bug);
  });

  test("retains legacy runner metadata and warns about a missing pending interaction", async () => {
    const { root } = await createRepoFixture();
    const runner = { mode: "queued", requested_runner: "codex_sdk", auto_start: false, commit_after_green: true } as const;
    await writeRun(root, RUN_B, runner);
    await writeStatus(root, RUN_B, "fixture", "awaiting_input");

    const detail = await service(root).read({ repo_id: "fixture", run_id: RUN_B });
    expect(detail.run?.runner).toEqual(runner);
    expect(detail.run?.interaction).toBeUndefined();
    expect(detail.warnings).toContain("AGENT_RUN_INTERACTION_INVALID");
  });

  test("does not attribute another provider's runtime, cap or pending prompt to the run", async () => {
    const { root } = await createRepoFixture();
    const turn = { repo_id: "fixture", run_id: RUN_B, turn_index: 1 };
    await writeRun(root, RUN_B, { mode: "queued", requested_runner: "codex_sdk", max_runtime_ms: 30_000 });
    await writeStatus(root, RUN_B, "fixture", "awaiting_input");
    const store = new AgentRunnerInteractionStore(root);
    await store.writeSession({
      ...turn, provider: "pi_rpc", thread_id: "foreign", last_consumed_reply_turn_index: null,
      active_runtime_ms: 5_000, max_runtime_ms: 10_000, created_at: "2026-07-13T10:00:00.000Z"
    });
    await store.writeQuestion({ ...turn, questions: [{ question_id: "q-1", prompt: "Foreign prompt?" }] });
    const detail = await service(root).read({ repo_id: "fixture", run_id: RUN_B });
    expect(detail.run?.runtime).toMatchObject({ active_runtime_ms: 0, effective_max_runtime_ms: 30_000 });
    expect(detail.run?.interaction).toBeUndefined();
    expect(detail.next_tool_payloads.repo_write_agent_reply).toBeUndefined();
    expect(detail.warnings).toEqual(expect.arrayContaining(["AGENT_RUN_RUNTIME_INVALID", "AGENT_RUN_INTERACTION_INVALID"]));
    expect(JSON.stringify(detail)).not.toContain("Foreign prompt?");
  });

  test("never trusts mismatched status or event identities", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(fixture.root, RUN_B, "other-repo", "completed");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_B).events), `${JSON.stringify({
      schema_version: 1,
      repo_id: "other-repo",
      run_id: RUN_B,
      event_type: "completed",
      timestamp: "2026-07-13T10:03:00.000Z"
    })}\n`);

    const result = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run?.effective_status).toBe("queued");
    expect(result.run?.status).toBeUndefined();
    expect(result.run?.warnings).toContain("AGENT_RUN_STATUS_ID_MISMATCH");
    expect(result.run?.events).toEqual([]);
    expect(result.run?.warnings).toContain("AGENT_RUN_EVENT_ID_MISMATCH");
  });

  test("skips events with malicious non-ISO timestamps without returning their contents", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    const secret = "sk-maliciousTimestampSecret123";
    await writeFile(join(fixture.root, runArtifactPaths(RUN_B).events), `${JSON.stringify({
      schema_version: 1,
      repo_id: "fixture",
      run_id: RUN_B,
      event_type: "adapter_event",
      timestamp: `2026-07-13T10:03:00.000Z OPENAI_API_KEY=${secret}`,
      summary: "untrusted event"
    })}\n`);

    const result = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run?.events).toEqual([]);
    expect(result.warnings).toContain("AGENT_RUN_EVENT_INVALID");
    expect(JSON.stringify(result)).not.toContain(secret);
  });

  test("skips manifests bound to another repository and rejects selected detail", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "manual" });
    const path = join(fixture.root, runArtifactPaths(RUN_A).manifest);
    const manifest = JSON.parse(await readFile(path, "utf8")) as Record<string, unknown>;
    manifest.repo_id = "other-repo";
    await writeFile(path, `${JSON.stringify(manifest, null, 2)}\n`);

    const list = await service(fixture.root).read({ repo_id: "fixture" });

    expect(list.runs).toEqual([]);
    expect(list.warnings).toContain(`AGENT_RUN_INVALID:${RUN_A}`);
    await expect(service(fixture.root).read({ repo_id: "fixture", run_id: RUN_A })).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  test("uses trusted status and returns a review payload when a result exists", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(fixture.root, RUN_B, "fixture", "completed");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_B).resultJson), "{}\n");

    const result = await service(fixture.root).read({ repo_id: "fixture", run_id: RUN_B });

    expect(result.run).toMatchObject({
      effective_status: "completed",
      result_presence: { legacy_result_md: false, result_json: true, reviewable: true },
      status: { status: "completed", repo_id: "fixture", run_id: RUN_B }
    });
    expect(result.next_tool_payloads.repo_codex_review).toEqual({ repo_id: "fixture", run_id: RUN_B });
  });

  test("reports invalid status instead of waiting on a fabricated revision", async () => {
    const { root } = await createRepoFixture();
    await writeRun(root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeFile(join(root, runArtifactPaths(RUN_B).status), "{ malformed");
    const runs = new AgentRunsService(root, new PathSandbox(root), {
      sleep: async () => { throw new Error("invalid status should not enter the wait loop"); }
    });
    await expect(runs.read({ repo_id: "fixture", run_id: RUN_B, wait_after_revision: 0 }))
      .rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  });

  test("uses the selected run revision for detail waits and responses", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(fixture.root, RUN_B, "fixture", "completed", 7);
    await new AgentRunnerSupervisorStore(fixture.root).publish(supervisorInput(RUN_B));

    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root), {
      sleep: async () => { throw new Error("wait should not be entered"); }
    }).read({ repo_id: "fixture", run_id: RUN_B, wait_after_revision: 6, wait_timeout_ms: 30_000 });

    expect(result.revision).toBe(7);
    expect(result.supervisor?.revision).toBe(1);
  });

  test("returns a stable opaque list revision that changes with run state", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(fixture.root, RUN_B, "fixture", "completed", 4);

    const first = await service(fixture.root).read({ repo_id: "fixture" });
    const unchanged = await service(fixture.root).read({ repo_id: "fixture" });
    await writeStatus(fixture.root, RUN_B, "fixture", "completed", 5);
    const changed = await service(fixture.root).read({ repo_id: "fixture" });

    expect(first.revision).toEqual(expect.any(Number));
    expect(unchanged.revision).toBe(first.revision);
    expect(changed.revision).not.toBe(first.revision);
  });

  test("wakes list waits when a run changes below an independent supervisor revision", async () => {
    const fixture = await createRepoFixture();
    // The changed run is outside both the first page and the first revision batch.
    await Promise.all(Array.from({ length: 33 }, (_, index) =>
      writeRun(fixture.root, `${RUN_C}-${index}`, { mode: "manual" })));
    await writeRun(fixture.root, RUN_B, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(fixture.root, RUN_B, "fixture", "completed", 1);
    const supervisor = new AgentRunnerSupervisorStore(fixture.root);
    for (let revision = 0; revision < 5; revision += 1) {
      await supervisor.publish(supervisorInput(RUN_B));
    }
    const initial = await service(fixture.root).read({ repo_id: "fixture" });
    const initialRevision = initial.revision!;
    let updated = false;
    const result = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root), {
      sleep: async () => {
        if (updated) return;
        updated = true;
        await writeStatus(fixture.root, RUN_B, "fixture", "completed", 2);
      }
    }).read({ repo_id: "fixture", wait_after_revision: initialRevision, wait_timeout_ms: 1_000 });

    expect(updated).toBe(true);
    expect(result.revision).not.toBe(initialRevision);
    expect(result.supervisor?.revision).toBe(5);
  });

  test("prefers the latest terminal reviewable run for list review payload", async () => {
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "queued", requested_runner: "codex_sdk" });
    await writeRun(fixture.root, RUN_C, { mode: "manual" });
    await writeStatus(fixture.root, RUN_A, "fixture", "completed");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_A).resultMd), "done\n");
    await writeFile(join(fixture.root, runArtifactPaths(RUN_C).resultMd), "manual result\n");

    const result = await service(fixture.root).read({ repo_id: "fixture" });

    expect(result.next_tool_payloads.repo_codex_review).toEqual({ repo_id: "fixture", run_id: RUN_A });
  });

  test("rejects unsafe ids and selected malformed artifacts deliberately", async () => {
    expect(() => AgentRunsInputSchema.parse({ repo_id: "fixture", run_id: "../escape" })).toThrow();
    expect(() => AgentRunsInputSchema.parse({ repo_id: "fixture", max_events: 2 })).toThrow();
    const fixture = await createRepoFixture();
    await writeRun(fixture.root, RUN_A, { mode: "manual" });
    await writeFile(join(fixture.root, runArtifactPaths(RUN_A).manifest), "[]\n");

    await expect(service(fixture.root).read({ repo_id: "fixture", run_id: RUN_A })).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    } satisfies Partial<RepoReaderError>);
  });

  test.each([".chatgpt", ".chatgpt/codex-runs"])("rejects a redirected %s before writing a private reply", async (path) => {
    const { root } = await createRepoFixture();
    const target = join(root, "src");
    await writeRun(target, RUN_A, { mode: "queued", requested_runner: "codex_sdk" });
    await writeStatus(target, RUN_A, "fixture", "awaiting_input");
    const store = new AgentRunnerInteractionStore(target);
    const turn = { repo_id: "fixture", run_id: RUN_A, turn_index: 1 };
    await store.writeSession({
      ...turn, provider: "codex_sdk", thread_id: "thread", last_consumed_reply_turn_index: null,
      created_at: "2026-07-13T10:00:00.000Z"
    });
    const question = await store.writeQuestion({ ...turn, questions: [{ question_id: "q-1", prompt: "Ready?" }] });
    if (path !== ".chatgpt") await mkdir(join(root, ".chatgpt"));
    await symlink(join(target, path), join(root, path), "dir");

    await expect(new AgentReplyService(root, new PathSandbox(root)).write({
      ...turn, expected_question_sha256: question.sha256, answers: [{ question_id: "q-1", answer: "Yes" }]
    })).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    expect(await store.readReply("fixture", RUN_A, 1)).toBeUndefined();
  });

  test("reply distinguishes a missing status from an unsafe status", async () => {
    const { root } = await createRepoFixture();
    await writeRun(root, RUN_A, { mode: "queued", requested_runner: "codex_sdk" });
    const replies = new AgentReplyService(root, new PathSandbox(root));
    const input = {
      repo_id: "fixture", run_id: RUN_A, turn_index: 1,
      expected_question_sha256: "a".repeat(64), answers: [{ question_id: "q-choice", answer: "Yes" }]
    };

    await expect(replies.write(input)).rejects.toMatchObject({ code: "RUNNER_REPLY_STALE" });

    const paths = runArtifactPaths(RUN_A);
    await symlink(join(root, paths.manifest), join(root, paths.status));

    await expect(replies.write(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  });

  test("ignores symlink run entries", async () => {
    const fixture = await createRepoFixture();
    const outside = join(fixture.root, "outside-run");
    await mkdir(outside);
    await mkdir(join(fixture.root, ".chatgpt", "codex-runs"), { recursive: true });
    const paths = runArtifactPaths(RUN_A);
    await writeFile(join(outside, "PROMPT.md"), "# Symlink prompt\n");
    await writeFile(join(outside, "run.json"), `${JSON.stringify({
      schema_version: 1,
      repo_id: "fixture",
      run_id: RUN_A,
      title: "Symlink run",
      prompt_path: paths.prompt,
      result_path: paths.resultMd,
      created_at: "2026-07-13T09:00:00.000Z",
      runner: { mode: "manual" }
    })}\n`);
    await symlink(outside, join(fixture.root, ".chatgpt", "codex-runs", RUN_A));

    const result = await service(fixture.root).read({ repo_id: "fixture" });

    expect(result.runs).toEqual([]);
    await expect(service(fixture.root).read({ repo_id: "fixture", run_id: RUN_A })).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    } satisfies Partial<RepoReaderError>);
  });
});

function service(root: string): AgentRunsService {
  return new AgentRunsService(root, new PathSandbox(root));
}

async function writeRun(
  root: string,
  runId: string,
  runner: { mode: "manual" } | {
    mode: "queued";
    requested_runner: "codex_sdk" | "opencode_sdk";
    max_runtime_ms?: number;
  }
): Promise<void> {
  const paths = runArtifactPaths(runId);
  await mkdir(join(root, paths.dir), { recursive: true });
  await writeFile(join(root, paths.prompt), "# Prompt\n");
  await writeFile(join(root, paths.manifest), `${JSON.stringify({
    schema_version: 1,
    repo_id: "fixture",
    run_id: runId,
    title: `Task ${runId}`,
    prompt_path: paths.prompt,
    result_path: paths.resultMd,
    result_json_path: paths.resultJson,
    created_at: `${runId.slice(0, 10)}T${runId.slice(11, 17)}Z`,
    runner
  }, null, 2)}\n`);
}

async function writeStatus(root: string, runId: string, repoId: string, status: "completed" | "awaiting_input", revision = 0): Promise<void> {
  const paths = runArtifactPaths(runId);
  await writeFile(join(root, paths.status), `${JSON.stringify({
    schema_version: 1,
    repo_id: repoId,
    run_id: runId,
    runner: "codex_sdk",
    status,
    revision,
    started_at: "2026-07-13T10:00:00.000Z",
    updated_at: "2026-07-13T10:03:00.000Z",
    completed_at: "2026-07-13T10:03:00.000Z",
    prompt_path: paths.prompt,
    result_path: paths.resultMd,
    result_found: true,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing", profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
    warnings: []
  }, null, 2)}\n`);
}

function runArtifactPaths(runId: string) {
  const dir = `.chatgpt/codex-runs/${runId}`;
  return {
    dir,
    prompt: `${dir}/PROMPT.md`,
    manifest: `${dir}/run.json`,
    resultMd: `${dir}/RESULT.md`,
    resultJson: `${dir}/RESULT.json`,
    status: `${dir}/runner.status.json`,
    events: `${dir}/runner.events.jsonl`
  };
}
