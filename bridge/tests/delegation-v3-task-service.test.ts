import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test } from "vitest";
import type { ProductContract } from "../src/contracts/product-contract.contract.js";
import { evaluateCodexRunIntegrity } from "../src/services/codex-run-integrity.js";
import { delegationTaskSha256V3 } from "../src/services/delegation-v3-normalizer.js";
import { DelegationV3TaskService } from "../src/services/delegation-v3-task-service.js";
import { AgentRunsService } from "../src/services/agent-runs-service.js";
import { AgentRunnerStatusSchema } from "../src/delegation/artifact-contracts.js";
import { ControlPlaneStateStore } from "../src/delegation/control-plane-state-store.js";
import { DelegationRunStore as AgentRunnerRunStore } from "../src/delegation/run-store.js";
import { parseCodexRunManifest } from "../src/services/codex-run-manifest.js";
import {
  CodexCorrectiveLineageSchema,
  CodexRunManifestV2Schema,
  type CodexRunManifest,
  type CodexRunManifestV2
} from "../src/services/codex-run-manifest.js";
import * as legacyRenderer from "../src/legacy/codex-v2/renderer.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";
import { prepareCodexTaskHandler, writeCodexTaskHandler } from "../src/tools/handlers/delegation.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { WritePolicy } from "../src/services/write-policy.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";
import { overspecifiedProductTaskInput, securityTaskInput } from "./fixtures/delegation-v3-fixtures.js";

const execFileAsync = promisify(execFile);
const FIXED_NOW = new Date("2026-07-18T23:00:00.000Z");

function productContract(): ProductContract {
  return {
    schema_version: 1,
    product: {
      name: "Fixture Operations",
      purpose: "Help a repository operator delegate coherent work without losing the intended outcome."
    },
    primary_users: [{
      id: "repo-operator",
      role: "Repository operator",
      technical_level: "Technical but time-constrained",
      work_context: "Coordinates ChatGPT and implementation agents across a trusted local repository."
    }],
    jobs_to_be_done: [{
      id: "delegate-coherent-work",
      statement: "Delegate complete repository work without prescribing every internal implementation step."
    }],
    must_reduce: ["Prompt micromanagement", "Repeated context reconstruction"],
    must_not_become: ["A file-by-file prompt factory", "A new approval bureaucracy"],
    experience_principles: ["Outcome before implementation detail", "Repository truth before agent claims"],
    canonical_docs: ["docs/guide.md"],
    governance: {
      mode: "advisory",
      product_review_required_for: ["product_slice", "product_correction"],
      checkpoint_every_root_runs: 5
    }
  };
}

function productTask() {
  return {
    repo_id: "fixture",
    title: "Restore coherent operator flow",
    task_kind: "product_correction" as const,
    assignment: "Restore a complete and understandable operator flow without prescribing every internal implementation step.",
    outcome: {
      beneficiary: "Repository operator",
      current_problem: "The current flow exposes internal details before the operator understands the outcome.",
      desired_outcome: "The operator sees the intended result and next action before implementation detail.",
      why_now: "The repository is adopting product-grounded Delegation v3."
    },
    product_alignment: {
      primary_user_id: "repo-operator",
      job_ids: ["delegate-coherent-work"],
      user_problem: "The operator must supervise low-level implementation instead of reviewing the resulting product outcome.",
      product_goal: "Keep product intent explicit while the implementation agent owns coherent connected work.",
      additional_must_not_become: ["A developer-only workflow"],
      product_acceptance_criteria: [
        "The product user and desired outcome appear before implementation detail.",
        "The task permits logically connected changes within authorization."
      ]
    },
    relevant_context: "Preserve the repository's local-first and no-push operating model.",
    starting_points: ["src/**", "docs/guide.md"],
    authorization_scope: ["src/**", "tests/**", "docs/**"],
    forbidden_paths: ["config.local.json"],
    hard_constraints: ["Preserve repository path and write-policy enforcement."],
    must_preserve: ["Historical v1 and v2 runs remain reviewable."],
    explicit_exclusions: ["Do not add arbitrary command execution."],
    technical_acceptance_criteria: ["Typecheck and tests pass."],
    validation: { profile: "all" as const, test_paths: [] },
    runner: { mode: "manual" as const }
  };
}

function technicalTask() {
  return {
    repo_id: "fixture",
    title: "Add delegation infrastructure",
    task_kind: "technical_infrastructure" as const,
    assignment: "Add the bounded technical capability needed for coherent repository delegation.",
    outcome: {
      beneficiary: "Repository operator",
      current_problem: "The repository has no shared task contract.",
      desired_outcome: "Delegation metadata is structured, bounded, and reviewable.",
      why_now: "The public task surface is being cut over to v3."
    },
    technical_context: {
      enabling_value: "Allow ChatGPT and implementation agents to coordinate work without brittle prompts."
    },
    starting_points: ["src/**"],
    authorization_scope: ["src/**", "tests/**"],
    forbidden_paths: [],
    hard_constraints: ["Preserve existing write boundaries."],
    must_preserve: ["No automatic push."],
    explicit_exclusions: ["Do not add a hosted service."],
    technical_acceptance_criteria: ["The task artifacts validate as schema version 3."],
    runner: { mode: "manual" as const }
  };
}

describe("DelegationV3TaskService", () => {
  test("task tools reject invalid write controls and incompatible task fields before repo lookup", async () => {
    const context = { registry: await RootRegistry.fromConfig({ repos: [] }) };
    const input = { repo_id: "fixture", prompt: "Fix the build.", authorization_scope: ["src/**"] };
    const invalid = { isError: true, structuredContent: { error: { code: "VALIDATION_ERROR" } } };
    await expect(prepareCodexTaskHandler({ ...input, dry_run: true }, context)).resolves.toMatchObject(invalid);
    for (const extra of [
      { dry_run: "false" }, { reason: "bad\0reason" }, { assignment: "Conflicting request" },
      { lineage: { kind: "corrective", parent_run_id: "2026-07-18T230000Z-parent", reason: "Fix", child_index: 2 } }
    ]) {
      await expect(writeCodexTaskHandler({ ...input, ...extra }, context)).resolves.toMatchObject(invalid);
    }
  });

  test("queues the original prompt and runner settings without product or acceptance forms", async () => {
    const { root } = await repoFixture(false);
    const service = taskService(root);
    const input = {
      repo_id: "fixture",
      prompt: "  修复页面错误。\r\n\n  保留现有快捷键并运行测试。\n",
      authorization_scope: ["src/**", "tests/**"],
      runner: {
        mode: "queued", requested_runner: "codex_app_server", model: "provider/custom-model",
        reasoning_effort: "high", max_runtime_ms: 3_600_000, sandbox: "workspace-write", approval_policy: "on-request"
      } as const
    };
    const prepared = await service.prepare(input);
    expect(prepared).toMatchObject({
      task_kind: "prompt", review_requirement: "technical_only", delegation_audit: { product_grounding: "not_required" }
    });
    expect(prepared.warnings).not.toContain("PRODUCT_CONTRACT_MISSING");
    expect(prepared).not.toHaveProperty("prompt");
    const written = await service.write(input);
    const second = await service.write(input);
    expect(second.run_id).not.toBe(written.run_id);
    expect(written.run_id).toMatch(/^2026-07-18T230000Z-task-/);
    expect(written.written_paths).toEqual([written.prompt_path, written.manifest_path, written.review_gate_path]);
    const store = new AgentRunnerRunStore(root);
    const { manifest, runner } = await store.readRun(written.run_id);
    expect(runner).toEqual(input.runner);
    expect(manifest).toMatchObject({
      task_kind: "prompt", result_mode: "runner_observed", task: { ...input, technical_acceptance_criteria: [] },
      product_binding: { kind: "not_required" },
      authorization: {
        caller_scope: input.authorization_scope, effective_scope: input.authorization_scope,
        effective_forbidden_paths: expect.arrayContaining([".git/**", ".chatgpt/**", ".env*"])
      }
    });
    expect(() => parseCodexRunManifest({ ...manifest, result_mode: undefined })).toThrow();
    const prompt = await readFile(join(root, written.prompt_path), "utf8");
    expect(prompt).toContain(input.prompt);
    expect(prompt).toContain("Report the outcome in natural language.");
    expect(prompt).toContain("Do not edit `.chatgpt/**`.");
    expect(prompt).not.toMatch(/\bRESULT\.json\b|\bconnected_changes\b|Acceptance Criteria|Product or Operational Frame/);
    expect(evaluateCodexRunIntegrity(manifest, prompt, codexRunPaths(written.run_id)).integrity.manifest_bound).toBe(true);
    await expect(store.readStatus(written.run_id)).resolves.toBeUndefined();
  });

  test("only one submission can publish a run id, without overwriting a previous prompt or manifest", async () => {
    const { root } = await repoFixture(false);
    const input = {
      run_id: "2026-07-18T230000Z-same-task", repo_id: "fixture", authorization_scope: ["src/**"],
      runner: { mode: "queued", requested_runner: "codex_app_server" } as const
    };
    const write = (prompt: string) => taskService(root).write({ ...input, prompt });
    const attempts = await Promise.allSettled([write("First task."), write("Other task.")]);
    expect(attempts.filter(({ status }) => status === "fulfilled")).toHaveLength(1);
    expect(attempts.find(({ status }) => status === "rejected")).toMatchObject({ reason: { code: "WRITE_TARGET_EXISTS" } });
    const read = async () => {
      const paths = codexRunPaths(input.run_id);
      return Promise.all([paths.promptPath, paths.manifestPath, paths.reviewGatePath].map((path) => readFile(join(root, path), "utf8")));
    };
    const before = await read();
    expect(before[0]).toContain(JSON.parse(before[1]!).task.prompt);
    await expect(write("Replacement.")).rejects.toMatchObject({ code: "WRITE_TARGET_EXISTS" });
    expect(await read()).toEqual(before);
  });

  test("a linked runs directory cannot receive a task that discovery would reject", async () => {
    const { root } = await repoFixture(false);
    await mkdir(join(root, ".chatgpt"), { recursive: true });
    await symlink(join(root, "src"), join(root, ".chatgpt", "codex-runs"), "dir");
    const run_id = "2026-07-18T230000Z-unsafe";
    const task = { repo_id: "fixture", run_id, prompt: "Inspect.", authorization_scope: ["src/**"] };
    await expect(taskService(root).write(task)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    await expect(access(join(root, "src", run_id))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a denied review gate never leaves a discoverable queued task", async () => {
    const { root } = await repoFixture(false);
    const policy = new WritePolicy({ enabled: true, denied_globs: ["**/review-gate.json"] });
    const service = new DelegationV3TaskService(root, new PathSandbox(root), policy);
    const input = {
      run_id: "2026-07-18T230000Z-denied-gate", repo_id: "fixture", prompt: "Inspect.", authorization_scope: ["src/**"],
      runner: { mode: "queued", requested_runner: "codex_app_server" } as const
    };
    await expect(service.write(input)).rejects.toMatchObject({ code: "WRITE_DENIED_GLOB" });
    await expect(access(join(root, codexRunPaths(input.run_id).runDir))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("raw prompts still use the repository write and secret policies", async () => {
    const { root } = await repoFixture(false);
    const input = { repo_id: "fixture", prompt: "Fix the build.", authorization_scope: ["src/**"] };
    const disabled = new DelegationV3TaskService(root, new PathSandbox(root), new WritePolicy());
    await expect(disabled.write(input)).rejects.toMatchObject({ code: "WRITE_DISABLED" });
    const limited = new DelegationV3TaskService(root, new PathSandbox(root), new WritePolicy({ enabled: true, allowed_globs: ["src/**"] }));
    await expect(limited.write(input)).rejects.toMatchObject({ code: "WRITE_NOT_ALLOWED_GLOB" });
    await expect(taskService(root).write({ ...input, prompt: "api_key = fixture-blocked-value" }))
      .rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
  });

  test("writes a product-grounded prompt and strict v3 manifest", async () => {
    const fixture = await repoFixture(true);
    const service = taskService(fixture.root);

    const result = await service.write(productTask());

    expect(result.schema_version).toBe(3);
    expect(result.task_kind).toBe("product_correction");
    expect(result.review_requirement).toBe("product_required");
    expect(result.product_contract_sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result).not.toHaveProperty("result_path");
    expect(result.written_paths).toEqual([result.prompt_path, result.manifest_path, result.review_gate_path]);

    const prompt = await readFile(join(fixture.root, result.prompt_path), "utf8");
    const manifest = parseCodexRunManifest(JSON.parse(await readFile(join(fixture.root, result.manifest_path), "utf8")));
    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.product_binding.kind).toBe("selected");
    expect(manifest.review_requirement).toBe("product_required");
    expect(manifest).not.toHaveProperty("result_path");
    expect(manifest.task).not.toHaveProperty("objective");
    expect(manifest.task).not.toHaveProperty("context_summary");
    expect(manifest.task).not.toHaveProperty("inspect_first");
    expect(manifest.task).not.toHaveProperty("allowed_paths");
    expect(manifest.task).not.toHaveProperty("implementation_scope");
    expect(manifest.task).not.toHaveProperty("verification_commands");

    const productFrame = prompt.indexOf("## Product or Operational Frame");
    const assignment = prompt.indexOf("## Assignment");
    const startingPoints = prompt.indexOf("## Starting Points");
    const authorization = prompt.indexOf("## Authorization Boundary");
    const responsibility = prompt.indexOf("## Implementation Responsibility");
    const productCriteria = prompt.indexOf("## Product Acceptance Criteria");
    const technicalCriteria = prompt.indexOf("## Technical Acceptance Criteria");
    expect(productFrame).toBeGreaterThanOrEqual(0);
    expect(productFrame).toBeLessThan(assignment);
    expect(startingPoints).toBeLessThan(authorization);
    expect(authorization).toBeLessThan(responsibility);
    expect(responsibility).toBeLessThan(productCriteria);
    expect(productCriteria).toBeLessThan(technicalCriteria);
    expect(prompt).toContain("They are not an exhaustive read or implementation list");
    expect(prompt).toContain("They do not predict which files must change");
    expect(prompt).toContain("Complete logically connected work inside the authorization boundary");
    expect(prompt).toContain("stop and explain what additional access is needed and why");
    expect(prompt).toContain("Report the outcome in natural language.");
    expect(prompt).not.toContain("strict JSON");
    expect(prompt).not.toContain("RESULT.md");

    const agentRun = await new AgentRunsService(fixture.root, new PathSandbox(fixture.root)).read({
      repo_id: "fixture",
      run_id: result.run_id
    });
    expect(agentRun.mode).toBe("detail");
    expect(agentRun.run).toMatchObject({
      run_id: result.run_id,
      manifest_version: 3,
      effective_status: "manual",
      prompt_path: result.prompt_path,
      result_json_path: result.result_json_path
    });
    expect(agentRun.run).not.toHaveProperty("legacy_result_path");
    expect(agentRun.run?.result_presence).not.toHaveProperty("legacy_result_md");
  });

  test("persists queued Codex settings and binds requested permissions to the prompt", async () => {
    const fixture = await repoFixture(true);
    const runner = {
      mode: "queued",
      requested_runner: "codex_app_server",
      model: "provider/custom-model",
      reasoning_effort: "high",
      sandbox: "workspace-write",
      approval_policy: "on-request"
    } as const;
    const result = await taskService(fixture.root).write({ ...technicalTask(), runner });

    const manifest = JSON.parse(await readFile(join(fixture.root, result.manifest_path), "utf8"));
    expect(manifest.task.runner).toEqual(runner);
    expect((await new AgentRunnerRunStore(fixture.root).readRun(result.run_id)).runner).toEqual(runner);
    const paths = codexRunPaths(result.run_id);
    const prompt = await readFile(join(fixture.root, paths.promptPath), "utf8");
    expect(prompt).toContain("- sandbox: workspace-write");
    expect(prompt).toContain("- approval_policy: on-request");
    expect(evaluateCodexRunIntegrity(manifest, prompt, paths).integrity.manifest_bound).toBe(true);
    for (const override of [{ sandbox: "danger-full-access" }, { approval_policy: "never" }]) {
      const task = { ...manifest.task, runner: { ...runner, ...override } };
      const rewritten = { ...manifest, task, task_sha256: delegationTaskSha256V3(task) };
      expect(evaluateCodexRunIntegrity(rewritten, prompt, paths).integrity.prompt_content_matches).toBe(false);
    }
  });

  test("persists and reloads bounded assignment and context without truncation", async () => {
    const fixture = await repoFixture(true);
    const assignment = "a".repeat(4_000);
    const relevantContext = "c".repeat(2_000);
    const result = await taskService(fixture.root).write({ ...technicalTask(), assignment, relevant_context: relevantContext });
    const store = new AgentRunnerRunStore(fixture.root);
    const { manifest } = await store.readRun(result.run_id);

    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.task).toMatchObject({ assignment, relevant_context: relevantContext });
    const prompt = await readFile(join(fixture.root, result.prompt_path), "utf8");
    expect(prompt).toContain(assignment);
    expect(prompt).toContain(relevantContext);

    for (const task of [
      { ...manifest.task, assignment: assignment + "a" },
      { ...manifest.task, relevant_context: relevantContext + "c" }
    ]) {
      await writeFile(join(fixture.root, result.manifest_path), JSON.stringify({
        ...manifest, task, task_sha256: delegationTaskSha256V3(task)
      }));
      await expect(store.readRun(result.run_id)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
    }
  });

  test("prepares and writes a continuation without requiring a successful local verdict or cached completion", async () => {
    const fixture = await repoFixture(true);
    const service = taskService(fixture.root);
    const runner = { mode: "queued", requested_runner: "codex_app_server" } as const;
    const source = await service.write({ ...technicalTask(), runner });
    const repoId = "fixture";
    const store = new AgentRunnerRunStore(fixture.root);
    await store.writeStatus({
      manifest_version: 3,
      review_requirement: source.review_requirement,
      repo_id: repoId,
      run_id: source.run_id,
      runner: "codex_app_server",
      status: "blocked_verification",
      completed_at: FIXED_NOW.toISOString(),
      prompt_path: source.prompt_path,
      result_json_path: source.result_json_path,
      result_found: true,
      validation: { status: "failed" },
      commit: { attempted: false, allowed: false, status: "skipped" }
    });
    await new ControlPlaneStateStore(fixture.root).create({
      provider: "codex_app_server",
      repo_id: repoId, run_id: source.run_id, operation_id: "prior-operation",
      project_id: "fixture-project", last_external_status: "running"
    });

    const task = {
      ...technicalTask(),
      title: "Continue the existing session",
      runner: { ...runner, resume_from_run_id: source.run_id }
    };
    await expect(service.prepare(task)).resolves.toMatchObject({ schema_version: 3 });
    const written = await service.write(task);
    expect((await store.readRun(written.run_id)).runner.resume_from_run_id).toBe(source.run_id);
  });

  test("dry-run returns metadata without writing task artifacts", async () => {
    const fixture = await repoFixture(true);
    const service = taskService(fixture.root);

    const result = await service.write({ ...productTask(), dry_run: true, reason: "Check the handoff." });

    expect(result.dry_run).toBe(true);
    expect(result.written_paths).toEqual([]);
    await expect(access(join(fixture.root, result.prompt_path))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(fixture.root, result.manifest_path))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("prepare and write share one normalized v3 task and audit path", async () => {
    const fixture = await repoFixture(true);
    const service = taskService(fixture.root);
    const input = {
      ...productTask(),
      run_id: "2026-07-18T230000Z-parity"
    };

    const prepared = await service.prepare(input);
    const written = await service.write({ ...input, dry_run: true });

    expect(written).toMatchObject({
      schema_version: prepared.schema_version,
      repo_id: prepared.repo_id,
      run_id: prepared.run_id,
      task_kind: prepared.task_kind,
      prompt_path: prepared.prompt_path,
      result_json_path: prepared.result_json_path,
      manifest_path: prepared.manifest_path,
      review_requirement: prepared.review_requirement,
      product_contract_sha256: prepared.product_contract_sha256,
      delegation_audit: prepared.delegation_audit,
      warnings: prepared.warnings,
      dry_run: true,
      written_paths: []
    });
  });

  test("technical tasks work in advisory mode without a product contract", async () => {
    const fixture = await repoFixture(false);
    const service = taskService(fixture.root);

    const result = await service.write(technicalTask());
    const manifest = parseCodexRunManifest(JSON.parse(await readFile(join(fixture.root, result.manifest_path), "utf8")));

    expect(result.review_requirement).toBe("technical_only");
    expect(result.product_contract_sha256).toBeUndefined();
    expect(result.warnings).toContain("PRODUCT_CONTRACT_MISSING");
    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.product_binding).toEqual({ kind: "not_required" });
    expect(manifest.delegation_audit.product_grounding).toBe("not_required");
  });

  test("product tasks fail when repository product grounding is missing", async () => {
    const fixture = await repoFixture(false);
    const service = taskService(fixture.root);

    await expect(service.prepare(productTask())).rejects.toMatchObject({
      code: "PRODUCT_CONTRACT_MISSING"
    });
  });

  test("persists advisory overspecification warnings through output, manifest, and prompt", async () => {
    const fixture = await repoFixture(true);
    const result = await taskService(fixture.root).write(overspecifiedProductTaskInput());
    const manifest = parseCodexRunManifest(JSON.parse(await readFile(join(fixture.root, result.manifest_path), "utf8")));
    const prompt = await readFile(join(fixture.root, result.prompt_path), "utf8");

    expect(result.delegation_audit).toMatchObject({
      verdict: "passed_with_warnings",
      mode: "advisory",
      product_grounding: "complete",
      closed_world_risk: "high",
      overspecification_risk: "high",
      warnings: ["DELEGATION_CLOSED_WORLD_RISK", "DELEGATION_OVERSPECIFICATION_RISK"]
    });
    expect(result.warnings).toEqual(expect.arrayContaining([
      "DELEGATION_CLOSED_WORLD_RISK",
      "DELEGATION_OVERSPECIFICATION_RISK"
    ]));
    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.delegation_audit).toEqual(result.delegation_audit);
    expect(prompt).toContain("## Delegation Audit");
    expect(prompt).toContain("- closed_world_risk: high");
    expect(prompt).toContain("- overspecification_risk: high");
  });

  test("persists justified security precision without overspecification warnings", async () => {
    const fixture = await repoFixture(true);
    const result = await taskService(fixture.root).write(securityTaskInput());
    const manifest = parseCodexRunManifest(JSON.parse(await readFile(join(fixture.root, result.manifest_path), "utf8")));
    const prompt = await readFile(join(fixture.root, result.prompt_path), "utf8");

    expect(result.delegation_audit).toMatchObject({
      verdict: "passed",
      product_grounding: "not_required",
      closed_world_risk: "low",
      overspecification_risk: "low",
      warnings: []
    });
    expect(result.delegation_audit.signals).toEqual([
      expect.stringMatching(/^security\/migration precision confined to declared contracts:/)
    ]);
    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.delegation_audit).toEqual(result.delegation_audit);
    expect(prompt).toContain("## Delegation Audit");
    expect(prompt).toContain("- product_grounding: not_required");
    expect(prompt).not.toContain("DELEGATION_OVERSPECIFICATION_RISK");
  });

  test("queued v3 task creation writes bounded handoff metadata without starting a runner", async () => {
    const fixture = await repoFixture(true);
    const service = taskService(fixture.root);

    const prepared = await service.prepare({
      ...technicalTask(),
      runner: { mode: "queued", requested_runner: "codex_sdk", max_runtime_ms: 30_000 }
    });
    const written = await service.write({
      ...technicalTask(),
      runner: { mode: "queued", requested_runner: "codex_sdk", max_runtime_ms: 30_000 }
    });
    const manifest = parseCodexRunManifest(JSON.parse(await readFile(join(fixture.root, written.manifest_path), "utf8")));

    expect(prepared.schema_version).toBe(3);
    expect(written.written_paths).toEqual([written.prompt_path, written.manifest_path, written.review_gate_path]);
    expect(manifest.schema_version).toBe(3);
    if (manifest.schema_version !== 3) throw new Error("Expected v3 manifest.");
    expect(manifest.task.runner).toEqual({
      mode: "queued",
      requested_runner: "codex_sdk",
      max_runtime_ms: 30_000
    });
    await expect(new AgentRunnerRunStore(fixture.root).readStatus(written.run_id)).resolves.toBeUndefined();
  });

  test("v3 service source is independent from legacy creation code", () => {
    const source = readFileSource("src/services/delegation-v3-task-service.ts");
    expect(source).not.toContain("codex-task-service");
    expect(source).not.toContain("codex-task-renderer");
    expect(source).not.toContain("legacy/codex-v2");
  });

  test("delegation artifacts use the canonical versioned manifest parser without a duplicate permissive contract", () => {
    const contractsSource = readFileSource("src/delegation/artifact-contracts.ts");
    const storeSource = readFileSource("src/delegation/run-store.ts");

    expect(AgentRunnerStatusSchema).toBeDefined();
    expect(contractsSource).not.toContain("export const AgentRunnerRunManifestSchema");
    expect(contractsSource).not.toContain("export type AgentRunnerRunManifest");
    expect(storeSource).toContain("parseCodexRunManifest");
  });

  test("historical compatibility stays available behind the explicit legacy boundary", () => {
    type LegacyManifestCompatibility = CodexRunManifestV2 extends CodexRunManifest ? true : false;
    const typeCompatibility: LegacyManifestCompatibility = true;

    expect(typeCompatibility).toBe(true);
    expect(CodexCorrectiveLineageSchema).toBeDefined();
    expect(CodexRunManifestV2Schema).toBeDefined();
    expect(legacyRenderer.renderCodexPrompt).toBeTypeOf("function");
    expect(legacyRenderer).not.toHaveProperty("renderCodexManifest");
    expect(legacyRenderer).not.toHaveProperty("renderCodexManifestWithLineage");
    expect(codexRunPaths).toBeTypeOf("function");
    expect(prepareCodexTaskHandler).toBeTypeOf("function");
    expect(writeCodexTaskHandler).toBeTypeOf("function");
    expect(codexRunPaths("2026-07-18T230000Z-compatibility")).toMatchObject({
      promptPath: ".chatgpt/codex-runs/2026-07-18T230000Z-compatibility/PROMPT.md",
      manifestPath: ".chatgpt/codex-runs/2026-07-18T230000Z-compatibility/run.json"
    });
  });
});

function taskService(root: string): DelegationV3TaskService {
  return new DelegationV3TaskService(
    root,
    new PathSandbox(root),
    new WritePolicy({ enabled: true, allowed_globs: [".chatgpt/codex-runs/**"] }),
    () => FIXED_NOW
  );
}

async function repoFixture(withProductContract: boolean) {
  const fixture = await createRepoFixture();
  await writeFile(join(fixture.root, "README.md"), "# Fixture Operations\n");
  if (withProductContract) {
    await writeFile(join(fixture.root, "docs", "product-contract.json"), `${JSON.stringify(productContract(), null, 2)}\n`);
  }
  await execFileAsync("git", ["init"], { cwd: fixture.root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: fixture.root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: fixture.root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["add", "--", "README.md", "docs/guide.md", "src/app.ts", ...(withProductContract ? ["docs/product-contract.json"] : [])], {
    cwd: fixture.root,
    env: { PATH: process.env.PATH ?? "" }
  });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: fixture.root, env: { PATH: process.env.PATH ?? "" } });
  return fixture;
}

function readFileSource(path: string): string {
  return readFileSync(path, "utf8");
}
