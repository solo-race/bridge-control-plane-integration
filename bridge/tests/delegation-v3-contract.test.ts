import { expect, test } from "vitest";
import {
  DelegationTaskV3ToolInputSchema, DelegationTaskV3WriteToolInputSchema
} from "../src/contracts/delegation-v3.contract.js";
import { parseCodexRunManifest } from "../src/services/codex-run-manifest.js";
import { hashCanonical } from "../src/services/product-contract-service.js";

const runId = "2026-07-18T230000Z-sample";
const input = {
  repo_id: "fixture",
  prompt: "  请查阅日志。\r\n\n",
  runner: { requested_runner: "codex_app_server" }
};

test("raw delegation is queued, preserves the request and takes no governance form", () => {
  expect(DelegationTaskV3ToolInputSchema.parse(input)).toEqual({
    ...input, runner: { ...input.runner, mode: "queued" }, forbidden_paths: []
  });
  for (const extra of [
    { prompt: " " }, { prompt: "test\0" }, { runner: undefined },
    { runner: { mode: "manual" } }, { runner: { requested_runner: "opencode_sdk" } },
    { assignment: input.prompt }, { task_kind: "prompt" }, { validation: { profile: "all" } },
    { lineage: { kind: "corrective", parent_run_id: runId } }, { technical_acceptance_criteria: ["green"] },
    { authorization_scope: [] }, { authorization_scope: ["a", "a"] },
    { git_commit: "true" }, { git_push: true }, { git: { commit: true, dangerous: true } },
    { dry_run: "false" }, { reason: "bad\0reason" }
  ]) expect(DelegationTaskV3WriteToolInputSchema.safeParse({ ...input, ...extra }).success).toBe(false);
});

test.each(["/abs", "C:/Repo", "C:filename", "a\\b", "..", "src/../a", "./a", "a//b", "a/.", "a\n", " a"])(
  "rejects non-canonical scope and forbidden pattern %j", (path) => {
    for (const field of ["authorization_scope", "forbidden_paths"]) {
      expect(DelegationTaskV3ToolInputSchema.safeParse({ ...input, [field]: [path] }).success).toBe(false);
    }
  }
);

test("runner settings are provider-specific and budget is positive", () => {
  const pi = { requested_runner: "pi_rpc", provider: "local", model_id: "fixture", thinking_level: "high" };
  expect(DelegationTaskV3ToolInputSchema.parse({ ...input, runner: pi }).runner).toMatchObject(pi);
  for (const runner of [
    { ...pi, model: "x" }, { ...pi, sandbox: "workspace-write" }, { ...pi, provider: undefined },
    { ...input.runner, model: "two words" }, { ...input.runner, max_runtime_ms: 0 },
    { ...input.runner, thinking_level: "low" }, { ...input.runner, commit_after_green: true }
  ]) expect(DelegationTaskV3ToolInputSchema.safeParse({ ...input, runner }).success).toBe(false);
});

test("reads historical manifests as records without recreating the original task or re-running its checks", () => {
  const common = {
    run_id: runId, repo_id: "fixture", title: "Archive", prompt_path: "PROMPT.md",
    result_json_path: "RESULT.json", manifest_path: "run.json", created_at: "2026-07-18T23:00:00.000Z"
  };
  for (const schema_version of [1, 2]) {
    const legacy = { ...common, schema_version, result_path: "RESULT.md", objective: "Original task" };
    expect(parseCodexRunManifest(legacy)).toEqual(legacy);
  }
  const task = {
    repo_id: "fixture", run_id: runId, runner: { mode: "queued", requested_runner: "codex_app_server" },
    task_kind: "product_slice", assignment: "Old assignment", technical_acceptance_criteria: [{ id: "TAC-1", criterion: "recorded" }]
  };
  const baseline = { head_sha: "a".repeat(40), worktree_fingerprint: "recorded", initial_changed_paths: [] };
  const legacy = {
    ...common, schema_version: 3, task_kind: task.task_kind, task, baseline,
    task_sha256: hashCanonical(task), baseline_sha256: hashCanonical(baseline),
    prompt_sha256: "a".repeat(64), prompt_byte_count: 123, review_requirement: "product_required",
    delegation_audit: { verdict: "passed_with_warnings", signals: ["archived"] },
    authorization: { caller_scope: ["src/**"], effective_scope: ["src/**"], caller_forbidden_paths: [], effective_forbidden_paths: [] }
  };
  expect(parseCodexRunManifest(legacy)).toEqual({ ...legacy, historical: true });
  expect(legacy).not.toHaveProperty("historical");
  expect(() => parseCodexRunManifest({ ...legacy, task: { ...task, assignment: "changed" } })).toThrow(/hash mismatch/);
  expect(() => parseCodexRunManifest({ ...legacy, run_id: "2026-07-18T230000Z-other" })).toThrow(/identity/);
  expect(() => parseCodexRunManifest({ ...legacy, schema_version: 42 })).toThrow(/schema_version/);
});
