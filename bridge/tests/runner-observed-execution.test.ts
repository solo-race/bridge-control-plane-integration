import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { runConnectGptCli } from "../src/cli/connect-gpt.js";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import * as artifacts from "../src/delegation/safe-artifact.js";
import { DelegationConsumer } from "../src/runner/delegation-consumer.js";
import { finalizeCompleted } from "../src/runner/git-evidence-finalizer.js";
import { runSingleDelegation } from "../src/runner/single-run-entrypoint.js";
import { CodexResultService } from "../src/services/codex-result-service.js";
import { CodexReviewAttestationService } from "../src/services/codex-review-attestation-service.js";
import { DelegationGateService } from "../src/services/delegation-gate-service.js";
import { FileWriter } from "../src/services/file-writer.js";
import { GitReviewService } from "../src/services/git-review-service.js";
import { GitOperationsService } from "../src/services/git-operations-service.js";
import { OperationsPolicy } from "../src/services/operations-policy.js";
import { recordUserAcceptance } from "../src/services/user-acceptance.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { sha256Text } from "../src/services/codex-task-policy.js";
import { DelegationV3TaskService } from "../src/services/delegation-v3-task-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { WritePolicy } from "../src/services/write-policy.js";
import { createFakeControlPlane } from "./fixtures/fake-control-plane-executable.js";
import { productSelection } from "./fixtures/delegation-v3-fixtures.js";

const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function setup(scenario: string, runner: "pi_rpc" | "codex_app_server" = "codex_app_server", criteria?: string[], enforce = false) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "runner-receipt-")));
  dirs.push(directory);
  const root = join(directory, "repo");
  await mkdir(join(root, "src"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  const write = (path: string, text: string) => writeFile(join(root, path), text);
  const read = (path: string) => readFile(join(root, path), "utf8");
  git("init");
  if (enforce) {
    const { primary_user, ...contract } = productSelection().snapshot;
    await mkdir(join(root, "docs"));
    await write("docs/ROADMAP.md", "Test governance.");
    await write("docs/product-contract.json", JSON.stringify({
      ...contract, primary_users: [primary_user], governance: { ...contract.governance, mode: "enforce" }
    }));
    git("config", "user.name", "Fixture");
    git("config", "user.email", "fixture@example.test");
  }
  await write("src/app.ts", "initial\n");
  git("add", ".");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "initial");
  await write("src/old.ts", "untouched dirty file\n");
  await write("src/app.ts", "already dirty\n");
  const plane = await createFakeControlPlane({
    directory, scenario, statusSequence: ["completed"], recommendedPollAfterSeconds: 0,
    piProject: runner === "pi_rpc" ? { id: "mock-pi", cwd: root } : undefined
  });
  const writes = { enabled: true, allowed_globs: [".chatgpt/codex-runs/**"] };
  const registry = await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root, pi_project_id: "mock-pi", writes }],
    delegation_runner: { enabled: true, repos: ["fixture"], control_plane: { executable: plane.executablePath } }
  });
  const sandbox = new PathSandbox(root);
  const task = await new DelegationV3TaskService(root, sandbox, new WritePolicy(writes)).write({
    repo_id: "fixture", prompt: "请修改项目，然后用自然语言报告。", authorization_scope: ["src/**"],
    technical_acceptance_criteria: criteria,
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
        expect(observed.stopReason).toBe("completed_observed");
        return await finalizeCompleted(observed);
      } finally {
        await consumer.close();
      }
    }
    await runSingleDelegation({
      configPath: "", repoId: task.repo_id, runId, executablePath: plane.executablePath
    }, registry);
    return (await new DelegationRunStore(root).readStatus(runId))!;
  };
  return { root, sandbox, input, git, write, read, run, paths, plane, policy: new WritePolicy(writes) };
}

test.for(["index", "worktree", "prompt", "gate"])("rejects a changed %s before attributing a queued Codex task", { timeout: 30_000 }, async (kind) => {
  const { root, run, plane, paths, git, write, input } = await setup("execution-ok");
  if (kind === "index") git("add", "src/app.ts");
  if (kind === "worktree") await write("src/other.ts", "changed before execution");
  if (kind === "prompt") await write(paths.prompt_path, "replaced");
  if (kind === "gate") await write(paths.run_dir + "/review-gate.json", "{}");
  expect(await run()).toMatchObject({ status: "failed", result_found: false, changed_paths: [] });
  const events = await new DelegationRunStore(root).readEvents(input.run_id, input.repo_id);
  expect(events.at(-1)?.summary).toBe(kind === "index" || kind === "worktree"
    ? "CODEX_BASELINE_CHANGED_BEFORE_SUBMISSION" : "RUNNER_HANDOFF_CHANGED_BEFORE_SUBMISSION");
  expect((await plane.readCalls()).some(({ name }) => name === "codex_submit_task")).toBe(false);
});

test.for(["pi_rpc", "codex_app_server"] as const)("records %s completion from observation, not model JSON", { timeout: 30_000 }, async (runner) => {
  const fixture = await setup("execution-ok", runner);
  const { root, sandbox, paths, git, read, write, run } = fixture;
  const status = await run(async () => {
    await write("src/app.ts", "staged content\n");
    git("add", "src/app.ts");
    await write("src/app.ts", "working tree\n");
    await write("src/new.ts", "new artifact\n");
    if (runner === "pi_rpc") await write(paths.result_json_path, "bogus agent JSON");
  });
  const result = await read(paths.result_json_path);
  const diff = await read(paths.run_dir + "/runner.diff.json");
  expect(status).toMatchObject({
    status: "completed", result_found: true, changed_paths: ["src/app.ts", "src/new.ts"],
    validation: { status: "missing" }, commit: { attempted: false, allowed: false },
    execution: {
      outcome: "completed", process_exit_code: 0, tests: "passed",
      session_result: { produced: true, source: "assistant" },
      artifacts: [
        { path: "src/app.ts", sha256: sha256Text("working tree\n") },
        { path: "src/new.ts", sha256: sha256Text("new artifact\n") }
      ],
      git_diff: { sha256: sha256Text(diff), truncated: false, changed_count: 2 },
      result_sha256: sha256Text(result),
      report: expect.stringContaining("已完成。")
    }
  });
  expect(JSON.parse(diff)).toMatchObject({
    worktree: expect.stringContaining("+working tree"), index: expect.stringContaining("+staged content")
  });
  await expect(sandbox.resolve(paths.run_dir + "/runner.diff.json")).rejects.toMatchObject({ code: "INTERNAL_ARTIFACT_BLOCKED" });
  expect(JSON.parse(result)).toMatchObject({
    summary: status.execution!.report, changed_files: status.changed_paths,
    tests: ["pnpm test: succeeded (exit 0)"], connected_changes: []
  });
  const detail = await new AgentRunsService(root, sandbox).read(fixture.input);
  expect(detail.run?.status?.execution).toEqual(status.execution);
  expect(JSON.stringify([detail, status, result])).not.toMatch(/fixture_unsafe_secret|private command line|bogus agent/);
  expect(await run()).toEqual(status);
});

test.for([
  ["execution-red", "completed", "completed", "failed"],
  ["execution-truncated", "completed", "completed", "unknown"],
  ["execution-earlier-failed", "completed", "completed", "failed"],
  ["execution-earlier-not_observed", "completed", "completed", "passed"],
  ["execution-untrusted", "blocked_verification", "unknown", "passed"],
  ["execution-failed", "failed", "failed", "passed"],
  ["execution-foreign", "completed", "completed", "passed"],
  ["valid", "completed", "completed", "not_observed"]
])("separates execution, tests and report identity: %s", { timeout: 30_000 }, async ([scenario, status, outcome, tests]) => {
  const { run } = await setup(scenario!);
  const terminal = await run();
  expect(terminal).toMatchObject({ status, execution: { outcome, tests }, commit: { allowed: false } });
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
  expect(status.warnings).toContain("RUNNER_RECEIPT_UNREPRESENTABLE");
}, 30_000);

test("distinguishes absent evidence from malformed runner and operator records", async () => {
  const { root, sandbox, paths, input, write } = await setup("execution-ok");
  const service = new CodexResultService(sandbox, new GitReviewService(root), root);
  expect(await service.review(input)).toMatchObject({ outcomes: { execution: "unknown", user_acceptance: "pending" } });
  const decision = paths.run_dir + "/user-acceptance.json";
  await write(decision, "{}");
  await expect(service.review(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  await rm(join(root, decision));
  await write(paths.status_path, "{");
  await expect(service.review(input)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
});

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
  expect(status).toMatchObject({ result_found: false, execution: { git_diff: null, result_sha256: null } });
  expect(status.warnings).toEqual(expect.arrayContaining(["RUNNER_DIFF_UNAVAILABLE", "RUNNER_RECEIPT_WRITE_FAILED"]));
});

test.for(["runner.diff.json", "RESULT.json"])("surfaces unexpected failures writing %s", async (name) => {
  const { run } = await setup("execution-ok");
  const fault = name === "runner.diff.json" ? new TypeError("unexpected") : Object.assign(new Error("I/O"), { code: "EIO" });
  const write = artifacts.writeSafeRunJson;
  await expect(run(async () => {
    vi.spyOn(artifacts, "writeSafeRunJson").mockImplementation(async (root, path, value) => {
      if (path.endsWith("/" + name)) throw fault;
      return write(root, path, value);
    });
  })).rejects.toBe(fault);
});

test("keeps scope failures separate and excludes sensitive and unauthorized content from saved patches", async () => {
  const { write, read, paths, run } = await setup("execution-ok");
  const status = await run(async () => {
    await write("outside.txt", "out of scope\n");
    await write("src/app.ts", "token=secret_value_goes_here\n");
  });
  expect(status).toMatchObject({
    status: "blocked_verification",
    execution: { outcome: "completed", git_diff: { truncated: true, changed_count: 2 } }
  });
  expect(status.warnings).toContain("CODEX_SCOPE_OUT_OF_SCOPE_PATHS");
  expect(await read(paths.run_dir + "/runner.diff.json")).not.toMatch(/secret_value_goes_here|outside.txt|out of scope/);
}, 30_000);

test("review and Git gate use only the runner's bound result, including the index on a dirty baseline", async () => {
  const { root, sandbox, paths, input, read, write, run, git, policy } = await setup("execution-ok");
  const gitReview = new GitReviewService(root);
  const review = () => new CodexResultService(sandbox, gitReview, root).review(input);
  const gate = () => new DelegationGateService(root).evaluate({
    repo_id: input.repo_id, operation: "stage", paths: ["src/app.ts"]
  });
  await write(paths.result_json_path, "untrusted model output");
  expect(await review()).toMatchObject({ result_found: false, warnings: expect.arrayContaining(["RUNNER_RECEIPT_MISMATCH"]) });
  const status = await run(async () => { git("add", "src/app.ts"); });
  const receipt = await read(paths.result_json_path);
  const reviewed = await review();
  expect(reviewed).toMatchObject({
    result_found: true, scope_evidence: { attributed_paths: ["src/app.ts"] },
    acceptance_evidence: { binding_available: false, all_passed: false },
    technical_acceptance_evidence: { binding_available: false, all_passed: false },
    review_state: { status: "available", result_sha256: status.execution!.result_sha256 },
    technical_readiness: { status: "passed", checks: { connected_changes: "not_applicable", technical_acceptance: "not_applicable" } }
  });
  if (reviewed.review_state.status !== "available") throw new Error("Expected bound receipt");
  await new CodexReviewAttestationService(root, sandbox, gitReview, policy).write({
    ...input, expected_review_state_sha256: reviewed.review_state.state_sha256,
    product_verdict: "not_applicable", rationale: "Reviewed the indexed change."
  });
  expect((await gate()).status).toBe("passed");
  expect((await review()).outcomes).toEqual({
    execution: "completed", tests: "passed", user_acceptance: "pending", runner_commit_allowed: false
  });
  await expect(new FileWriter(root, sandbox, policy).write({
    path: paths.status_path, content: "{}", action: "write"
  })).rejects.toMatchObject({ code: "INTERNAL_ARTIFACT_BLOCKED" });

  await write(paths.result_json_path, receipt.replace("已完成", "forged"));
  expect(await review()).toMatchObject({
    result_found: false, technical_readiness: { status: "incomplete" },
    review_attestation: { status: "stale" }, warnings: expect.arrayContaining(["RUNNER_RECEIPT_MISMATCH"])
  });
  const detail = await new AgentRunsService(root, sandbox).read(input);
  expect(detail.run?.result_presence).toEqual({ result_json: true, reviewable: false });
  expect(detail.next_tool_payloads).not.toHaveProperty("repo_codex_review");
  expect((await gate()).status).toBe("advisory");

  await write(paths.result_json_path, receipt);
  await write(paths.status_path, JSON.stringify({ ...status, status: "running" }));
  expect((await review()).result_found).toBe(false);
  expect((await gate()).status).toBe("advisory");

  await write(paths.status_path, JSON.stringify(status));
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-m", "later");
  expect(await review()).toMatchObject({
    technical_readiness: { checks: { baseline: "failed" } }, review_loop: { status: "blocked" },
    warnings: expect.arrayContaining(["CODEX_BASELINE_HEAD_MISMATCH"])
  });
}, 30_000);

test("later work on other paths is not attributed to a completed run or its user decision", async () => {
  const { root, sandbox, input, write, run, policy } = await setup("execution-ok");
  await run(async () => { await write("src/app.ts", "reviewed\n"); });
  const gitReview = new GitReviewService(root);
  const review = () => new CodexResultService(sandbox, gitReview, root).review(input);
  const first = await review();
  if (first.review_state.status !== "available") throw new Error("Expected bound receipt");
  const state = first.review_state.state_sha256;
  await recordUserAcceptance(root, policy, first, state, "accepted");
  await new CodexReviewAttestationService(root, sandbox, gitReview, policy).write({
    ...input, expected_review_state_sha256: state, product_verdict: "not_applicable", rationale: "Reviewed src/app.ts."
  });
  await write("outside.txt", "created later\n");
  await write("src/old.ts", "changed after the run\n");
  expect(await review()).toMatchObject({
    scope_evidence: {
      attributed_paths: ["src/app.ts"], unattributed_paths: ["outside.txt", "src/old.ts"],
      observed_but_unreported: [], out_of_scope_paths: []
    },
    technical_readiness: { status: "passed" },
    review_state: { state_sha256: state }, review_attestation: { status: "valid" },
    outcomes: { user_acceptance: "accepted" }
  });
  await write("src/app.ts", "already dirty\n");
  expect(await review()).toMatchObject({
    scope_evidence: { claimed_but_not_observed: ["src/app.ts"] },
    technical_readiness: { status: "failed" }, review_attestation: { status: "stale" },
    outcomes: { user_acceptance: "stale" }
  });
}, 30_000);

test("a reviewed prompt can stage and commit the reviewed bytes, never an unrelated index version", async () => {
  const { root, sandbox, input, run, git, policy, write } = await setup("execution-ok", "codex_app_server", undefined, true);
  const paths = ["src/app.ts", "src/new.ts"];
  await run(async () => {
    for (const path of paths) await write(path, "export const reviewed = true;\n");
  });
  const operations = new OperationsPolicy({ enabled: true, git_stage_enabled: true, git_commit_enabled: true });
  const service = new GitOperationsService(root, operations);
  const gitReview = new GitReviewService(root, operations);
  const review = () => new CodexResultService(sandbox, gitReview, root).review(input);
  const first = await review();
  if (first.review_state.status !== "available") throw new Error("Expected review state.");
  const state = first.review_state.state_sha256;
  const request = { repo_id: input.repo_id, expected_head_sha: first.review_state.head_sha };
  await recordUserAcceptance(root, policy, first, state, "accepted");
  await expect(service.stage({ ...request, paths })).rejects.toMatchObject({ code: "DELEGATION_REVIEW_GATE_BLOCKED" });
  await new CodexReviewAttestationService(root, sandbox, gitReview, policy).write({
    ...input, expected_review_state_sha256: state, product_verdict: "not_applicable", rationale: "Reviewed the actual diff."
  });
  await service.stage({ ...request, paths });
  const commit = { ...request, message: "Commit reviewed work", expected_staged_paths: paths, dry_run: true };
  await expect(service.commit(commit)).resolves.toMatchObject({ committed_paths: paths });
  expect((await review()).outcomes?.user_acceptance).toBe("accepted");
  await write("src/new.ts", "unreviewed\n");
  git("add", "src/new.ts");
  await write("src/new.ts", "export const reviewed = true;\n");
  await expect(service.commit(commit)).rejects.toMatchObject({ code: "DELEGATION_REVIEW_GATE_BLOCKED" });
  expect((await review()).outcomes?.user_acceptance).toBe("stale");
  git("restore", "--staged", "--", ...paths);
  const committed = await service.stageCommit({ ...request, paths, message: commit.message });
  expect(committed.committed_paths).toEqual(paths);
  expect(git("show", "HEAD:src/new.ts").toString()).toBe("export const reviewed = true;\n");
}, 30_000);

test("optional technical criteria do not require model assertions or count as automatically verified", async () => {
  const { root, sandbox, input, run, policy } = await setup("valid", "codex_app_server", ["Report the outcome clearly."]);
  await run();
  const gitReview = new GitReviewService(root);
  const review = await new CodexResultService(sandbox, gitReview, root).review(input);
  expect(review).toMatchObject({
    outcomes: { execution: "completed", tests: "not_observed", user_acceptance: "pending" },
    technical_readiness: { checks: { technical_acceptance: "unavailable" } },
    technical_acceptance_evidence: { missing_ids: ["TAC-1"], all_passed: false }
  });
  if (review.review_state.status !== "available") throw new Error("Expected review state.");
  const result = await new CodexReviewAttestationService(root, sandbox, gitReview, policy).write({
    ...input, expected_review_state_sha256: review.review_state.state_sha256,
    product_verdict: "not_applicable", rationale: "Reviewed the task and Git evidence separately."
  });
  expect(result.review_requirement).toBe("technical_only");
}, 30_000);

test("only an explicit local decision records user acceptance and it expires with the reviewed state", async () => {
  const { root, sandbox, paths, input, write, run, policy } = await setup("execution-red");
  await run(async () => { await write("src/app.ts", "changed\n"); });
  const review = () => new CodexResultService(sandbox, new GitReviewService(root), root).review(input);
  const first = await review();
  if (first.review_state.status !== "available") throw new Error("Expected bound receipt");
  const state = first.review_state.state_sha256;
  const config = join(root, "..", "repo.json");
  const repo = { repo_id: input.repo_id, display_name: "fixture", root };
  const stdout: string[] = [];
  const stderr: string[] = [];
  const decide = (action: string, sha: string) => runConnectGptCli([
    "runner", action, "--config", config, "--repo", input.repo_id, "--run", input.run_id, "--state", sha
  ], { cwd: root, env: {}, stdout: line => stdout.push(line), stderr: line => stderr.push(line) });
  await writeFile(config, JSON.stringify({ repos: [repo] }));
  expect(await decide("accept", state)).toBe(1);
  expect(stderr.pop()).toMatch(/disabled/);
  await writeFile(config, JSON.stringify({ repos: [{ ...repo, writes: policy.config }] }));
  expect(await decide("accept", "0".repeat(64))).toBe(1);
  expect((await review()).outcomes?.user_acceptance).toBe("pending");
  expect(await decide("reject", state)).toBe(0);
  expect((await review()).outcomes?.user_acceptance).toBe("rejected");
  expect(await decide("accept", state)).toBe(0);
  expect(JSON.parse(stdout.at(-1)!)).toMatchObject({ decision: "accepted", state_sha256: state });
  const accepted = await review();
  expect(accepted.outcomes).toEqual({
    execution: "completed", tests: "failed", user_acceptance: "accepted", runner_commit_allowed: false
  });
  expect(accepted.review_attestation.status).toBe("missing");
  await expect(sandbox.resolve(paths.run_dir + "/user-acceptance.json")).rejects.toMatchObject({ code: "INTERNAL_ARTIFACT_BLOCKED" });
  await write("src/app.ts", "different\n");
  expect((await review()).outcomes?.user_acceptance).toBe("stale");
  expect(await decide("accept", state)).toBe(1);
}, 30_000);
