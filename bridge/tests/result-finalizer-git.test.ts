import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, test } from "vitest";
import {
  AgentRunnerEventSchema,
  AgentRunnerLockSchema,
  type AgentRunnerStatusInput
} from "../src/delegation/artifact-contracts.js";
import type { DelegationRunManifestV3 } from "../src/contracts/delegation-v3.contract.js";
import { DelegationRunStore, runPaths, type DelegationRunRecord } from "../src/delegation/run-store.js";
import { persistFinalizationDecision } from "../src/runner/git-evidence-finalizer.js";
import { ResultFinalizer } from "../src/runner/result-finalizer.js";
import { mapResultInspection, type ResultFinalizationDecision } from "../src/runner/status-mapper.js";
import { GitService } from "../src/services/git-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import {
  runnerStatusBinding,
  writeQueuedV3Run,
  writeV3Result
} from "./fixtures/delegation-v3-run-fixture.js";

const execFileAsync = promisify(execFile);
const tempRoots: string[] = [];
const SNAPSHOT_TIME = "2026-08-31T14:00:00.000Z";

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("Delegation v3 Git evidence finalization", () => {
  test("accepts a clean completion with no project changes", async () => {
    const fixture = await createRun("2026-08-31T140000Z-git-clean");
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status).toMatchObject({
      status: "completed",
      revision: 3,
      result_found: true,
      changed_paths: []
    });
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "result_detected",
      "completed"
    ]);
  });

  test("attributes a newly created in-scope path", async () => {
    const fixture = await createRun("2026-08-31T140001Z-git-new-path");
    await writeFile(join(fixture.root, "src", "new.ts"), "export const newPath = true;\n");
    const { decision } = await resultDecision(fixture, ["src/new.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("completed");
    expect(status.changed_paths).toEqual(["src/new.ts"]);
  });

  test("attributes a modified pre-existing dirty path when its state changed", async () => {
    const fixture = await createRun("2026-08-31T140002Z-git-preexisting-changed", { dirtyBaseline: true });
    await writeFile(join(fixture.root, "src", "preexisting.ts"), "export const preexisting = 'changed-by-run';\n");
    const { decision } = await resultDecision(fixture, ["src/preexisting.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("completed");
    expect(status.changed_paths).toEqual(["src/preexisting.ts"]);
  });

  test("preserves an unchanged pre-existing dirty path without attributing it", async () => {
    const fixture = await createRun("2026-08-31T140003Z-git-preexisting-unchanged", { dirtyBaseline: true });
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("completed");
    expect(status.changed_paths).toEqual([]);
  });

  test("blocks an unchanged claimed pre-existing path as ambiguous attribution", async () => {
    const fixture = await createRun("2026-08-31T140004Z-git-ambiguous", { dirtyBaseline: true });
    const { decision } = await resultDecision(fixture, ["src/preexisting.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status).toMatchObject({ status: "blocked_verification", result_found: true, changed_paths: [] });
    expect(status.warnings).toContain("CODEX_PREEXISTING_PATH_ATTRIBUTION_AMBIGUOUS");
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "result_detected",
      "adapter_event"
    ]);
  });

  test("blocks a newly observed path that RESULT.json did not report", async () => {
    const fixture = await createRun("2026-08-31T140005Z-git-unreported");
    await writeFile(join(fixture.root, "src", "unreported.ts"), "export const unreported = true;\n");
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.result_found).toBe(true);
    expect(status.warnings).toContain("CODEX_RESULT_CLAIM_MISMATCH");
  });

  test("blocks a claimed path that is not observed in the worktree", async () => {
    const fixture = await createRun("2026-08-31T140006Z-git-claimed-unobserved");
    const { decision } = await resultDecision(fixture, ["src/missing.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.result_found).toBe(true);
    expect(status.warnings).toContain("CODEX_RESULT_CLAIM_MISMATCH");
  });

  test("blocks an attributed path outside the effective authorization scope", async () => {
    const fixture = await createRun("2026-08-31T140007Z-git-out-of-scope");
    await mkdir(join(fixture.root, "docs"), { recursive: true });
    await writeFile(join(fixture.root, "docs", "out.ts"), "export const outOfScope = true;\n");
    const { decision } = await resultDecision(fixture, ["docs/out.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toContain("CODEX_SCOPE_OUT_OF_SCOPE_PATHS");
  });

  test("blocks an attributed path matching an effective forbidden pattern", async () => {
    const fixture = await createRun("2026-08-31T140008Z-git-forbidden", {
      forbiddenPaths: ["src/forbidden.ts"]
    });
    await writeFile(join(fixture.root, "src", "forbidden.ts"), "export const forbidden = true;\n");
    const { decision } = await resultDecision(fixture, ["src/forbidden.ts"]);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toContain("CODEX_SCOPE_FORBIDDEN_PATHS");
  });

  test("accepts a reported local commit on a clean worktree", async () => {
    const fixture = await createRun("2026-08-31T140016Z-git-commit");
    await writeFile(join(fixture.root, "src/app.ts"), "export const app = 2;\n");
    await git(fixture.root, ["commit", "-m", "app change", "--", "src/app.ts"]);
    const { decision } = await resultDecision(fixture, ["src/app.ts"]);

    const status = await persistFinalizationDecision({ ...fixture, decision });

    expect(status).toMatchObject({
      status: "completed",
      head_before: fixture.run.manifest.baseline.head_sha,
      head_after: (await git(fixture.root, ["rev-parse", "HEAD"])).trim(),
      worktree_fingerprint_after: "clean",
      changed_paths: ["src/app.ts"],
      warnings: []
    });
  });

  test("combines both sides of a committed rename with staged and unstaged work", async () => {
    const fixture = await createRun("2026-08-31T140017Z-git-mixed");
    await git(fixture.root, ["mv", "src/app.ts", "src/renamed.ts"]);
    await git(fixture.root, ["commit", "-m", "rename"]);
    await writeFile(join(fixture.root, "src/new.ts"), "export const value = 2;\n");
    await git(fixture.root, ["add", "src/new.ts"]);
    await writeFile(join(fixture.root, "src/preexisting.ts"), "export const value = 3;\n");
    const changed = ["src/app.ts", "src/new.ts", "src/preexisting.ts", "src/renamed.ts"];
    const { decision } = await resultDecision(fixture, changed);

    const status = await persistFinalizationDecision({ ...fixture, decision });

    expect(status).toMatchObject({ status: "completed", changed_paths: changed });
  });

  test("rejects forbidden control paths even when reverted before completion", async () => {
    const fixture = await createRun("2026-08-31T140018Z-git-transient");
    await writeFile(join(fixture.root, ".chatgpt/hidden"), "not project work");
    await git(fixture.root, ["add", "-f", ".chatgpt/hidden"]);
    await git(fixture.root, ["commit", "-m", "outside scope"]);
    await git(fixture.root, ["revert", "--no-edit", "HEAD"]);
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ ...fixture, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toEqual(expect.arrayContaining([
      "CODEX_SCOPE_OUT_OF_SCOPE_PATHS", "CODEX_SCOPE_FORBIDDEN_PATHS", "CODEX_RESULT_CLAIM_MISMATCH"
    ]));
  });

  test("does not treat a commit of unchanged pre-existing work as an agent edit", async () => {
    const fixture = await createRun("2026-08-31T140019Z-git-existing", { dirtyBaseline: true });
    await git(fixture.root, ["commit", "-m", "pre-existing work", "--", "src/preexisting.ts"]);
    const { decision } = await resultDecision(fixture, ["src/preexisting.ts"]);

    const status = await persistFinalizationDecision({ ...fixture, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toContain("CODEX_PREEXISTING_PATH_ATTRIBUTION_AMBIGUOUS");
  });

  test("blocks unreported committed changes", async () => {
    const fixture = await createRun("2026-08-31T140009Z-git-head-drift");
    await writeFile(join(fixture.root, "src", "app.ts"), "export const app = 'head drift';\n");
    await git(fixture.root, ["add", "--", "src/app.ts"]);
    await git(fixture.root, ["commit", "-m", "unrelated head drift"]);
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toContain("CODEX_RESULT_CLAIM_MISMATCH");
  });

  test("blocks a HEAD which no longer descends from the baseline", async () => {
    const fixture = await createRun("2026-08-31T140020Z-git-diverged");
    await git(fixture.root, ["commit", "--amend", "-m", "replace baseline"]);
    const { decision } = await resultDecision(fixture);

    const status = await persistFinalizationDecision({ ...fixture, decision });

    expect(status.status).toBe("blocked_verification");
    expect(status.warnings).toContain("CODEX_BASELINE_HEAD_MISMATCH");
  });

  test("maps a valid blocked RESULT to a failed runner terminal state", async () => {
    const fixture = await createRun("2026-08-31T140010Z-git-agent-blocked");
    const { decision } = await resultDecision(fixture, [], "blocked");

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status).toMatchObject({ status: "failed", revision: 3, result_found: true, changed_paths: [] });
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "result_detected",
      "failed"
    ]);
  });

  test("persists a missing-result decision as blocked verification without result detection", async () => {
    const fixture = await createRun("2026-08-31T140011Z-git-missing");
    const decision = mapResultInspection({ status: "missing", warnings: [] });

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status).toMatchObject({
      status: "blocked_verification",
      revision: 3,
      result_found: false,
      changed_paths: []
    });
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "adapter_event"
    ]);
  });

  test("persists an invalid-result decision as detected blocked verification", async () => {
    const fixture = await createRun("2026-08-31T140012Z-git-invalid");
    const decision = mapResultInspection({
      status: "invalid",
      reason: "result_invalid",
      warnings: ["RESULT_INVALID_WARNING"]
    });

    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect(status).toMatchObject({
      status: "blocked_verification",
      revision: 3,
      result_found: true,
      changed_paths: []
    });
    expect(status.warnings).toContain("RESULT_INVALID_WARNING");
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "result_detected",
      "adapter_event"
    ]);
  });

  test("persists terminal fields and bounded evidence events exactly", async () => {
    const fixture = await createRun("2026-08-31T140013Z-git-persistence", {
      initialWarnings: ["PRESERVE_EXISTING_WARNING"]
    });
    await writeFile(join(fixture.root, "src", "persisted.ts"), "export const persisted = true;\n");
    const { decision } = await resultDecision(fixture, ["src/persisted.ts"]);
    const status = await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });
    const currentGit = await new GitService(fixture.root).status();
    const currentFingerprint = await new GitService(fixture.root).worktreeFingerprint();

    expect(status).toMatchObject({
      status: "completed",
      revision: 3,
      started_at: SNAPSHOT_TIME,
      result_found: true,
      head_before: fixture.run.manifest.baseline.head_sha,
      head_after: currentGit.head_sha,
      worktree_fingerprint_before: fixture.run.manifest.baseline.worktree_fingerprint,
      worktree_fingerprint_after: currentFingerprint,
      changed_paths: ["src/persisted.ts"],
      warnings: ["PRESERVE_EXISTING_WARNING"]
    });
    expect(status.completed_at).not.toBeNull();
    expect(status.updated_at).toBe(status.completed_at);
    expect((await readEvents(fixture)).map(({ event_type }) => event_type)).toEqual([
      "claimed",
      "started",
      "result_detected",
      "completed"
    ]);
  });

  test("rejects an existing terminal status without changing lifecycle artifacts", async () => {
    const fixture = await createRun("2026-08-31T140014Z-git-terminal-rejection");
    await writeV3Result(fixture.root, fixture.runId);
    await writeTerminalStatus(fixture, "completed");
    const before = await snapshotLifecycle(fixture);
    const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);

    await expect(persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision })).rejects.toMatchObject({
      code: "RUNNER_POLICY_BLOCKED",
      diagnostics: { reason: "finalization_requires_running" }
    });

    const after = await snapshotLifecycle(fixture);
    expect(after).toHaveLength(before.length);
    for (let index = 0; index < before.length; index += 1) {
      expect(Buffer.compare(after[index]!, before[index]!)).toBe(0);
    }
  });

  test("does not mutate Git metadata or project files while persisting", async () => {
    const fixture = await createRun("2026-08-31T140015Z-git-no-mutation");
    const projectPath = join(fixture.root, "src", "no-mutation.ts");
    await writeFile(projectPath, "export const noMutation = true;\n");
    const { decision } = await resultDecision(fixture, ["src/no-mutation.ts"]);
    const beforeHead = (await git(fixture.root, ["rev-parse", "HEAD"])).trim();
    const beforeIndex = await readFile(join(fixture.root, ".git", "index"));
    const beforeGitStatus = await new GitService(fixture.root).status();
    const beforeProject = await readFile(projectPath);

    await persistFinalizationDecision({ root: fixture.root, run: fixture.run, decision });

    expect((await git(fixture.root, ["rev-parse", "HEAD"])).trim()).toBe(beforeHead);
    expect(await readFile(join(fixture.root, ".git", "index"))).toEqual(beforeIndex);
    expect(await new GitService(fixture.root).status()).toEqual(beforeGitStatus);
    expect(await readFile(projectPath)).toEqual(beforeProject);
  });
});

type CreateRunOptions = {
  dirtyBaseline?: boolean;
  authorizationScope?: string[];
  forbiddenPaths?: string[];
  initialWarnings?: string[];
};

type GitRunFixture = {
  root: string;
  runId: string;
  run: DelegationRunRecord & { manifest: DelegationRunManifestV3 };
};

async function createRun(runId: string, options: CreateRunOptions = {}): Promise<GitRunFixture> {
  const root = await mkdtemp(join(tmpdir(), "result-finalizer-git-"));
  tempRoots.push(root);
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, ".gitignore"), ".chatgpt/\n", "utf8");
  await writeFile(join(root, "src", "app.ts"), "export const app = 1;\n", "utf8");
  await writeFile(join(root, "src", "preexisting.ts"), "export const preexisting = 'baseline';\n", "utf8");
  await git(root, ["init"]);
  await git(root, ["config", "user.email", "test@example.com"]);
  await git(root, ["config", "user.name", "Test User"]);
  await git(root, ["add", "."]);
  await git(root, ["commit", "-m", "initial"]);
  if (options.dirtyBaseline) {
    await writeFile(join(root, "src", "preexisting.ts"), "export const preexisting = 'dirty-before-run';\n", "utf8");
  }

  await RootRegistry.fromConfig({
    repos: [{ repo_id: "fixture", display_name: "Git finalizer fixture", root }]
  });
  const gitService = new GitService(root);
  const baselineStatus = await gitService.status();
  const initialChangedPaths = uniquePaths(baselineStatus.files);
  const baseline = {
    head_sha: baselineStatus.head_sha,
    worktree_fingerprint: await gitService.worktreeFingerprint(),
    initial_changed_paths: initialChangedPaths,
    initial_path_states: await gitService.pathStates(initialChangedPaths)
  };
  await writeQueuedV3Run(root, runId, {
    runner: "codex_app_server",
    authorization_scope: options.authorizationScope ?? ["src/**"],
    forbidden_paths: options.forbiddenPaths ?? [],
    baseline
  });
  const run = await new DelegationRunStore(root).readRun(runId);
  if (run.manifest.schema_version !== 3) throw new Error("Expected a Delegation v3 run.");
  await writeRunningLifecycle(root, run, options.initialWarnings ?? []);
  return { root, runId, run: run as GitRunFixture["run"] };
}

async function writeRunningLifecycle(root: string, run: DelegationRunRecord, warnings: string[]): Promise<void> {
  const store = new DelegationRunStore(root);
  const binding = runnerStatusBinding(run.run_id, 3, run.manifest.schema_version === 3
    ? run.manifest.review_requirement
    : "technical_only");
  const input: Omit<AgentRunnerStatusInput, "schema_version" | "updated_at"> & { updated_at?: string } = {
    ...binding,
    repo_id: run.repo_id,
    run_id: run.run_id,
    runner: "codex_app_server",
    status: "running",
    revision: 2,
    started_at: SNAPSHOT_TIME,
    updated_at: SNAPSHOT_TIME,
    completed_at: null,
    result_found: false,
    head_before: null,
    head_after: null,
    worktree_fingerprint_before: null,
    worktree_fingerprint_after: null,
    changed_paths: [],
    validation: { status: "missing", profile: null, artifact_path: null },
    commit: { attempted: false, allowed: false, status: "skipped", commit_sha: null },
    warnings
  };
  await store.writeStatus(input);
  for (const [eventType, summary] of [
    ["claimed", "Run claimed for Git evidence finalization."],
    ["started", "Run started for Git evidence finalization."]
  ] as const) {
    const event = await store.appendEvent({
      repo_id: run.repo_id,
      run_id: run.run_id,
      event_type: eventType,
      timestamp: SNAPSHOT_TIME,
      summary
    });
    expect(AgentRunnerEventSchema.parse(event)).toEqual(event);
  }
  const lock = AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: run.repo_id,
    run_id: run.run_id,
    owner_id: "result-finalizer-git-test-owner",
    lease_token: "550e8400-e29b-41d4-a716-446655440000",
    pid: null,
    hostname: null,
    acquired_at: SNAPSHOT_TIME,
    updated_at: SNAPSHOT_TIME
  });
  await writeFile(join(root, runPaths(run.run_id).lock_path), `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

async function writeTerminalStatus(fixture: GitRunFixture, status: "completed" | "failed"): Promise<void> {
  const store = new DelegationRunStore(fixture.root);
  const current = await store.readStatus(fixture.runId);
  if (!current) throw new Error("Expected running status.");
  await store.writeStatus({
    ...current,
    status,
    revision: 3,
    updated_at: SNAPSHOT_TIME,
    completed_at: SNAPSHOT_TIME
  });
}

async function resultDecision(
  fixture: GitRunFixture,
  changedFiles: string[] = [],
  status: "completed" | "blocked" = "completed"
): Promise<{ decision: ResultFinalizationDecision }> {
  await writeV3Result(fixture.root, fixture.runId, { changed_files: changedFiles, status });
  const decision = await new ResultFinalizer(fixture.root).finalize(fixture.run);
  return { decision };
}

async function readEvents(fixture: GitRunFixture) {
  const raw = await readFile(join(fixture.root, runPaths(fixture.runId).events_path), "utf8");
  return raw.split(/\r?\n/).filter(Boolean).map((line) => AgentRunnerEventSchema.parse(JSON.parse(line)));
}

async function snapshotLifecycle(fixture: GitRunFixture): Promise<Buffer[]> {
  const paths = runPaths(fixture.runId);
  return Promise.all([
    readFile(join(fixture.root, paths.prompt_path)),
    readFile(join(fixture.root, paths.manifest_path)),
    readFile(join(fixture.root, paths.result_json_path)),
    readFile(join(fixture.root, paths.status_path)),
    readFile(join(fixture.root, paths.events_path)),
    readFile(join(fixture.root, paths.lock_path))
  ]);
}

function uniquePaths(files: Array<{ path: string; original_path?: string }>): string[] {
  return [...new Set(files.flatMap((file) => [file.original_path, file.path].filter((path): path is string => Boolean(path))))]
    .sort((left, right) => left.localeCompare(right));
}

async function git(root: string, args: string[]): Promise<string> {
  const result = await execFileAsync("git", args, {
    cwd: root,
    env: { PATH: process.env.PATH ?? "" },
    encoding: "utf8"
  });
  return result.stdout;
}
