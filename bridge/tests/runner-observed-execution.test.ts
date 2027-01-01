import { CodexResultService } from "../src/services/codex-result-service.js";
import { CodexReviewResultSchema } from "../src/contracts/codex-task.contract.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { writeHistoricalV3Run, runnerStatusBinding } from "./fixtures/delegation-v3-run-fixture.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { sha256 } from "../src/runtime/sha256.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import * as artifacts from "../src/delegation/safe-artifact.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { runSingleDelegation } from "../src/runner/single-run-entrypoint.js";
import { DelegationV3TaskService } from "../src/services/delegation-v3-task-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { WritePolicy } from "../src/services/write-policy.js";
import { DownloadFileResultSchema, MAX_CHUNK_BYTES } from "../src/contracts/file-transfer.contract.js";
import { FileTransferService } from "../src/services/file-transfer-service.js";
import { downloadFileHandler } from "../src/tools/handlers/developer.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map(removeRepoFixture));
});

function useDeliveryHome(home: string) {
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  expect(homedir()).toBe(home);
  return join(home, ".local", "state", "codex-workspace", "delivery");
}

async function setup(scenario: string, runner: "pi_rpc" | "codex_app_server" = "codex_app_server", revoked = false, nested = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "runner-receipt-")));
  dirs.push(directory);
  const root = join(directory, "repo");
  await mkdir(join(root, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const write = (path: string, text: string) => writeFile(join(root, path), text);
  const read = (path: string) => readFile(join(root, path), "utf8");
  git("init");
  await write("src/app.ts", "initial\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "initial");
  if (nested) git("worktree", "add", "--detach", "nested", "HEAD");
  await write("src/old.ts", "untouched dirty file\n");
  await write("src/app.ts", "already dirty\n");
  const plane = await createFakeControlPlane({
    directory, scenario, statusSequence: ["completed"], recommendedPollAfterSeconds: 0,
    piProject: runner === "pi_rpc" ? { id: "mock-pi", cwd: root } : undefined
  });
  const writes = { enabled: true, allowed_globs: ["src/**", ".chatgpt/codex-runs/**"] };
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root, pi_project_id: "mock-pi", writes: revoked ? { enabled: false } : writes }],
    delegation_runner: { enabled: true, repos: ["fixture"], control_plane: { executable: plane.executablePath } }
  });
  const sandbox = new PathSandbox(root);
  const task = await new DelegationV3TaskService(root, sandbox, new WritePolicy(writes)).write({
    repo_id: "fixture", prompt: "请修改项目，然后用自然语言报告。", authorization_scope: ["src/**"],
    runner: { mode: "queued", requested_runner: runner }
  });
  const runId = task.run_id;
  const paths = runPaths(runId);
  const input = { repo_id: task.repo_id, run_id: runId };
  const run = async (afterSubmit?: () => Promise<void>) => {
    if (afterSubmit) {
      const consumer = new DelegationConsumer({ registry, controlPlane: { executablePath: plane.executablePath } });
      const selection = { repoId: input.repo_id, runId };
      try {
        await consumer.claim(selection);
        await consumer.submitClaimed(selection);
        await afterSubmit();
        const observed = await consumer.pollSubmitted(selection);
        return observed.status;
      } finally {
        await consumer.close();
      }
    }
    await runSingleDelegation({
      configPath: "", repoId: task.repo_id, runId, executablePath: plane.executablePath
    }, registry);
    return (await new DelegationRunStore(root).readStatus(runId))!;
  };
  return { root, sandbox, input, git, write, read, run, paths, plane, registry, writes };
}

test.for([0, 1])("counts only %i actual changes alongside an existing nested checkout", async (count) => {
  const { run, write } = await setup("execution-ok", "codex_app_server", false, true);
  const status = await run(async () => {
    await write("nested/private.txt", "not part of this run");
    if (count) await write("src/new.ts", "part of the run");
  });
  expect(status).toMatchObject({
    status: "completed", changed_paths: count ? ["src/new.ts"] : [],
    execution: { git_diff: { truncated: false, changed_count: count } }
  });
  expect(status.warnings).not.toContain("RUNNER_PATHS_FILTERED");
  expect(status.warnings).not.toContain("RUNNER_DIFF_TRUNCATED");
});

test.for(["index", "worktree", "branch", "prompt", "permission"])("rejects a changed %s before attributing a queued Codex task", { timeout: 30_000 }, async (kind) => {
  const { root, run, plane, paths, git, write, input } = await setup("execution-ok", "codex_app_server", kind === "permission");
  if (kind === "index") git("add", "src/app.ts");
  if (kind === "branch") git("switch", "-c", "same-tip");
  if (kind === "worktree") await write("src/other.ts", "changed before execution");
  if (kind === "prompt") await write(paths.prompt_path, "replaced");
  expect(await run()).toMatchObject({ status: "failed", result_found: false, changed_paths: [] });
  const events = await new DelegationRunStore(root).readEvents(input.run_id, input.repo_id);
  expect(events.at(-1)?.summary).toBe(kind === "index" || kind === "worktree" || kind === "branch"
    ? "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION" : "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION");
  expect((await plane.readCalls()).some(({ name }) => name === "codex_submit_task")).toBe(false);
});

test("branch drift after dispatch preserves completion without attributing the other branch's files", async () => {
  const { run, git, write } = await setup("execution-ok");
  const status = await run(async () => {
    git("switch", "-c", "other");
    await write("src/unrelated.ts", "not from this task");
  });
  expect(status).toMatchObject({
    status: "completed", warnings: ["CODEX_BASELINE_BRANCH_MISMATCH"],
    changed_paths: [], execution: { artifacts: [], git_diff: null }
  });
  expect(status.head_before).toBe(status.head_after);
});

test.for(["pi_rpc", "codex_app_server"] as const)("records %s completion from observation, not model JSON", { timeout: 30_000 }, async (runner) => {
  const fixture = await setup("execution-ok", runner);
  const { sandbox, paths, git, read, write, run } = fixture;
  const status = await run(async () => {
    await write("src/app.ts", "staged content\n");
    git("add", "src/app.ts");
    await write("src/app.ts", "working tree\n");
    await write("src/new.ts", "new artifact\n");
    if (runner === "pi_rpc") await write(paths.result_json_path, "bogus agent JSON");
  });
  if (runner === "pi_rpc") expect(await read(paths.result_json_path)).toBe("bogus agent JSON");
  else await expect(read(paths.result_json_path)).rejects.toMatchObject({ code: "ENOENT" });
  const diff = await read(paths.run_dir + "/runner.diff.json");
  expect(status).toMatchObject({
    status: "completed", result_found: false, changed_paths: ["src/app.ts", "src/new.ts"],
    execution: {
      outcome: "completed", process_exit_code: 0, tests: "passed",
      session_result: { produced: true, source: "assistant" },
      artifacts: [
        { path: "src/app.ts", sha256: sha256("working tree\n") },
        { path: "src/new.ts", sha256: sha256("new artifact\n") }
      ],
      git_diff: { sha256: sha256(diff), truncated: false, changed_count: 2 },
      trusted_terminal: true,
      report: expect.stringContaining("已完成。")
    }
  });
  expect(JSON.parse(diff)).toMatchObject({
    worktree: expect.stringContaining("+working tree"), index: expect.stringContaining("+staged content")
  });
  await expect(sandbox.resolve(paths.run_dir + "/runner.diff.json")).rejects.toMatchObject({ code: "INTERNAL_ARTIFACT_BLOCKED" });
  expect(status.execution).not.toHaveProperty("result_sha256");
  expect(status).not.toHaveProperty("review_requirement");
  expect(status).not.toHaveProperty("validation");
  expect(status).not.toHaveProperty("commit");
  expect(JSON.stringify(status)).not.toMatch(/fixture_unsafe_secret|private command line|bogus agent/);
  expect(await run()).toEqual(status);
});

test.for([
  ["execution-red", "completed", "completed", "failed"],
  ["execution-truncated", "completed", "completed", "unknown"],
  ["execution-earlier-failed", "completed", "completed", "failed"],
  ["execution-earlier-not_observed", "completed", "completed", "passed"],
  ["execution-untrusted", "unknown", "unknown", "passed"],
  ["execution-failed", "failed", "failed", "passed"],
  ["execution-foreign", "completed", "completed", "passed"],
  ["valid", "completed", "completed", "not_observed"]
])("separates execution, tests and report identity: %s", { timeout: 30_000 }, async ([scenario, status, outcome, tests]) => {
  const { run } = await setup(scenario!);
  const terminal = await run();
  expect(terminal).toMatchObject({ status, execution: { outcome, tests } });
  if (scenario === "execution-foreign" || scenario === "valid") expect(terminal.execution!.report).toBeNull();
  if (scenario === "execution-failed") expect(terminal.execution!.process_exit_code).toBe(12);
});

test.skipIf(process.platform === "win32")("keeps terminal status readable when Git paths expand during JSON encoding", async () => {
  const { root, input, write, run } = await setup("execution-ok");
  const padded = "\u0001".repeat(230);
  const directory = "src/" + padded;
  const status = await run(async () => {
    await mkdir(join(root, directory));
    await Promise.all(Array.from({ length: 90 }, (_, i) => write(`${directory}/${padded}-${i}`, "artifact")));
  });
  const persisted = await new DelegationRunStore(root).readStatus(input.run_id);
  expect(persisted).toEqual(status);
  expect(persisted).toMatchObject({
    status: "completed", result_found: false,
    execution: { outcome: "completed", git_diff: { truncated: true, changed_count: 90 } }
  });
  expect(status.warnings).toContain("AGENT_RUN_STATUS_PATHS_TRUNCATED");
}, 30_000);

test.skipIf(process.platform === "win32")("rejects dangling evidence links instead of treating them as absent", async () => {
  const { root, paths } = await setup("execution-ok");
  await symlink("absent", join(root, paths.status_path));
  await expect(artifacts.readSafeRunArtifact(root, paths.status_path, 4096))
    .rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  await expect(artifacts.writeSafeRunJson(root, paths.status_path, {}))
    .rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
});

test("keeps a terminal observation but warns when artifact destinations are unsafe", async () => {
  const { root, paths, run } = await setup("execution-ok");
  const status = await run(async () => {
    await mkdir(join(root, paths.run_dir, "runner.diff.json"));
    await mkdir(join(root, paths.result_json_path));
  });
  expect(status).toMatchObject({ result_found: false, status: "completed", execution: { git_diff: null, outcome: "completed" } });
  expect(status.warnings).toEqual(expect.arrayContaining(["RUNNER_DIFF_UNAVAILABLE"]));
});

test("reports snapshot I/O errors without inventing a terminal failure", async () => {
  const { run, git, write: put } = await setup("execution-ok");
  const before = git("rev-parse", "HEAD").toString().trim();
  const write = artifacts.writeSafeRunJson;
  const result = await run(async () => {
    await put("src/clip.bin", "recorded output");
    git("add", "--", "src/clip.bin");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "add output");
    vi.spyOn(artifacts, "writeSafeRunJson").mockImplementation(async (root, path, value) => {
      if (path.endsWith("/runner.diff.json")) throw Object.assign(new Error("I/O"), { code: "EIO" });
      return write(root, path, value);
    });
  });
  const after = git("rev-parse", "HEAD").toString().trim();
  expect(after).not.toBe(before);
  expect(result).toMatchObject({
    status: "completed", warnings: ["RUNNER_DIFF_UNAVAILABLE"], head_before: before, head_after: after,
    execution: { git_diff: null, artifacts: [{ path: "src/clip.bin", sha256: sha256("recorded output") }] }
  });
});

test("queries and retries a pinned binary range after drift without changing the run or calling Plane", async () => {
  const { run, root, paths, input, plane, registry, read } = await setup("execution-ok");
  const path = "src/成品 视频.mp4";
  const file = join(root, path);
  const bytes = Buffer.alloc(MAX_CHUNK_BYTES + 7, Buffer.from([0xfe, 0x00, 0x42]));
  const digest = sha256(bytes);
  const status = await run(() => writeFile(file, bytes));
  expect(status).toMatchObject({
    status: "completed", execution: { artifacts: [{ path, sha256: digest }] }
  });
  const original = await read(paths.status_path);
  const calls = await plane.readCalls();
  expect(calls.filter(call => call.name === "codex_submit_task")).toHaveLength(1);
  const receipts = useDeliveryHome(dirname(root));
  const download = (args: object) => downloadFileHandler({ ...input, path, ...args }, { registry });
  const query = async () => DownloadFileResultSchema.parse((await download({ max_bytes: 0 })).structuredContent);
  expect(await query()).toMatchObject({
    run_id: input.run_id, path, sha256: digest, size_bytes: bytes.length, data_base64: "",
    delivery: { source_error: null, last_prepared_chunk: null, last_error: null }
  });
  const first = DownloadFileResultSchema.parse((await download({})).structuredContent);
  expect(first).toMatchObject({ next_offset: MAX_CHUNK_BYTES, complete: false, sha256: digest });
  const resume = { offset: first.next_offset, expected_sha256: digest };
  await writeFile(file, Buffer.alloc(bytes.length, 0x35));
  // A caller must not be able to substitute a new version, even on the first range.
  expect(await download({ expected_sha256: sha256(Buffer.alloc(bytes.length, 0x35)) }))
    .toMatchObject({ isError: true, structuredContent: { error: { code: "VALIDATION_ERROR" } } });
  for (const request of [{}, resume]) {
    expect(await download(request)).toMatchObject({
      isError: true, structuredContent: { error: { retryable: false, diagnostics: { reason: "FILE_CHANGED" } } }
    });
  }
  await unlink(file);
  const missing = await query();
  expect(missing).toMatchObject({
    path, sha256: digest, size_bytes: null, data_base64: "", complete: false,
    delivery: { source_error: "FILE_CHANGED",
      last_error: { code: "FILE_CHANGED", offset: resume.offset },
      last_prepared_chunk: { offset: 0, next_offset: resume.offset, chunk_sha256: first.chunk_sha256 } }
  });
  await writeFile(file, bytes);
  const last = DownloadFileResultSchema.parse((await download(resume)).structuredContent);
  expect(last).toMatchObject({ next_offset: bytes.length, complete: true, sha256: digest });
  expect(Buffer.concat([first, last].map(chunk => Buffer.from(chunk.data_base64, "base64")))).toEqual(bytes);
  expect(await query()).toMatchObject({
    size_bytes: bytes.length, delivery: { source_error: null, last_error: missing.delivery!.last_error,
      last_prepared_chunk: { offset: resume.offset, next_offset: bytes.length, chunk_sha256: last.chunk_sha256 } }
  });
  const names = await readdir(receipts);
  expect(names).toHaveLength(2);
  for (const name of names) {
    const receipt = await readFile(join(receipts, name), "utf8");
    expect(receipt.length).toBeLessThan(1024);
    expect(receipt).not.toContain(path);
    expect(receipt).not.toContain(last.data_base64);
  }
  expect(await read(paths.status_path)).toBe(original);
  expect(await plane.readCalls()).toEqual(calls);
}, 30_000);

test("keeps delivery receipts separate when two runs produce identical bytes at one path", async () => {
  const { run, root, input, sandbox, writes, plane, registry, write } = await setup("execution-ok");
  const path = "src/shared.png";
  const output = () => write(path, "same bytes");
  await run(output);
  await unlink(join(root, path));
  const second = await new DelegationV3TaskService(root, sandbox, new WritePolicy(writes)).write({
    repo_id: input.repo_id, prompt: "Rebuild the same output.", authorization_scope: ["src/**"],
    runner: { requested_runner: "codex_app_server" }
  });
  const consumer = new DelegationConsumer({ registry, controlPlane: { executablePath: plane.executablePath } });
  const selection = { repoId: input.repo_id, runId: second.run_id };
  try {
    await consumer.claim(selection);
    await consumer.submitClaimed(selection);
    await output();
    await consumer.pollSubmitted(selection);
  } finally {
    await consumer.close();
  }
  useDeliveryHome(dirname(root));
  const service = new FileTransferService(registry);
  const first = { ...input, path };
  const other = { ...first, run_id: second.run_id };
  const calls = await plane.readCalls();
  await service.download({ ...first, max_bytes: 3 });
  expect(await service.download({ ...other, max_bytes: 0 })).toMatchObject({
    sha256: sha256("same bytes"), delivery: { last_prepared_chunk: null, last_error: null }
  });
  await write(path, "different");
  await expect(service.download(other)).rejects.toMatchObject({ diagnostics: { reason: "FILE_CHANGED" } });
  await output();
  expect((await service.download({ ...first, max_bytes: 0 })).delivery).toMatchObject({
    last_prepared_chunk: { next_offset: 3 }, last_error: null
  });
  expect((await service.download({ ...other, max_bytes: 0 })).delivery).toMatchObject({
    last_prepared_chunk: null, last_error: { code: "FILE_CHANGED" }
  });
  expect(await plane.readCalls()).toEqual(calls);
}, 30_000);

test("run binding never grants new paths, trusts a foreign status, or skips the transfer scan", async () => {
  const { run, root, input, registry, paths, write } = await setup("execution-ok");
  const path = "src/output.txt";
  const secret = "password=synthetic-value";
  const status = await run(async () => {
    await write(path, secret);
    await write("outside.ts", "outside");
  });
  useDeliveryHome(dirname(root));
  const service = new FileTransferService(registry);
  await expect(service.download({ ...input, path })).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
  const query = await service.download({ ...input, path, max_bytes: 0 });
  expect(query).toMatchObject({ size_bytes: null, data_base64: "",
    delivery: { source_error: "SECRET_CANDIDATE_BLOCKED", last_error: { code: "SECRET_CANDIDATE_BLOCKED" } }
  });
  expect(JSON.stringify(query)).not.toContain(secret);
  const invalid = { code: "AGENT_RUN_ARTIFACT_INVALID" };
  for (const candidate of ["src/old.ts", "outside.ts", "src/.env"]) {
    await expect(service.download({ ...input, path: candidate, override_default_excludes: true })).rejects.toMatchObject(invalid);
  }
  const other = await RootRegistry.fromConfig({ repos: [{ repo_id: "other", display_name: "Other", root }] });
  await expect(new FileTransferService(other).download({ ...input, path, repo_id: "other" })).rejects.toMatchObject(invalid);
  await write(paths.status_path, JSON.stringify({ ...status, repo_id: "other" }));
  await expect(service.download({ ...input, path, max_bytes: 0 })).rejects.toMatchObject(invalid);
  await write(paths.status_path, JSON.stringify({ ...status, changed_paths: ["outside.ts"],
    execution: { ...status.execution, artifacts: [{ path: "outside.ts", sha256: sha256("outside") }] } }));
  await expect(service.download({ ...input, path: "outside.ts" })).rejects.toMatchObject(invalid);
}, 30_000);

test("damaged or exposed delivery storage cannot supply evidence or change the checkout", async () => {
  const { run, root, input, registry, write } = await setup("execution-failed");
  const file = { ...input, path: "src/notes.txt" };
  const status = await run(() => write(file.path, "partial output"));
  expect(status.status).toBe("failed");
  const service = new FileTransferService(registry);
  const receipts = useDeliveryHome(dirname(root));
  const chunk = await service.download(file);
  expect(chunk).toMatchObject({ data_base64: Buffer.from("partial output").toString("base64"), warnings: [] });
  const [name] = await readdir(receipts);
  const savedPath = join(receipts, name!);
  const receipt = JSON.parse(await readFile(savedPath, "utf8"));
  for (const damaged of [JSON.stringify({ ...receipt, key: sha256("another run") }), "x".repeat(1025)]) {
    await writeFile(savedPath, damaged);
    expect(await service.download({ ...file, max_bytes: 0 })).toMatchObject({
      warnings: ["DELIVERY_RECEIPT_UNAVAILABLE"], delivery: { last_prepared_chunk: null }
    });
  }
  useDeliveryHome(root);
  expect(await service.download(file)).toMatchObject({ ...chunk, warnings: ["DELIVERY_RECEIPT_UNAVAILABLE"] });
  await expect(readdir(join(root, ".local"))).rejects.toMatchObject({ code: "ENOENT" });
}, 30_000);

test("keeps scope failures separate and excludes sensitive and unauthorized content from saved patches", async () => {
  const { write, read, paths, run } = await setup("execution-ok");
  const status = await run(async () => {
    await write("outside.txt", "out of scope\n");
    await write("src/app.ts", "token=secret_value_goes_here\n");
  });
  expect(status).toMatchObject({
    status: "completed",
    execution: { outcome: "completed", git_diff: { truncated: true, changed_count: 2 } }
  });
  expect(status.warnings).toContain("RUNNER_PATHS_FILTERED");
  expect(await read(paths.run_dir + "/runner.diff.json")).not.toMatch(/secret_value_goes_here|outside.txt|out of scope/);
}, 30_000);

test("a file replaced by a directory cannot pull excluded children into a frozen patch", async () => {
  const { root, run, paths, write, read, git } = await setup("execution-ok");
  const status = await run(async () => {
    await unlink(join(root, "src/app.ts"));
    await mkdir(join(root, "src/app.ts"));
    await write("src/app.ts/.env", "private fixture bytes\n");
    git("add", "-f", "--", "src/app.ts");
  });
  expect(status).toMatchObject({ status: "completed", changed_paths: ["src/app.ts"] });
  expect(status.warnings).toContain("RUNNER_PATHS_FILTERED");
  const frozen = await read(paths.run_dir + "/runner.diff.json");
  expect(JSON.parse(frozen)).toMatchObject({ truncated: true, index: null, worktree: null });
  expect(frozen).not.toMatch(/private fixture bytes|\.env/);
}, 30_000);

test("a failed turn still freezes its own changes, report and test evidence", async () => {
  const { run, paths, write, read, git } = await setup("execution-failed");
  const status = await run(async () => {
    await write("src/app.ts", "changed during run A\n");
    git("add", "src/app.ts");
  });
  expect(status).toMatchObject({
    status: "failed", changed_paths: ["src/app.ts"],
    execution: { outcome: "failed", tests: "passed", process_exit_code: 12, report: expect.stringContaining("已完成") }
  });
  const snapshot = await read(paths.run_dir + "/runner.diff.json");
  expect(snapshot).toContain("+changed during run A");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "A");
  await write("src/app.ts", "changed during run B\n");
  expect(await run()).toEqual(status);
  expect(await read(paths.run_dir + "/runner.diff.json")).toBe(snapshot);
}, 30_000);

test("A's frozen evidence survives a commit and an overlapping B; missing evidence never falls back to Git", { timeout: 60_000 }, async () => {
  const { root, sandbox, input, git, write, run, paths, plane, registry, writes } = await setup("execution-red");
  await run(() => write("src/app.ts", "from A\n"));
  const reader = new CodexResultService(root);
  const first = await reader.review(input);
  expect(CodexReviewResultSchema.parse(first)).toMatchObject({
    status: "completed", execution: { tests: "failed", outcome: "completed" },
    changed_paths: ["src/app.ts"], git_diff: { worktree: expect.stringContaining("+from A") }
  });
  const runs = new AgentRunsService(root, sandbox);
  expect((await runs.read(input)).run?.result_presence).toEqual({ result_json: false, reviewable: true });
  git("add", "--", "src/app.ts");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "commit A");
  const b = await new DelegationV3TaskService(root, sandbox, new WritePolicy(writes)).write({
    repo_id: input.repo_id, prompt: "Change the same file", runner: { requested_runner: "codex_app_server" }
  });
  const consumer = new DelegationConsumer({ registry, controlPlane: { executablePath: plane.executablePath } });
  const selection = { repoId: input.repo_id, runId: b.run_id };
  try {
    await consumer.claim(selection);
    await consumer.submitClaimed(selection);
    await write("src/app.ts", "from B\n");
    await write("src/only-b.ts", "another change\n");
    await consumer.pollSubmitted(selection);
  } finally {
    await consumer.close();
  }
  expect((await reader.review({ ...input, run_id: b.run_id })).git_diff?.worktree).toContain("+from B");
  await write(paths.result_json_path, '{"status":"blocked","summary":"forged"}');
  expect(await reader.review(input)).toStrictEqual(first);
  expect((await runs.read(input)).run?.status?.changed_paths).toEqual(["src/app.ts"]);
  expect(JSON.stringify(first)).not.toMatch(/repo_git_recover|only-b|from B|verdict|acceptance/);
  await write(paths.run_dir + "/runner.diff.json", "{}");
  expect(await reader.review(input)).toMatchObject({
    status: "completed", git_diff: null, warnings: expect.arrayContaining(["RUNNER_DIFF_UNAVAILABLE"])
  });
});

test("reads stored historical facts without rewriting or grading an old run", async () => {
  const { root, write, read } = await setup("valid");
  const run_id = "2026-07-19T120000Z-legacy";
  const input = { repo_id: "fixture", run_id };
  const manifest = await writeHistoricalV3Run(root, run_id, "codex_app_server");
  const report = JSON.stringify({ ...input, status: "completed", summary: "as recorded", tests: ["failed"] });
  await write(manifest.result_json_path, report);
  await new DelegationRunStore(root).writeStatus({
    ...input, runner: "codex_app_server", status: "blocked_verification", ...runnerStatusBinding(run_id, 3),
    result_found: true, changed_paths: ["src/app.ts"], validation: { status: "failed" }
  });
  const statusPath = runPaths(run_id).status_path;
  const before = JSON.stringify({
    ...JSON.parse(await read(statusPath)), review_requirement: "technical_only",
    review: { instructions: ["Obsolete guidance from an earlier release."] }
  });
  await write(statusPath, before);
  const result = await new CodexResultService(root).review(input);
  expect(result).toMatchObject({
    historical: true, status: "blocked_verification", execution: null, git_diff: null,
    legacy_result: { status: "completed", summary: "as recorded", tests: ["failed"] }
  });
  expect(await read(manifest.result_json_path)).toBe(report);
  expect(await read(runPaths(run_id).status_path)).toBe(before);
});
