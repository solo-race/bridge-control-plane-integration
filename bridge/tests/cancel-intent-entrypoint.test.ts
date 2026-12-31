import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { AgentRunnerLockSchema, type AgentRunnerStatus } from "../src/delegation/artifact-contracts.js";
import { CancelIntentStore, cancelIntentPath, type CancelIntentReason } from "../src/delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { DelegationSupervisorStore } from "../src/delegation/supervisor-store.js";
import { runCodexCancelCli } from "../src/cli/run-codex-cancel.js";
import { CodexCancelInputSchema, CodexCancelResultSchema } from "../src/contracts/codex-cancel.contract.js";
import { cancelCodexRun } from "../src/runner/cancel-codex-run.js";
import { RootRegistry } from "../src/services/root-registry.js";
import type { WritePolicyConfig } from "../src/services/write-policy.js";
import { createFakeControlPlane, type FakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { runnerStatusBinding, writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const RUN_ID = "2026-09-16T090000Z-cancel-entrypoint";
const REPO_ID = "fixture";
const tempRoots: string[] = [];

type CancelFixture = {
  tempRoot: string;
  root: string;
  configPath: string;
  controlPlane: FakeControlPlane;
};

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("cancel intent store", () => {
  test("records the first stop request with the injected clock", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:00.000Z"));

    const record = await store.requestCancel({ repoId: REPO_ID, runId: RUN_ID, reason: "cancel_requested" });

    expect(record).toEqual({
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: RUN_ID,
      state: "requested",
      reason: "cancel_requested",
      requested_at: "2026-09-16T10:00:00.000Z",
      updated_at: "2026-09-16T10:00:00.000Z",
      operation_id: null,
      command_id: null,
      // A new request has not been delivered yet.
      interrupt_attempts: 0,
      acknowledged_at: null
    });
    expect(cancelIntentPath(RUN_ID)).toBe(`.chatgpt/codex-runs/${RUN_ID}/runner.cancel.json`);
    expect(await store.read(REPO_ID, RUN_ID)).toEqual(record);
    expect(await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID)).toEqual(record);
  });

  test("keeps the first request and ignores later ones", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    const first = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:00.000Z"));
    const later = new CancelIntentStore(fixture.root, () => new Date("2026-09-17T11:30:00.000Z"));

    const created = await first.requestCancel({
      repoId: REPO_ID,
      runId: RUN_ID,
      reason: "cancel_requested",
      operationId: "operation-first"
    });
    const bytesAfterFirst = await readFile(artifactPath, "utf8");

    const repeated = await later.requestCancel({
      repoId: REPO_ID,
      runId: RUN_ID,
      reason: "runtime_budget_exhausted",
      operationId: "operation-later"
    });

    expect(repeated).toEqual(created);
    expect(repeated.requested_at).toBe("2026-09-16T10:00:00.000Z");
    expect(repeated.reason).toBe("cancel_requested");
    expect(repeated.operation_id).toBe("operation-first");
    expect(await readFile(artifactPath, "utf8")).toBe(bytesAfterFirst);
  });

  test("rejects malformed, foreign, and oversized artifacts", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:00.000Z"));
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    const valid = {
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: RUN_ID,
      state: "requested",
      reason: "cancel_requested",
      requested_at: "2026-09-16T10:00:00.000Z",
      updated_at: "2026-09-16T10:00:00.000Z",
      operation_id: null,
      command_id: null
    };

    for (const [name, artifact] of [
      ["unknown key", { ...valid, diagnostic: "free text" }],
      ["unknown state", { ...valid, state: "stopped" }],
      ["unknown reason", { ...valid, reason: "user asked nicely" }],
      ["missing command identity", { ...valid, command_id: undefined }],
      ["backwards timestamps", { ...valid, updated_at: "2026-09-15T10:00:00.000Z" }],
      ["foreign repository", { ...valid, repo_id: "other-repo" }],
      ["foreign run", { ...valid, run_id: "2026-09-16T090000Z-other-run" }]
    ] as Array<[string, Record<string, unknown>]>) {
      await writeFile(artifactPath, `${JSON.stringify(artifact)}\n`, "utf8");
      await expect(store.read(REPO_ID, RUN_ID), name).rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
      await expect(
        store.requestCancel({ repoId: REPO_ID, runId: RUN_ID, reason: "cancel_requested" }),
        name
      ).rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
    }

    await writeFile(artifactPath, "not json\n", "utf8");
    await expect(store.read(REPO_ID, RUN_ID)).rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });

    await writeFile(artifactPath, `${JSON.stringify({ ...valid, command_id: "x".repeat(17 * 1024) })}\n`, "utf8");
    await expect(store.read(REPO_ID, RUN_ID)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    await expect(
      store.requestCancel({ repoId: REPO_ID, runId: RUN_ID, reason: "cancel_requested" })
    ).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  });

  test("rejects a reason or operation identity outside the recorded vocabulary", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:00.000Z"));

    await expect(store.requestCancel({
      repoId: REPO_ID,
      runId: RUN_ID,
      reason: "stop the worker now" as CancelIntentReason
    })).rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
    await expect(store.requestCancel({
      repoId: REPO_ID,
      runId: RUN_ID,
      reason: "cancel_requested",
      operationId: "operation\ninjected"
    })).rejects.toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });

    expect(await store.read(REPO_ID, RUN_ID)).toBeUndefined();
  });
});

describe("cancel intent transitions", () => {
  async function recordRequest(
    fixture: CancelFixture,
    reason: CancelIntentReason = "cancel_requested",
    operationId: string | null = "operation-bound"
  ) {
    return await new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:00.000Z")).requestCancel({
      repoId: REPO_ID,
      runId: RUN_ID,
      reason,
      operationId
    });
  }

  test("charges attempts and records the acknowledgement without rewriting the request", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const requested = await recordRequest(fixture);
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:01.000Z"));

    const first = await store.recordInterruptAttempt(REPO_ID, RUN_ID);
    const second = await store.recordInterruptAttempt(REPO_ID, RUN_ID);

    expect(first).toMatchObject({
      state: "requested",
      interrupt_attempts: 1,
      updated_at: "2026-09-16T10:00:01.000Z",
      command_id: null,
      acknowledged_at: null
    });
    expect(second.interrupt_attempts).toBe(2);
    for (const record of [first, second]) {
      expect(record).toMatchObject({
        requested_at: requested.requested_at,
        reason: "cancel_requested",
        operation_id: "operation-bound"
      });
    }

    const acknowledged = await store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd-interrupt-1" });

    expect(acknowledged).toMatchObject({
      state: "acked",
      command_id: "cmd-interrupt-1",
      acknowledged_at: "2026-09-16T10:00:01.000Z",
      updated_at: "2026-09-16T10:00:01.000Z",
      interrupt_attempts: 2,
      requested_at: requested.requested_at,
      reason: "cancel_requested",
      operation_id: "operation-bound"
    });
  });

  test("treats an acknowledged intent as terminal for transport", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    await recordRequest(fixture);
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:01.000Z"));
    const acknowledged = await store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd-interrupt-1" });
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    const bytes = await readFile(artifactPath, "utf8");
    const later = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T11:00:00.000Z"));

    expect(await later.recordInterruptAttempt(REPO_ID, RUN_ID)).toEqual(acknowledged);
    expect(await later.markUnresolved(REPO_ID, RUN_ID)).toEqual(acknowledged);
    expect(await later.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd-interrupt-2" })).toEqual(acknowledged);
    expect(await readFile(artifactPath, "utf8")).toBe(bytes);
  });

  test("marks an unresolved intent and refuses every later transition", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const requested = await recordRequest(fixture, "runtime_budget_exhausted");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:02.000Z"));
    await store.recordInterruptAttempt(REPO_ID, RUN_ID);

    const unresolved = await store.markUnresolved(REPO_ID, RUN_ID);

    expect(unresolved).toMatchObject({
      state: "unresolved",
      interrupt_attempts: 1,
      reason: "runtime_budget_exhausted",
      requested_at: requested.requested_at,
      operation_id: "operation-bound",
      command_id: null,
      acknowledged_at: null,
      updated_at: "2026-09-16T10:00:02.000Z"
    });
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    const bytes = await readFile(artifactPath, "utf8");
    expect(await store.recordInterruptAttempt(REPO_ID, RUN_ID)).toEqual(unresolved);
    expect(await store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd-interrupt-1" })).toEqual(unresolved);
    expect(await readFile(artifactPath, "utf8")).toBe(bytes);
  });

  test("keeps updated_at monotonic when the injected clock moves backwards", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    await recordRequest(fixture);
    const rewound = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T09:00:00.000Z"));

    const attempted = await rewound.recordInterruptAttempt(REPO_ID, RUN_ID);

    expect(attempted.updated_at).toBe("2026-09-16T10:00:00.000Z");
    expect(attempted.interrupt_attempts).toBe(1);
    expect(await rewound.read(REPO_ID, RUN_ID)).toEqual(attempted);
  });

  test("rejects transitions for a missing artifact and an invalid command identity", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:01.000Z"));

    await expect(store.recordInterruptAttempt(REPO_ID, RUN_ID)).rejects
      .toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
    await expect(store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd-interrupt-1" })).rejects
      .toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
    await expect(store.markUnresolved(REPO_ID, RUN_ID)).rejects
      .toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });

    const requested = await recordRequest(fixture);
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    await expect(store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "cmd\ninjected" })).rejects
      .toMatchObject({ code: "RUNNER_INTERACTION_INVALID" });
    expect(await store.read(REPO_ID, RUN_ID)).toEqual(requested);
    expect(JSON.parse(await readFile(artifactPath, "utf8"))).toEqual(requested);
  });

  test("parses an artifact written before the attempt fields existed", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const artifactPath = join(fixture.root, cancelIntentPath(RUN_ID));
    await writeFile(artifactPath, `${JSON.stringify({
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: RUN_ID,
      state: "requested",
      reason: "cancel_requested",
      requested_at: "2026-09-16T10:00:00.000Z",
      updated_at: "2026-09-16T10:00:00.000Z",
      operation_id: null,
      command_id: null
    }, null, 2)}\n`, "utf8");
    const store = new CancelIntentStore(fixture.root, () => new Date("2026-09-16T10:00:01.000Z"));

    const read = await store.read(REPO_ID, RUN_ID);
    expect(read).toMatchObject({ interrupt_attempts: 0, acknowledged_at: null });

    const attempted = await store.recordInterruptAttempt(REPO_ID, RUN_ID);
    expect(attempted).toMatchObject({ interrupt_attempts: 1, acknowledged_at: null });
    expect(JSON.parse(await readFile(artifactPath, "utf8"))).toEqual(attempted);
  });
});

describe("Bridge cancellation", () => {
  const input = { repo_id: REPO_ID, run_id: RUN_ID };
  const registryFor = (root: string, writes: WritePolicyConfig = { enabled: true }, repos = [REPO_ID]) =>
    RootRegistry.fromConfig({
      repos: [{ repo_id: REPO_ID, display_name: "Cancel fixture", root, writes }],
      delegation_runner: { enabled: true, repos }
    });

  test("accepts only a selected run, not arbitrary targets or local operator actions", () => {
    expect(CodexCancelInputSchema.parse(input)).toEqual(input);
    for (const extra of [{ operation_id: "other" }, { clear_admission_block: true }, { run_id: "../other" }]) {
      expect(CodexCancelInputSchema.safeParse({ ...input, ...extra }).success).toBe(false);
    }
  });

  test("requires a current runner and write grant even outside the unified CLI", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);
    for (const [writes, repos, code] of [
      [{ enabled: true }, [], "RUNNER_POLICY_BLOCKED"],
      [{ enabled: false }, [REPO_ID], "WRITE_DISABLED"],
      [{ enabled: true, allowed_globs: ["docs/**"] }, [REPO_ID], "WRITE_NOT_ALLOWED_GLOB"],
      [{ enabled: true, denied_globs: ["**/runner.cancel.json.tmp-lock"] }, [REPO_ID], "WRITE_DENIED_GLOB"],
      [{ enabled: true, max_bytes_per_write: 1 }, [REPO_ID], "SIZE_LIMIT_EXCEEDED"]
    ] as [WritePolicyConfig, string[], string][]) {
      const registry = await registryFor(fixture.root, writes, repos);
      await expect(cancelCodexRun(registry, input)).rejects.toMatchObject({ code });
    }
    expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(before);
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
  });

  test("rejects a mismatched manifest, status, or Plane binding before recording intent", async () => {
    const fixture = await createFixture();
    const registry = await registryFor(fixture.root);
    const reject = async () => {
      await expect(cancelCodexRun(registry, input)).rejects.toMatchObject({ code: "RUNNER_POLICY_BLOCKED" });
      expect(await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID)).toBeUndefined();
    };
    await writeQueuedV3Run(fixture.root, RUN_ID, { repo_id: "other", runner: "codex_app_server" });
    await reject();
    await rm(join(fixture.root, runPaths(RUN_ID).run_dir), { recursive: true });
    await createRun(fixture, RUN_ID, "running");
    const runs = new DelegationRunStore(fixture.root);
    const status = (await runs.readStatus(RUN_ID))!;
    await runs.writeStatus({ ...status, runner: "pi_rpc" });
    await reject();
    await runs.writeStatus(status);
    await new ControlPlaneStateStore(fixture.root).create({
      ...input, provider: "pi_rpc", project_id: "other-project", operation_id: "foreign"
    });
    await reject();
  });

  test("checks the manual fallback path and reuses the first request without a working Plane", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "awaiting_input");
    const store = new CancelIntentStore(fixture.root);
    await store.requestCancel({ repoId: REPO_ID, runId: RUN_ID, reason: "runtime_budget_exhausted", singleAttempt: true });
    await store.markUnresolved(REPO_ID, RUN_ID);
    const denied = await registryFor(fixture.root, { enabled: true, denied_globs: ["**/runner.cancel.manual.json"] });
    await expect(cancelCodexRun(denied, input)).rejects.toMatchObject({ code: "WRITE_DENIED_GLOB" });
    expect(await store.read(REPO_ID, RUN_ID)).toMatchObject({ state: "unresolved" });

    const registry = await registryFor(fixture.root);
    const receipt = await cancelCodexRun(registry, input);
    expect(CodexCancelResultSchema.parse({ ok: true, ...receipt })).toMatchObject({
      ...input, status: "awaiting_input", cancel_state: "requested", reason: "cancel_requested", lease: "none"
    });
    await expect(cancelCodexRun(registry, input)).resolves.toEqual(receipt);
    await store.markAcknowledged(REPO_ID, RUN_ID, { commandId: "private-command" });
    await expect(cancelCodexRun(registry, input)).resolves.toEqual({ ...receipt, cancel_state: "acked" });
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
  });
});

describe("cancel entrypoint", () => {
  test("unified cancellation honors current runner grants and identity without contacting the plane", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const run = (...flags: string[]) => runCli(fixture, [...cliArgs(fixture, RUN_ID), ...flags]);
    const config = JSON.parse(await readFile(fixture.configPath, "utf8"));
    delete config.delegation_runner.control_plane;
    const save = () => writeFile(fixture.configPath, JSON.stringify(config));
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", fixture.configPath);
    try {
      expect((await run()).stderr.join()).toContain("Writes are disabled");
      config.repos[0].writes = { enabled: true };
      config.delegation_runner.repos = [];
      await save();
      expect((await run()).stderr.join()).toContain("not enabled");
      expect((await run("--clear-admission-block")).stderr.join()).toContain("not enabled");
      expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(before);
      config.delegation_runner.repos = [REPO_ID];
      await save();
      await rm(join(fixture.root, runPaths(RUN_ID).run_dir), { recursive: true });
      await writeQueuedV3Run(fixture.root, RUN_ID, { repo_id: "previous-id", runner: "codex_app_server" });
      expect((await run()).stderr.join()).toContain("does not match");
      expect(await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID)).toBeUndefined();
      await rm(join(fixture.root, runPaths(RUN_ID).run_dir), { recursive: true });
      await createRun(fixture, RUN_ID, "running");
      expect((await run()).code).toBe(0);
      expect((await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID))?.state).toBe("requested");
      expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  test("rejects an unknown repository and malformed arguments without writing artifacts", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);

    const unknownRepo = await runCli(fixture, ["--config", fixture.configPath, "--repo", "other", "--run", RUN_ID]);
    expect(unknownRepo.code).toBe(1);
    expect(unknownRepo.lines).toEqual([]);
    expect(unknownRepo.stderr.join("\n")).toContain("Unknown repo_id: other");
    expect(unknownRepo.stderr.join("\n")).not.toContain("Usage: run-codex-cancel");

    const unknownRun = await runCli(fixture, [
      "--config", fixture.configPath,
      "--repo", REPO_ID,
      "--run", "2026-09-16T090000Z-absent-run"
    ]);
    expect(unknownRun.code).toBe(1);
    expect(unknownRun.lines).toEqual([]);
    expect(unknownRun.stderr.join("\n")).toContain("Error: ");

    const usageCases: Array<[string, string[]]> = [
      ["Missing required option: --config.", []],
      ["Missing required option: --repo.", ["--config", fixture.configPath, "--run", RUN_ID]],
      ["Missing required option: --run.", ["--config", fixture.configPath, "--repo", REPO_ID]],
      ["Invalid value for --run.", [...cliArgs(fixture, "not-a-run-id")]],
      ["Unknown option: --force", ["--config", fixture.configPath, "--repo", REPO_ID, "--run", RUN_ID, "--force"]],
      ["Unknown option: --control-plane", [...cliArgs(fixture, RUN_ID), "--control-plane=/ignored"]],
      ["Unknown option: --call-timeout-ms", [...cliArgs(fixture, RUN_ID), "--call-timeout-ms=5"]],
      ["Duplicate option: --repo", [...cliArgs(fixture, RUN_ID), "--repo", REPO_ID]],
      ["Unexpected positional argument: positional", [...cliArgs(fixture, RUN_ID), "positional"]]
    ];
    for (const [message, args] of usageCases) {
      const usage = await runCli(fixture, args);
      expect(usage.code, message).toBe(2);
      expect(usage.lines, message).toEqual([]);
      expect(usage.stderr.join("\n"), message).toContain(message);
      expect(usage.stderr.join("\n"), message).toContain("Usage: run-codex-cancel");
    }

    expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(before);
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);
  });

  test("reports a terminal run without touching its artifacts", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "completed");
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);

    const absolute = await runCli(fixture, cliArgs(fixture, RUN_ID));

    expect(absolute.code).toBe(0);
    expect(absolute.stderr).toEqual([]);
    expect(absolute.lines).toHaveLength(1);
    expect(JSON.parse(absolute.lines[0]!)).toEqual({
      repo_id: REPO_ID,
      run_id: RUN_ID,
      status: "completed",
      cancel_state: "already_terminal",
      lease: "none"
    });
    expect(absolute.lines[0]!.length).toBeLessThan(4 * 1024);

    const relative = await runCli(fixture, ["--config", "config.json", "--repo", REPO_ID, "--run", RUN_ID]);
    expect(relative.code).toBe(0);
    expect(relative.lines).toEqual(absolute.lines);

    expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(before);
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);
  });

  test("reports an unsubmitted run without writing lifecycle state", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, undefined);
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);

    const missingStatus = await runCli(fixture, cliArgs(fixture, RUN_ID));
    expect(missingStatus.code).toBe(0);
    expect(missingStatus.stderr).toEqual([]);
    expect(JSON.parse(missingStatus.lines[0]!)).toEqual({
      repo_id: REPO_ID,
      run_id: RUN_ID,
      status: null,
      cancel_state: "not_submitted",
      lease: "none"
    });
    expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(before);

    const pendingRunId = "2026-09-16T090001Z-cancel-entrypoint-pending";
    await createRun(fixture, pendingRunId, "pending");
    const pendingBefore = await snapshotRunDirectory(fixture.root, pendingRunId);

    const pending = await runCli(fixture, cliArgs(fixture, pendingRunId));
    expect(pending.code).toBe(0);
    expect(JSON.parse(pending.lines[0]!)).toEqual({
      repo_id: REPO_ID,
      run_id: pendingRunId,
      status: "pending",
      cancel_state: "not_submitted",
      lease: "none"
    });
    expect(await snapshotRunDirectory(fixture.root, pendingRunId)).toEqual(pendingBefore);
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
  });

  test("records stop intent for a running run without any upstream call", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    await new ControlPlaneStateStore(fixture.root).create({
      provider: "codex_app_server",
      repo_id: REPO_ID,
      run_id: RUN_ID,
      operation_id: "operation-bound-cancel"
    });
    const runDir = join(fixture.root, runPaths(RUN_ID).run_dir);
    const before = await snapshotRunDirectory(fixture.root, RUN_ID);
    const statusBefore = await readFile(join(runDir, "runner.status.json"), "utf8");

    const first = await runCli(fixture, cliArgs(fixture, RUN_ID));

    expect(first.code).toBe(0);
    expect(first.stderr).toEqual([]);
    expect(first.lines).toHaveLength(1);
    expect(first.lines[0]!.length).toBeLessThan(4 * 1024);
    const payload = JSON.parse(first.lines[0]!) as { requested_at: string };
    expect(payload).toEqual({
      repo_id: REPO_ID,
      run_id: RUN_ID,
      status: "running",
      cancel_state: "requested",
      reason: "cancel_requested",
      requested_at: expect.any(String),
      lease: "none"
    });
    expect(payload.requested_at).toBe(new Date(payload.requested_at).toISOString());
    expect(first.lines[0]).not.toContain("operation-bound-cancel");
    expect(first.lines[0]).not.toContain(fixture.root);

    const record = await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID);
    expect(record).toMatchObject({
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: RUN_ID,
      state: "requested",
      reason: "cancel_requested",
      operation_id: "operation-bound-cancel",
      command_id: null
    });
    expect(record?.requested_at).toBe(payload.requested_at);
    expect(record?.updated_at).toBe(record?.requested_at);

    const after = await snapshotRunDirectory(fixture.root, RUN_ID);
    expect(Object.keys(after).filter((name) => !(name in before))).toEqual(["runner.cancel.json"]);
    expect(await readFile(join(runDir, "runner.status.json"), "utf8")).toBe(statusBefore);

    const second = await runCli(fixture, cliArgs(fixture, RUN_ID));
    expect(second.code).toBe(0);
    expect(second.lines).toEqual(first.lines);
    expect(await snapshotRunDirectory(fixture.root, RUN_ID)).toEqual(after);

    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);
  });

  test("reports the lease state without acquiring, refreshing, or releasing it", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    const lockPath = join(fixture.root, runPaths(RUN_ID).lock_path);
    await new RunnerLockStore(fixture.root).acquire({
      repo_id: REPO_ID,
      run_id: RUN_ID,
      owner_id: "cancel-entrypoint-owner"
    });
    const lockBytes = await readFile(lockPath, "utf8");

    const live = await runCli(fixture, cliArgs(fixture, RUN_ID));
    expect(live.code).toBe(0);
    expect(live.stderr).toEqual([]);
    expect(JSON.parse(live.lines[0]!)).toMatchObject({ cancel_state: "requested", lease: "live" });
    expect(await readFile(lockPath, "utf8")).toBe(lockBytes);

    const staleRunId = "2026-09-16T090002Z-cancel-entrypoint-stale-lease";
    await createRun(fixture, staleRunId, "claimed");
    const staleLockPath = join(fixture.root, runPaths(staleRunId).lock_path);
    await new RunnerLockStore(fixture.root).acquire({
      repo_id: REPO_ID,
      run_id: staleRunId,
      owner_id: "cancel-entrypoint-stale-owner"
    });
    const parked = AgentRunnerLockSchema.parse({
      ...JSON.parse(await readFile(staleLockPath, "utf8")) as Record<string, unknown>,
      acquired_at: "2000-01-01T00:00:00.000Z",
      updated_at: "2000-01-01T00:00:00.000Z"
    });
    await writeFile(staleLockPath, `${JSON.stringify(parked, null, 2)}\n`, "utf8");
    const staleLockBytes = await readFile(staleLockPath, "utf8");

    const stale = await runCli(fixture, cliArgs(fixture, staleRunId));
    expect(stale.code).toBe(0);
    expect(JSON.parse(stale.lines[0]!)).toMatchObject({ status: "claimed", cancel_state: "requested", lease: "stale" });
    expect(await readFile(staleLockPath, "utf8")).toBe(staleLockBytes);
    expect((await readdir(join(fixture.root, runPaths(staleRunId).run_dir))).filter((name) => name.includes(".replace"))).toEqual([]);
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
  });

  test("fails closed on a malformed lease artifact", async () => {
    const fixture = await createFixture();
    await createRun(fixture, RUN_ID, "running");
    await writeFile(join(fixture.root, runPaths(RUN_ID).lock_path), "{not json\n", "utf8");

    const result = await runCli(fixture, cliArgs(fixture, RUN_ID));

    expect(result.code).toBe(1);
    expect(result.lines).toEqual([]);
    expect(result.stderr.join("\n")).toContain("Error: ");
    expect(result.stderr.join("\n")).not.toContain("Usage: run-codex-cancel");
    expect(await new CancelIntentStore(fixture.root).read(REPO_ID, RUN_ID)).toBeUndefined();
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
  });

  test("clears exactly one blocked run without reading run artifacts or the upstream", async () => {
    const fixture = await createFixture();
    const blockedRunId = "2026-09-16T090003Z-blocked-run";
    const otherBlockedRunId = "2026-09-16T090004Z-other-blocked-run";
    const supervisor = new DelegationSupervisorStore(fixture.root);
    const now = new Date().toISOString();
    await supervisor.publish({
      publisher_id: "cancel-intent-test",
      upstream_status: "unknown",
      updated_at: now,
      repo_id: REPO_ID,
      runner: "codex_app_server",
      status: "ready",
      heartbeat_at: now,
      last_scan_at: now,
      last_claimed_run_id: null,
      active_run_id: null,
      stale_after_ms: 120_000,
      warnings: []
    });
    await supervisor.addAdmissionBlock(blockedRunId);
    await supervisor.addAdmissionBlock(otherBlockedRunId);

    const result = await runCli(fixture, [...cliArgs(fixture, blockedRunId), "--clear-admission-block"]);

    expect(result.code).toBe(0);
    expect(result.stderr).toEqual([]);
    expect(result.lines).toHaveLength(1);
    expect(result.lines[0]!.length).toBeLessThan(4 * 1024);
    expect(JSON.parse(result.lines[0]!)).toEqual({
      repo_id: REPO_ID,
      run_id: blockedRunId,
      admission_block: "cleared",
      blocked_run_ids: [otherBlockedRunId]
    });
    expect(result.lines[0]).not.toContain(fixture.root);
    expect((await supervisor.read())?.blocked_run_ids).toEqual([otherBlockedRunId]);
    // No run artifact exists for either id, and none was created: the action
    // consults the supervisor record only.
    expect(await readdir(join(fixture.root, runPaths(blockedRunId).run_dir)).catch(() => null)).toBeNull();
    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);

    // The clear is idempotent for the record: a second request for the same run
    // has nothing left to remove and reports the bounded error instead.
    const repeated = await runCli(fixture, [...cliArgs(fixture, blockedRunId), "--clear-admission-block"]);
    expect(repeated.code).toBe(1);
    expect(repeated.lines).toEqual([]);
    expect(repeated.stderr.join("\n")).toContain("not blocked");
    expect((await supervisor.read())?.blocked_run_ids).toEqual([otherBlockedRunId]);
  });

  test("rejects a block clear for an unknown repository, a missing record, and a malformed flag", async () => {
    const fixture = await createFixture();
    const clearFlag = "--clear-admission-block";

    const unknownRepo = await runCli(fixture, [
      "--config", fixture.configPath,
      "--repo", "other",
      "--run", RUN_ID,
      clearFlag
    ]);
    expect(unknownRepo.code).toBe(1);
    expect(unknownRepo.stderr.join("\n")).toContain("Unknown repo_id: other");
    expect(unknownRepo.stderr.join("\n")).not.toContain("Usage: run-codex-cancel");

    // The repository is configured but has no supervisor record to clear.
    const missingRecord = await runCli(fixture, [...cliArgs(fixture, RUN_ID), clearFlag]);
    expect(missingRecord.code).toBe(1);
    expect(missingRecord.lines).toEqual([]);
    expect(missingRecord.stderr.join("\n")).toContain("Error: ");
    expect(missingRecord.stderr.join("\n")).not.toContain("Usage: run-codex-cancel");

    const usageCases: Array<[string, string[]]> = [
      ["Option --clear-admission-block takes no value.", [...cliArgs(fixture, RUN_ID), `${clearFlag}=true`]],
      ["Duplicate option: --clear-admission-block", [...cliArgs(fixture, RUN_ID), clearFlag, clearFlag]],
      ["Invalid value for --run.", [...cliArgs(fixture, "not-a-run-id"), clearFlag]]
    ];
    for (const [message, args] of usageCases) {
      const usage = await runCli(fixture, args);
      expect(usage.code, message).toBe(2);
      expect(usage.lines).toEqual([]);
      expect(usage.stderr.join("\n"), message).toContain(message);
      expect(usage.stderr.join("\n"), message).toContain("Usage: run-codex-cancel");
    }

    expect(await fixture.controlPlane.readLaunches()).toEqual([]);
    expect(await fixture.controlPlane.readCalls()).toEqual([]);
  });
});

async function createFixture(): Promise<CancelFixture> {
  const tempRoot = await createTempDirectory("cancel-intent-entrypoint-");
  tempRoots.push(tempRoot);
  const root = join(tempRoot, "approved repo");
  await mkdir(root, { recursive: true });
  const controlPlane = await createFakeControlPlane({ directory: join(tempRoot, "control-plane") });
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify({
    repos: [{ repo_id: REPO_ID, display_name: "Cancel fixture", root }],
    delegation_runner: {
      enabled: true,
      repos: [REPO_ID],
      control_plane: { executable: controlPlane.executablePath }
    }
  }, null, 2)}\n`, "utf8");
  return { tempRoot, root, configPath, controlPlane };
}

async function createRun(
  fixture: CancelFixture,
  runId: string,
  status: AgentRunnerStatus["status"] | undefined
): Promise<void> {
  await writeQueuedV3Run(fixture.root, runId, { runner: "codex_app_server" });
  if (status === undefined) return;
  await new DelegationRunStore(fixture.root).writeStatus({
    repo_id: REPO_ID,
    run_id: runId,
    runner: "codex_app_server",
    status,
    started_at: "2026-09-16T09:00:00.000Z",
    ...runnerStatusBinding(runId, 3),
    result_found: false,
    validation: { status: "missing" },
    commit: { attempted: false, allowed: false, status: "skipped" }
  });
}

function cliArgs(fixture: CancelFixture, runId: string): string[] {
  return ["--config", fixture.configPath, "--repo", REPO_ID, "--run", runId];
}

async function runCli(
  fixture: CancelFixture,
  args: string[]
): Promise<{ code: number; lines: string[]; stderr: string[] }> {
  const lines: string[] = [];
  const stderr: string[] = [];
  const code = await runCodexCancelCli(args, {
    cwd: fixture.tempRoot,
    stdout: (line) => lines.push(line),
    stderr: (line) => stderr.push(line)
  });
  return { code, lines, stderr };
}

async function snapshotRunDirectory(root: string, runId: string): Promise<Record<string, string>> {
  const runDir = join(root, runPaths(runId).run_dir);
  const snapshot: Record<string, string> = {};
  for (const name of (await readdir(runDir, { recursive: true })).map(String).sort()) {
    snapshot[name] = await readFile(join(runDir, name), "utf8");
  }
  return snapshot;
}
