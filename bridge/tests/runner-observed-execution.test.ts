import { CodexResultService } from "../src/services/codex-result-service.js";
import { CodexReviewResultSchema } from "../src/contracts/codex-task.contract.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { writeHistoricalV3Run, runnerStatusBinding } from "./fixtures/delegation-v3-run-fixture.js";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map(removeRepoFixture));
});

async function setup(scenario: string, runner: "pi_rpc" | "codex_app_server" = "codex_app_server", revoked = false) {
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

test.for(["index", "worktree", "prompt", "permission"])("rejects a changed %s before attributing a queued Codex task", { timeout: 30_000 }, async (kind) => {
  const { root, run, plane, paths, git, write, input } = await setup("execution-ok", "codex_app_server", kind === "permission");
  if (kind === "index") git("add", "src/app.ts");
  if (kind === "worktree") await write("src/other.ts", "changed before execution");
  if (kind === "prompt") await write(paths.prompt_path, "replaced");
  expect(await run()).toMatchObject({ status: "failed", result_found: false, changed_paths: [] });
  const events = await new DelegationRunStore(root).readEvents(input.run_id, input.repo_id);
  expect(events.at(-1)?.summary).toBe(kind === "index" || kind === "worktree"
    ? "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION" : "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION");
  expect((await plane.readCalls()).some(({ name }) => name === "codex_submit_task")).toBe(false);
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
  const { run } = await setup("execution-ok");
  const write = artifacts.writeSafeRunJson;
  const result = await run(async () => {
    vi.spyOn(artifacts, "writeSafeRunJson").mockImplementation(async (root, path, value) => {
      if (path.endsWith("/runner.diff.json")) throw Object.assign(new Error("I/O"), { code: "EIO" });
      return write(root, path, value);
    });
  });
  expect(result).toMatchObject({ status: "completed", warnings: ["RUNNER_DIFF_UNAVAILABLE"] });
});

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
