import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { createMcpServer } from "../src/register.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { DelegationRunDiscovery } from "../src/runner/runner-discovery.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { toolContracts } from "../src/tools/contracts.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";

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
