import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createMcpServer } from "../src/register.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { DelegationRunDiscovery } from "../src/runner/runner-discovery.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolContracts } from "../src/tools/contracts.js";
import { prepareCodexTaskHandler, steerCodexTurnHandler, writeCodexTaskHandler } from "../src/tools/handlers/delegation.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";

test("scoped commits survive submission, not revocation; the runner observes but never commits", { timeout: 30_000 }, async ({ onTestFinished }) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "commit-intake-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true, maxRetries: 5 }));
  const root = join(dir, "repo");
  await mkdir(join(root, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe", encoding: "utf8" }).trim();
  const commit = (message: string) =>
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", message);
  git("init");
  commit("initial");
  const initial = git("rev-parse", "HEAD");
  const plane = await createFakeControlPlane({ directory: dir, scenario: "execution-ok", recommendedPollAfterSeconds: 0 });
  const registryFor = (git_commit_enabled: boolean) => RootRegistry.fromConfig({
    repos: [{
      repo_id: "fixture", display_name: "Fixture", root,
      writes: { enabled: true, allowed_globs: [".chatgpt/codex-runs/**", "src/**"] },
      operations: { enabled: true, git_stage_enabled: true, git_commit_enabled }
    }],
    delegation_runner: { enabled: true, repos: ["fixture"], control_plane: { executable: plane.executablePath } }
  });
  const allowed = await registryFor(true);
  const revoked = await registryFor(false);
  const request = {
    repo_id: "fixture", prompt: "分阶段提交修改，不要推送。", runner: { requested_runner: "codex_app_server" },
    authorization_scope: ["src/**"], git_commit: true
  };
  const prepared = await prepareCodexTaskHandler(request, { registry: allowed });
  expect(prepared.structuredContent).toMatchObject({ authorization: { git: { commit: true, push: false, dangerous: false } } });
  await expect(writeCodexTaskHandler(request, { registry: revoked })).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code: "RUNNER_POLICY_BLOCKED" } }
  });
  const submit = async (registry: RootRegistry) => {
    const result = await writeCodexTaskHandler(request, { registry: allowed });
    const written = toolContracts.repo_write_codex_task.output.parse(result.structuredContent);
    const input = { repoId: request.repo_id, runId: written.run_id };
    const consumer = new DelegationConsumer({ registry, controlPlane: { executablePath: plane.executablePath } });
    onTestFinished(() => consumer.close());
    await consumer.claim(input);
    const { status } = await consumer.submitClaimed(input);
    return { consumer, input, status };
  };
  expect((await submit(revoked)).status.status).toBe("failed");
  expect((await plane.readCalls()).some(({ name }) => name === "codex_submit_task")).toBe(false);
  const { consumer, input, status } = await submit(allowed);
  expect(status.status).toBe("running");
  const before = await plane.readCalls();
  const steer = { repo_id: request.repo_id, run_id: input.runId, message: "Continue." };
  await expect(steerCodexTurnHandler(steer, { registry: revoked })).resolves.toMatchObject({
    isError: true, structuredContent: { error: { code: "RUNNER_POLICY_BLOCKED" } }
  });
  expect(await plane.readCalls()).toEqual(before);
  expect(git("rev-parse", "HEAD")).toBe(initial);

  // Git is real; only the model and Plane are fixtures.
  const file = "src/阶段 one.ts";
  await writeFile(join(root, file), "export const n = 1;\n");
  git("add", "--", file);
  commit("scoped change");
  const head = git("rev-parse", "HEAD");
  expect(head).not.toBe(initial);
  const terminal = await consumer.pollSubmitted(input);
  expect(terminal.status).toMatchObject({
    status: "completed", head_before: initial, head_after: head, changed_paths: [file],
    execution: { artifacts: [{ path: file, sha256: expect.stringMatching(/^[a-f0-9]{64}$/) }] }
  });
  expect(git("rev-parse", "HEAD")).toBe(head);
});

test.for([
  {
    requested_runner: "codex_app_server",
    options: { model: "fixture-model", reasoning_effort: "high", sandbox: "read-only", approval_policy: "on-request" }
  },
  {
    requested_runner: "pi_rpc",
    options: { provider: "fixture", model_id: "fixture-model", thinking_level: "low" }
  }
])("MCP queues a raw prompt with its scope and $requested_runner settings intact", { timeout: 30_000 }, async ({ requested_runner, options }, { onTestFinished }) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "prompt-intake-")));
  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, "repo");
  await mkdir(root);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "initial");
  const plane = await createFakeControlPlane({
    directory: dir,
    statusSequence: ["running", "interrupted"], recommendedPollAfterSeconds: 0,
    piProject: requested_runner === "pi_rpc" ? { id: "mock-pi", cwd: root } : undefined
  });
  const registry = await RootRegistry.fromConfig({
    repos: [{
      repo_id: "fixture", display_name: "Fixture", root, pi_project_id: "mock-pi",
      writes: { enabled: true, allowed_globs: [".chatgpt/codex-runs/**", "src/**"] }
    }],
    delegation_runner: { enabled: true, repos: ["fixture"], control_plane: { executable: plane.executablePath } }
  });
  const server = createMcpServer({ registry });
  const client = new Client({ name: "prompt-intake-test", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  onTestFinished(async () => { await client.close(); await server.close(); });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const { tools } = await client.listTools();
  const input = {
    repo_id: "fixture", prompt: "请检查项目结构并报告发现，不修改文件。",
    authorization_scope: ["src/**"], runner: { mode: "queued", requested_runner, max_runtime_ms: 300_000, ...options }
  };
  const writeSchema = tools.find((tool) => tool.name === "repo_write_codex_task")!.inputSchema;
  expect(writeSchema.properties).toHaveProperty("prompt");
  expect(writeSchema.required).toEqual(["repo_id", "prompt", "runner"]);
  expect(writeSchema.properties).not.toHaveProperty("task_kind");
  expect(writeSchema.properties).not.toHaveProperty("technical_acceptance_criteria");
  const forbidden = await client.callTool({
    name: "repo_write_codex_task", arguments: { ...input, authorization_scope: ["outside/**"] }
  });
  expect(forbidden).toMatchObject({ isError: true, structuredContent: { error: { code: "WRITE_NOT_ALLOWED_GLOB" } } });
  const preview = await client.callTool({ name: "repo_prepare_codex_task", arguments: input });
  const prepared = toolContracts.repo_prepare_codex_task.output.parse(preview.structuredContent);
  const response = await client.callTool({
    name: "repo_write_codex_task", arguments: { ...input, run_id: prepared.run_id }
  });
  const written = toolContracts.repo_write_codex_task.output.parse(response.structuredContent);
  expect(written).toMatchObject({ run_id: prepared.run_id, authorization: prepared.authorization });
  expect(written.written_paths).toEqual([written.prompt_path, written.manifest_path]);
  expect(await readFile(join(root, written.prompt_path), "utf8")).toContain(input.prompt);
  expect(await plane.readLaunches()).toEqual([]);

  const scan = await new DelegationRunDiscovery({ registry, repoIds: ["fixture"] }).scan();
  const candidate = scan.repos[0]!.candidates[0]!;
  expect(candidate).toMatchObject({
    kind: "queued", runId: written.run_id,
    run: { runner: input.runner, manifest: { task: input, authorization: { effective_scope: input.authorization_scope } } }
  });
  const consumer = new DelegationConsumer({
    registry, controlPlane: { executablePath: plane.executablePath, callTimeoutMs: 10_000 }
  });
  onTestFinished(() => consumer.close());
  await consumer.claim(candidate);
  await consumer.submitClaimed(candidate);
  const submit = (await plane.readCalls()).find(({ name }) => name === "codex_submit_task")!;
  expect(submit.args).toMatchObject({
    cwd: root, message: expect.stringContaining(written.prompt_path), ...options,
    ...(requested_runner === "pi_rpc" ? { runner: "pi_rpc", timeout_seconds: 300 } : {})
  });

  const cancel = async (runId = written.run_id) => {
    const result = await client.callTool({
      name: "repo_cancel_codex_task", arguments: { repo_id: input.repo_id, run_id: runId }
    });
    return toolContracts.repo_cancel_codex_task.output.parse(result.structuredContent);
  };
  const readRun = async (runId: string, revision?: number) => {
    const result = await client.callTool({
      name: "repo_agent_runs", arguments: {
        repo_id: input.repo_id, run_id: runId,
        ...(revision === undefined ? {} : { wait_after_revision: revision, wait_timeout_ms: 1_000 })
      }
    });
    return toolContracts.repo_agent_runs.output.parse(result.structuredContent).run!;
  };
  expect((await client.callTool({
    name: "repo_cancel_codex_task", arguments: { repo_id: input.repo_id, run_id: written.run_id, operation_id: "other" }
  })).isError).toBe(true);
  const before = await readRun(written.run_id);
  const receipt = await cancel();
  expect(receipt).toMatchObject({ status: "running", cancel_state: "requested", lease: "live" });
  expect(await cancel()).toEqual(receipt);
  const requested = await readRun(written.run_id, before.revision);
  expect(requested.revision).toBeGreaterThan(before.revision!);
  expect(requested.cancel).toMatchObject({ state: "requested", interrupt_attempts: 0, acknowledged_at: null });
  expect((await plane.readCalls()).some(({ name }) => name === "codex_interrupt_turn")).toBe(false);
  const stopped = await consumer.pollSubmitted(candidate);
  expect(stopped.status.status).toBe("interrupted");
  expect(stopped.status.execution).toMatchObject({ outcome: "interrupted", tests: "not_observed" });
  expect(await cancel()).toMatchObject({ status: "interrupted", cancel_state: "already_terminal" });
  const settled = await readRun(written.run_id, requested.revision);
  expect(settled.cancel).toEqual({
    state: "acked", reason: "cancel_requested", requested_at: receipt.requested_at,
    acknowledged_at: expect.any(String), interrupt_attempts: 1
  });
  expect((await plane.readCalls()).filter(({ name }) => name === "codex_interrupt_turn")).toEqual([
    { name: "codex_interrupt_turn", args: { operation_id: "operation-1" } }
  ]);

  const other = await client.callTool({
    name: "repo_write_codex_task", arguments: { repo_id: input.repo_id, runner: input.runner, prompt: "Cancel before claim" }
  });
  const queued = toolContracts.repo_write_codex_task.output.parse(other.structuredContent);
  const launches = await plane.readLaunches();
  const pending = await cancel(queued.run_id);
  expect(pending).toMatchObject({ cancel_state: "requested", lease: "none" });
  expect(await cancel(queued.run_id)).toEqual(pending);
  const target = { repoId: input.repo_id, runId: queued.run_id };
  const offline = new DelegationConsumer({ registry });
  onTestFinished(() => offline.close());
  await offline.claim(target);
  expect(await offline.submitClaimed(target)).toMatchObject({ submissionStopReason: "stopped", status: { status: "interrupted" } });
  expect(await readRun(queued.run_id)).toMatchObject({ effective_status: "interrupted", cancel: { interrupt_attempts: 0 } });
  expect(await plane.readLaunches()).toEqual(launches);
});
