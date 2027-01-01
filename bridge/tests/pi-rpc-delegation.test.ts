import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test } from "vitest";
import { DelegationRunManifestV3Schema, DelegationRunnerV3Schema } from "../src/contracts/delegation-v3.contract.js";
import { CancelIntentStore } from "../src/delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationRunStore } from "../src/delegation/run-store.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { DelegationRunDiscovery } from "../src/runner/runner-discovery.js";
import { progressAdmittedRun } from "../src/runner/runner-progress.js";
import { delegationBaselineSha256V3 } from "../src/services/delegation-v3-normalizer.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { agentRunsHandler, codexReviewHandler, writeCodexTaskHandler } from "../src/tools/handlers/delegation.js";
import { runnerWrites } from "./fixtures/delegation-v3-run-fixture.js";
import { createFakeControlPlane, type FakeControlPlaneOptions } from "./fixtures/fake-control-plane-executable.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";

const runId = "2026-07-19T000000Z-delegation-v3-pi";
const repoId = "bridge-alias";
const projectId = "worker-project-key";
const target = { repoId, runId };
const toolTarget = { repo_id: repoId, run_id: runId };
const baseRunner = { mode: "queued", requested_runner: "pi_rpc" } as const;
const consumers: DelegationConsumer[] = [];
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(consumers.splice(0).map((consumer) => consumer.close()));
  await Promise.all(tempRoots.splice(0).map(removeRepoFixture));
});

async function fixture(
  options: Omit<FakeControlPlaneOptions, "directory" | "piProject"> = {},
  runnerOptions: { provider?: string; model_id?: string; thinking_level?: string; max_runtime_ms?: number } = {},
  mapping: "explicit" | "by-cwd" | "unregistered" = "explicit"
) {
  const temp = await mkdtemp(join(tmpdir(), "pi-delegation-"));
  tempRoots.push(temp);
  const root = join(await realpath(temp), "repository-directory");
  await mkdir(join(root, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  for (const path of ["app.ts", "restore.ts", "preexisting.ts"]) {
    await writeFile(join(root, "src", path), "export const value = 1;\n");
  }
  git("add", "src");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "initial");
  for (const path of ["restore.ts", "preexisting.ts"]) {
    await writeFile(join(root, "src", path), "export const value = 2;\n");
  }
  const registry = await RootRegistry.fromConfig({
    repos: [{
      repo_id: repoId, display_name: "Fixture", root,
      ...(mapping === "explicit" ? { pi_project_id: projectId } : {}),
      writes: runnerWrites
    }]
  });
  const controlPlane = await createFakeControlPlane({
    directory: temp, recommendedPollAfterSeconds: 0,
    ...(mapping === "unregistered" ? {} : { piProject: { id: projectId, cwd: root } }),
    ...options
  });
  const runner = { ...baseRunner, ...runnerOptions };
  const written = await writeCodexTaskHandler({ ...toolTarget, prompt: "Edit the fixture.", runner }, { registry });
  expect(written).not.toHaveProperty("isError");
  expect(written.structuredContent).toMatchObject(toolTarget);
  const path = written.structuredContent!.manifest_path as string;
  const manifest = DelegationRunManifestV3Schema.parse(JSON.parse(await readFile(join(root, path), "utf8")));
  expect(manifest.task.runner).toEqual(runner);
  function consumer() {
    const instance = new DelegationConsumer({
      registry, controlPlane: { executablePath: controlPlane.executablePath, callTimeoutMs: 5_000 }
    });
    consumers.push(instance);
    return instance;
  }
  return {
    root, registry, manifest, controlPlane, consumer,
    state: new ControlPlaneStateStore(root), runs: new DelegationRunStore(root)
  };
}

const progressOptions = () => ({ signal: new AbortController().signal, onIdle: async () => {} });
const workerProbe = { name: "codex_get_worker_status", args: { runner: "pi_rpc" } };

test("does not admit Pi against a Codex-only worker or fallback to Codex", async () => {
  const f = await fixture({ scenario: "worker-deny-runner_unavailable" }, { max_runtime_ms: 1_000 }, "by-cwd");
  await expect(progressAdmittedRun(f.consumer(), target, progressOptions()))
    .resolves.toEqual({ kind: "terminal", status: "failed", warnings: ["CODEX_WORKER_UNAVAILABLE"] });
  expect(await f.controlPlane.readCalls()).toEqual([workerProbe]);
  expect(await f.state.read(repoId, runId)).not.toHaveProperty("pi_cwd_submission");
  expect((await f.runs.readEvents(runId, repoId)).at(-1)?.summary).toBe("CODEX_WORKER_UNAVAILABLE: runner_unavailable");
});

test.each([
  {},
  { thinking_level: "low" },
  { provider: "fixture-provider", model_id: "fixture-model", thinking_level: "high" }
])("submits and verifies a Pi task without Codex login (%j)", async (model) => {
  const f = await fixture({ statusSequence: ["running", "completed"] }, model, "by-cwd");
  const scanned = await new DelegationRunDiscovery({ registry: f.registry, repoIds: [repoId] }).scan();
  expect(scanned.repos[0]?.candidates).toEqual([expect.objectContaining({ runId, kind: "queued" })]);
  const changed = ["src/app.ts", "src/restore.ts"];
  const outcome = await progressAdmittedRun(f.consumer(), target, {
    ...progressOptions(),
    // Simulate the Worker editing during execution.
    onIdle: async () => {
      await writeFile(join(f.root, changed[0]!), "export const value = 3;\n");
      await writeFile(join(f.root, changed[1]!), "export const value = 1;\n");
    }
  });
  expect(outcome).toEqual({ kind: "terminal", status: "completed" });

  const calls = await f.controlPlane.readCalls();
  expect(calls).toEqual([
    workerProbe,
    { name: "codex_submit_task", args: {
      worker_admission: "require_compatible",
      runner: "pi_rpc", operation_type: "start_chat", thread_mode: "new_thread",
      title: `${runId} [2026-07-19 00:00:00Z]`,
      client_request_id: `gpt-repo:${repoId}:${runId}`, cwd: f.root,
      agent_id: `gpt-repo:${repoId}`,
      message: `Read and execute ${f.manifest.prompt_path}. Stay within the assigned permissions and exclusions. Use only the current checkout. Never create or manage worktrees.`,
      ...model
    } },
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } },
    { name: "codex_get_operation_status", args: { operation_id: "operation-1" } }
  ]);
  expect(await f.state.read(repoId, runId)).toMatchObject({
    provider: "pi_rpc", project_id: projectId, operation_id: "operation-1", last_external_status: "completed"
  });
  const status = await agentRunsHandler(toolTarget, { registry: f.registry });
  expect(status.structuredContent).toMatchObject({
    run: { operation_id: "operation-1", control_plane_status: "completed", status: {
      runner: "pi_rpc", status: "completed", result_found: false, changed_paths: changed
    } }
  });
  expect(JSON.stringify(status.structuredContent).replace('"operation_id":"operation-1"', "")).not.toMatch(/operation-1|worker-project-key/);
  const review = await codexReviewHandler(toolTarget, { registry: f.registry });
  expect(review.structuredContent).toMatchObject({
    status: "completed", changed_paths: changed, execution: { outcome: "completed", trusted_terminal: true }
  });
});

test.each([
  [1_200_000, 1_200],
  [7_200_001, 7_201],
  [450_001, 451],
  [1, 1]
])("transmits the effective Pi budget for %i ms as %i seconds", async (max_runtime_ms, seconds) => {
  const f = await fixture({}, { max_runtime_ms });
  const instance = f.consumer();
  await instance.claim(target);
  await expect(instance.submitClaimed(target)).resolves.toMatchObject({
    operation: { runner: "pi_rpc", status: "queued" }
  });

  expect(await f.controlPlane.readCalls()).toEqual([
    workerProbe,
    { name: "codex_submit_task", args: expect.objectContaining({ timeout_seconds: seconds }) }
  ]);
});

test("records actual paths on completed turns even when Pi produces no RESULT.json", async () => {
  const f = await fixture({ statusSequence: ["running", "completed"] });
  await expect(progressAdmittedRun(f.consumer(), target, {
    ...progressOptions(),
    onIdle: () => writeFile(join(f.root, "src/restore.ts"), "export const value = 1;\n")
  })).resolves.toEqual({ kind: "terminal", status: "completed" });
  const status = await agentRunsHandler(toolTarget, { registry: f.registry });
  expect(status.structuredContent).toMatchObject({ run: {
    control_plane_status: "completed", status: {
      result_found: false, changed_paths: ["src/restore.ts"], execution: { outcome: "completed", tests: "not_observed" }
    }
  } });
  await expect(readFile(join(f.root, f.manifest.result_json_path))).rejects.toMatchObject({ code: "ENOENT" });
});

const changes = process.platform === "win32" ? ["stage", "index mode"] : ["stage", "index mode", "chmod"];
test.each(changes)("detects an unreported %s change to an already dirty path", async (change) => {
  const f = await fixture({ statusSequence: ["running", "completed"] });
  const path = "src/preexisting.ts";
  await expect(progressAdmittedRun(f.consumer(), target, {
    ...progressOptions(),
    onIdle: async () => {
      if (change === "stage") execFileSync("git", ["add", "--", path], { cwd: f.root });
      else if (change === "chmod") await chmod(join(f.root, path), 0o755);
      else {
        // --chmod would stage the dirty content too. Change only the mode
        // of the original index blob, including on NTFS.
        const blob = execFileSync("git", ["rev-parse", ":" + path], { cwd: f.root, encoding: "utf8" }).trim();
        execFileSync("git", ["update-index", "--cacheinfo", "100755", blob, path], { cwd: f.root });
      }
    }
  })).resolves.toEqual({ kind: "terminal", status: "completed" });
  expect(await f.runs.readStatus(runId)).toMatchObject({ result_found: false, changed_paths: [path] });
  await expect(readFile(join(f.root, f.manifest.result_json_path))).rejects.toMatchObject({ code: "ENOENT" });
});

test("does not submit after a queued Pi baseline changes only in the index", async () => {
  const f = await fixture();
  execFileSync("git", ["add", "--", "src/preexisting.ts"], { cwd: f.root });
  await expect(progressAdmittedRun(f.consumer(), target, progressOptions()))
    .resolves.toEqual({ kind: "terminal", status: "failed" });
  expect(await f.controlPlane.readCalls()).toEqual([workerProbe]);
});

test("rejects a persisted Pi baseline missing index evidence even if its hash matches", async () => {
  const f = await fixture();
  const { baseline } = f.manifest;
  const states = baseline.initial_path_states!;
  expect(states[0]?.index_sha256).toMatch(/^[a-f0-9]{64}$/);
  delete states[0]!.index_sha256;
  await writeFile(join(f.root, f.manifest.manifest_path), JSON.stringify({
    ...f.manifest,
    baseline_sha256: delegationBaselineSha256V3(baseline)
  }));
  await expect(f.runs.readRun(runId)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
});

test.each([
  ["pi-model-rejected", "Pi does not support this model.", false],
  ["pi-worker-failed", "Pi executable was not found.", true]
] as const)("reports the Pi error without falling back (%s)", async (scenario, message, submitted) => {
  const f = await fixture({ scenario }, { provider: "fixture-provider", model_id: "fixture-model" });
  const outcome = await progressAdmittedRun(f.consumer(), target, progressOptions());
  expect(outcome).toEqual({ kind: "terminal", status: "failed" });
  const calls = await f.controlPlane.readCalls();
  expect(calls.map(({ name }) => name)).toEqual(submitted
    ? ["codex_get_worker_status", "codex_submit_task", "codex_get_operation_status"]
    : ["codex_get_worker_status", "codex_submit_task"]);
  expect(calls[1]?.args.runner).toBe("pi_rpc");
  expect(await f.runs.readEvents(runId, repoId)).toContainEqual(expect.objectContaining({
    event_type: "failed", summary: expect.stringContaining(message)
  }));
});

test("does not invent a Pi mapping when the directory is not registered", async () => {
  const f = await fixture({}, {}, "unregistered");
  await expect(progressAdmittedRun(f.consumer(), target, progressOptions()))
    .resolves.toEqual({ kind: "terminal", status: "failed" });
  const calls = await f.controlPlane.readCalls();
  expect(calls.map(({ name }) => name)).toEqual(["codex_get_worker_status", "codex_submit_task"]);
  expect(calls[1]?.args).not.toHaveProperty("project_id");
  expect(await f.runs.readEvents(runId, repoId)).toContainEqual(expect.objectContaining({
    event_type: "failed", summary: expect.stringContaining("CODEX_PROJECT_NOT_FOUND")
  }));
});

test("rejects the Pi receipt if the resolved directory is different", async () => {
  const f = await fixture({ scenario: "pi-cwd-mismatch" }, {}, "by-cwd");
  const instance = f.consumer();
  await instance.claim(target);
  await expect(instance.submitClaimed(target)).rejects.toMatchObject({
    code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
  });
  expect(await f.state.read(repoId, runId)).toMatchObject({ operation_id: null, project_id: null });
});

test.each(["explicit", "by-cwd"] as const)(
  "retries a lost Pi receipt with the same request, then recovers by operation ID (%s)", async (mapping) => {
  const f = await fixture({ scenario: "submit-lost-ack", statusSequence: ["running"] }, {}, mapping);
  const first = f.consumer();
  await first.claim(target);
  await expect(first.submitClaimed(target)).rejects.toBeDefined();
  expect(await f.state.read(repoId, runId)).toMatchObject({
    operation_id: null, project_id: mapping === "explicit" ? projectId : null,
    ...(mapping === "by-cwd" ? { pi_cwd_submission: true } : {})
  });
  await first.close();
  // A live operation may have edited the workspace before the receipt arrived.
  await writeFile(join(f.root, "src/app.ts"), "export const value = 3;\n");
  await f.controlPlane.setScenario("worker-deny-no_live_worker");
  const second = f.consumer();
  await expect(second.reconcileSubmission(target)).resolves.toMatchObject({
    operation: { operationId: "operation-1", runner: "pi_rpc" }
  });
  await second.close();
  await expect(f.consumer().reconcileSubmission(target)).resolves.toMatchObject({
    operation: { operationId: "operation-1", runner: "pi_rpc" }
  });
  const calls = await f.controlPlane.readCalls();
  expect(calls.map(({ name }) => name)).toEqual([
    "codex_get_worker_status", "codex_submit_task", "codex_get_worker_status", "codex_submit_task", "codex_get_operation_status"
  ]);
  expect(calls[1]?.args.worker_admission).toBe("require_compatible");
  expect(calls[3]?.args).toEqual({ ...calls[1]?.args, worker_admission: "existing_only" });
  expect(JSON.parse(await readFile(f.controlPlane.idempotencyStatePath, "utf8")).operations).toHaveLength(1);
});

test("does not close a lost Pi submission when replay validation rejects it", async () => {
  const f = await fixture({ scenario: "submit-lost-ack" });
  const first = f.consumer();
  await first.claim(target);
  await expect(first.submitClaimed(target)).rejects.toMatchObject({ code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED" });
  await first.close();
  await f.controlPlane.setScenario("pi-model-rejected");

  await expect(f.consumer().reconcileSubmission(target)).rejects.toMatchObject({
    code: "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
    message: "Codex control plane rejected the bounded adapter request.",
    diagnostics: { upstream_code: "INVALID_ARGUMENT", upstream_message: "Pi does not support this model." }
  });
  expect(await f.runs.readStatus(runId)).toMatchObject({ status: "claimed" });
  expect(await f.state.read(repoId, runId)).toMatchObject({ operation_id: null, project_id: projectId });
  expect(JSON.parse(await readFile(f.controlPlane.idempotencyStatePath, "utf8")).operations).toHaveLength(1);
});

test.each(["pi-status-wrong-runner", "pi-status-wrong-operation"])(
  "does not accept a terminal observation with a foreign binding (%s)", async (scenario) => {
    const f = await fixture({ scenario });
    const instance = f.consumer();
    await instance.claim(target);
    await instance.submitClaimed(target);
    await expect(instance.pollSubmitted(target)).rejects.toMatchObject({
      code: "RUNNER_CONTROL_PLANE_RESPONSE_INVALID"
    });
    expect(await f.runs.readStatus(runId)).toMatchObject({ status: "running" });
    expect(await f.state.read(repoId, runId)).toMatchObject({ operation_id: "operation-1", last_external_status: "queued" });
  }
);

test("does not mark Pi canceled until its bound operation ends", async () => {
  const f = await fixture({
    interruptAckStatus: "completed", statusSequence: ["running", "interrupted"]
  });
  const instance = f.consumer();
  await instance.claim(target);
  await instance.submitClaimed(target);
  await writeFile(join(f.root, "src/app.ts"), "export const value = 3;\n");
  await new CancelIntentStore(f.root).requestCancel({ ...target, reason: "cancel_requested", operationId: "operation-1" });
  await expect(instance.pollSubmitted(target, {
    onIdle: async () => expect(await f.runs.readStatus(runId)).toMatchObject({ status: "running" })
  })).resolves.toMatchObject({
    stopReason: "interrupted", status: {
      status: "interrupted", changed_paths: ["src/app.ts"], result_found: false, execution: { outcome: "interrupted" }
    }
  });
  expect((await f.controlPlane.readCalls()).filter(({ name }) => name === "codex_interrupt_turn")).toEqual([
    { name: "codex_interrupt_turn", args: { operation_id: "operation-1" } }
  ]);
});

test("records committed and partial Pi edits on Worker failure without claiming completion", async () => {
  const f = await fixture({ statusSequence: ["running", "failed"] });
  await expect(progressAdmittedRun(f.consumer(), target, {
    ...progressOptions(),
    onIdle: async () => {
      await writeFile(join(f.root, "src/app.ts"), "export const value = 3;\n");
      execFileSync("git", [
        "-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "app", "--", "src/app.ts"
      ], { cwd: f.root });
      await writeFile(join(f.root, "src/restore.ts"), "export const value = 1;\n");
    }
  })).resolves.toEqual({ kind: "terminal", status: "failed" });
  expect(await f.runs.readStatus(runId)).toMatchObject({
    status: "failed", changed_paths: ["src/app.ts", "src/restore.ts"], result_found: false,
    execution: { outcome: "failed", report: null, tests: "not_observed" }
  });
  await expect(readFile(join(f.root, f.manifest.result_json_path))).rejects.toMatchObject({ code: "ENOENT" });
});

const followUpId = "2026-07-19T000001Z-pi-follow-up";

function writeFollowUp(f: Awaited<ReturnType<typeof fixture>>, runner: "pi_rpc" | "codex_app_server" = "pi_rpc") {
  return writeCodexTaskHandler({
    repo_id: repoId,
    prompt: "Follow up in Pi",
    run_id: followUpId,
    runner: { mode: "queued", requested_runner: runner, resume_from_run_id: runId }
  }, { registry: f.registry });
}

test.each([
  ["by-cwd", "completed", false],
  ["explicit", "interrupted", true],
  ["by-cwd", "failed", false]
] as const)("continues an accepted Pi run (%s, %s, lost ack: %s)", async (mapping, terminal, lostAck) => {
  const f = await fixture({ statusSequence: [terminal] }, {}, mapping);
  const first = f.consumer();
  await progressAdmittedRun(first, target, progressOptions());
  await first.close();
  const sourceState = await f.state.read(repoId, runId);
  const sourceStatus = await f.runs.readStatus(runId);
  expect(sourceState?.last_external_status).toBe(terminal);

  await expect(writeFollowUp(f)).resolves.toMatchObject({ structuredContent: { run_id: followUpId } });
  const next = { repoId, runId: followUpId };
  if (lostAck) await f.controlPlane.setScenario("resume-lost-ack");
  const second = f.consumer();
  await second.claim(next);
  if (lostAck) {
    await expect(second.submitClaimed(next)).rejects.toMatchObject({ code: "RUNNER_CONTROL_PLANE_PROCESS_EXITED" });
    expect(await f.state.read(repoId, followUpId)).toMatchObject({
      operation_id: null, project_id: projectId, resume_thread_id: "pi:operation-1"
    });
    await second.close();
    await f.consumer().reconcileSubmission(next);
  } else {
    await second.submitClaimed(next);
  }
  const state = await f.state.read(repoId, followUpId);
  expect(state).toMatchObject({
    provider: "pi_rpc", operation_type: "send_message", resume_from_run_id: runId,
    project_id: projectId, resume_thread_id: "pi:operation-1", operation_id: "operation-2"
  });
  expect(state).not.toHaveProperty("pi_cwd_submission");
  const calls = await f.controlPlane.readCalls();
  const submissions = calls.filter(({ name, args }) =>
    name === "codex_submit_task" && args.client_request_id === `gpt-repo:${repoId}:${followUpId}`);
  expect(submissions).toHaveLength(lostAck ? 2 : 1);
  expect(submissions[0]?.args).toMatchObject({
    runner: "pi_rpc", operation_type: "send_message", thread_mode: "continue_thread",
    chat_id: "pi:operation-1", cwd: f.root, project_id: projectId,
    message: expect.stringContaining(`${followUpId}/PROMPT.md`)
  });
  expect(submissions[0]?.args).not.toHaveProperty("title");
  expect(submissions[0]?.args).not.toHaveProperty("timeout_seconds");
  if (lostAck) expect(submissions[1]?.args).toEqual({ ...submissions[0]?.args, worker_admission: "existing_only" });
  expect(JSON.parse(await readFile(f.controlPlane.idempotencyStatePath, "utf8")).operations).toHaveLength(2);
  expect(await f.state.read(repoId, runId)).toEqual(sourceState);
  expect(await f.runs.readStatus(runId)).toEqual(sourceStatus);
});

test("does not let a different runner use a Pi run ID", async () => {
  const f = await fixture({ statusSequence: ["completed"] });
  await progressAdmittedRun(f.consumer(), target, progressOptions());

  await expect(writeFollowUp(f, "codex_app_server")).resolves.toMatchObject({ isError: true });
  expect((await f.controlPlane.readCalls()).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
});

test("does not submit a continuation when the source Pi prompt was never accepted", async () => {
  const f = await fixture({ scenario: "pi-worker-failed" });
  const instance = f.consumer();
  await progressAdmittedRun(instance, target, progressOptions());
  await expect(writeFollowUp(f)).resolves.toMatchObject({ structuredContent: { run_id: followUpId } });
  const next = { repoId, runId: followUpId };
  await instance.claim(next);
  await expect(instance.submitClaimed(next)).rejects.toMatchObject({
    code: "RUNNER_POLICY_BLOCKED", diagnostics: { reason: "invalid_resume_source" }
  });
  expect((await f.controlPlane.readCalls()).filter(({ name }) => name === "codex_submit_task")).toHaveLength(1);
});

test.each([
  { provider: "fixture-provider" },
  { model_id: "fixture-model" },
  { resume_from_run_id: "pi:operation-1" },
  { model: "codex-model" },
  { reasoning_effort: "high" },
  { mode: "manual" },
  { requested_runner: "codex_app_server", thinking_level: "high" }
])("rejects incompatible Pi runner options (%j)", (options) => {
  expect(DelegationRunnerV3Schema.safeParse({ ...baseRunner, ...options }).success).toBe(false);
});
