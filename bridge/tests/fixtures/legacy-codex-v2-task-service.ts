import { CodexTaskInputSchema, CodexTaskWriteInputSchema, type CodexTask, type CodexTaskInput, type CodexTaskResult, type CodexTaskWrite, type CodexTaskWriteInput, type CodexTaskWriteResult } from "../../src/contracts/codex-task.contract.js";
import { FileWriter } from "../../src/services/file-writer.js";
import { GitService } from "../../src/services/git-service.js";
import { PathSandbox } from "../../src/services/path-sandbox.js";
import { codexRunPaths, createCodexRunId } from "../../src/services/codex-run-paths.js";
import {
  baselineSha256,
  bindPromptToBaseline,
  effectiveForbiddenPatterns,
  isCodexRunArtifact,
  numberedAcceptanceCriteria,
  sha256Text,
  type CodexBaseline
} from "../../src/services/codex-task-policy.js";
import { renderCodexPrompt } from "../../src/legacy/codex-v2/renderer.js";
import { WritePolicy } from "../../src/services/write-policy.js";
import { RepoReaderError } from "../../src/runtime/errors.js";
import { reviewLoopMetadata } from "../../src/services/codex-lineage-service.js";
import { parseCodexRunManifest, type CodexRunManifestV2 } from "../../src/services/codex-run-manifest.js";
import { readSafeRunArtifact } from "../../src/delegation/safe-artifact.js";
import { createRunLock } from "../../src/services/run-lock.js";

type CodexCorrectiveLineage = NonNullable<CodexRunManifestV2["lineage"]>;
const withCorrectiveLineageLock = createRunLock();

export class LegacyCodexV2TaskFixture {
  private readonly writer: FileWriter;
  private readonly git: GitService;

  constructor(
    private readonly root: string,
    private readonly sandbox: PathSandbox,
    policy: WritePolicy,
    private readonly now: () => Date = () => new Date()
  ) {
    this.writer = new FileWriter(root, sandbox, policy);
    this.git = new GitService(root);
  }

  prepare(rawInput: CodexTaskInput): CodexTaskResult {
    const input = CodexTaskInputSchema.parse(rawInput) as CodexTask;
    if (input.parent_run_id) {
      throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "Corrective child tasks require repo_write_codex_task so the parent and fresh baseline can be verified.");
    }
    return this.prepareTask(input);
  }

  private prepareTask(input: CodexTask, lineage?: CodexCorrectiveLineage): CodexTaskResult {
    if (input.runner.mode === "queued" && input.runner.requested_runner !== "codex_sdk") {
      throw new RepoReaderError("RUNNER_PROVIDER_UNAVAILABLE", "New queued tasks may select only adapters runnable in this installation.");
    }
    const runId = input.run_id ?? createCodexRunId(input.title, this.now());
    const paths = codexRunPaths(runId);
    const promptMarkdown = renderCodexPrompt(input, runId, paths, lineage ? { lineage } : {});
    return {
      ok: true,
      repo_id: input.repo_id,
      run_id: runId,
      prompt_path: paths.promptPath,
      result_path: paths.resultPath,
      result_json_path: paths.resultJsonPath,
      manifest_path: paths.manifestPath,
      prompt_sha256: sha256Text(promptMarkdown),
      prompt_byte_count: Buffer.byteLength(promptMarkdown, "utf8"),
      prompt_markdown: promptMarkdown,
      codex_user_prompt: `Implement ${paths.promptPath}`,
      next_steps: [
        "This tool did not write PROMPT.md. If Codex should implement from a repo path, call repo_write_codex_task with the same task fields before giving codex_user_prompt to Codex.",
        "Use codex_user_prompt directly only for chat-copy mode where you paste the rendered prompt into Codex yourself.",
        "After Codex finishes, run repo_codex_review for this run_id to verify RESULT.json, task scope, and the git diff."
      ],
      warnings: input.verification_commands.length > 0 ? ["CODEX_LEGACY_VERIFICATION_COMMANDS_PRESENT"] : []
    };
  }

  async write(rawInput: CodexTaskWriteInput): Promise<CodexTaskWriteResult> {
    const input = CodexTaskWriteInputSchema.parse(rawInput) as CodexTaskWrite;
    const parentRunId = input.parent_run_id;
    if (!parentRunId) return this.writeTask(input);
    return withCorrectiveLineageLock(this.root, parentRunId, async () => {
      const path = codexRunPaths(parentRunId).manifestPath;
      const resolved = await this.sandbox.resolve(path);
      if (!resolved.stat.isFile() || resolved.stat.isSymbolicLink()) throw lineageError("Parent run manifest is unavailable.");
      const parent = parseCodexRunManifest(JSON.parse(await readSafeRunArtifact(this.root, path, 512 * 1024) ?? ""));
      if (parent.schema_version !== 2 || parent.repo_id !== input.repo_id || parent.run_id !== parentRunId) {
        throw lineageError("Corrective children require a matching v2 parent run.");
      }
      const loop = await reviewLoopMetadata(this.root, input.repo_id, parent);
      if (loop.status !== "eligible" || loop.next_child_index === null) {
        throw lineageError("Parent run is not eligible for a corrective child.");
      }
      return this.writeTask(inheritCorrectiveTaskScope(input, parent), {
        kind: "corrective",
        parent_run_id: parentRunId,
        root_run_id: parentRunId,
        child_index: loop.next_child_index,
        max_children: loop.max_children
      });
    });
  }

  private async writeTask(
    input: CodexTaskWrite,
    lineage?: CodexCorrectiveLineage
  ): Promise<CodexTaskWriteResult> {
    const basePrepared = this.prepareTask(input, lineage);
    const dryRun = input.dry_run ?? false;
    const baseline = await this.captureBaseline(basePrepared.run_id);
    const promptMarkdown = bindPromptToBaseline(basePrepared.prompt_markdown, baseline);
    const prepared: CodexTaskResult = {
      ...basePrepared,
      prompt_markdown: promptMarkdown,
      prompt_sha256: sha256Text(promptMarkdown),
      prompt_byte_count: Buffer.byteLength(promptMarkdown, "utf8")
    };
    const manifest = renderCodexManifest(input, prepared, baseline, lineage);
    const writtenPaths: string[] = [];
    const warnings: string[] = [...prepared.warnings];

    const promptWrite = await this.writer.write({
      path: prepared.prompt_path,
      action: "write",
      content: prepared.prompt_markdown,
      create_dirs: true,
      dry_run: dryRun,
      reason: input.reason
    });
    warnings.push(...promptWrite.warnings);
    if (!dryRun && promptWrite.changed) writtenPaths.push(prepared.prompt_path);

    const manifestWrite = await this.writer.write({
      path: prepared.manifest_path,
      action: "write",
      content: manifest,
      create_dirs: true,
      dry_run: dryRun,
      reason: input.reason
    });
    warnings.push(...manifestWrite.warnings);
    if (!dryRun && manifestWrite.changed) writtenPaths.push(prepared.manifest_path);

    const { prompt_markdown: returnedPromptMarkdown, ...compactPrepared } = prepared;
    return {
      ...compactPrepared,
      ...(input.include_prompt ? { prompt_markdown: returnedPromptMarkdown } : {}),
      dry_run: dryRun,
      written_paths: writtenPaths,
      ...(!dryRun ? {
        next_tool_payloads: {
          repo_agent_runs: { repo_id: prepared.repo_id, run_id: prepared.run_id }
        }
      } : {}),
      warnings
    };
  }

  private async captureBaseline(runId: string) {
    const [status, worktreeFingerprint] = await Promise.all([
      this.git.status(),
      this.git.worktreeFingerprint()
    ]);
    const initialChangedPaths = status.files
      .flatMap((file) => [file.original_path, file.path])
      .filter((path): path is string => typeof path === "string")
      .filter((path) => !isCodexRunArtifact(path, runId) && !path.startsWith(".chatgpt/"));
    return {
      head_sha: status.head_sha,
      worktree_fingerprint: worktreeFingerprint,
      initial_changed_paths: [...new Set(initialChangedPaths)].sort((left, right) => left.localeCompare(right))
    };
  }

}

function inheritCorrectiveTaskScope(
  input: CodexTaskWrite,
  parent: CodexRunManifestV2
): CodexTaskWrite {
  const allowedPaths = input.allowed_paths.length > 0 ? input.allowed_paths : parent.allowed_paths;
  assertCorrectiveScope(parent, allowedPaths);
  const forbiddenPaths = [...new Set([...parent.caller_forbidden_paths, ...input.forbidden_paths])];
  const acceptanceCriteria = input.acceptance_criteria.length > 0
    ? input.acceptance_criteria
    : parent.acceptance_criteria;
  return {
    ...input,
    allowed_paths: allowedPaths,
    forbidden_paths: forbiddenPaths,
    inspect_first: input.inspect_first.length > 0 ? input.inspect_first : parent.inspect_first,
    acceptance_criteria: acceptanceCriteria,
    ...(input.implementation_scope ? {} : parent.implementation_scope ? { implementation_scope: parent.implementation_scope } : {}),
    runner: input.runner.mode === "manual" && parent.runner ? parent.runner : input.runner,
    parent_run_id: undefined,
    run_id: input.run_id === parent.run_id ? undefined : input.run_id
  };
}

function assertCorrectiveScope(
  parent: CodexRunManifestV2,
  allowedPaths: readonly string[]
): void {
  const invalidAllowed = allowedPaths.filter((child) => !parent.allowed_paths.some((parentPattern) => patternCovers(parentPattern, child)));
  if (invalidAllowed.length > 0) {
    throw lineageError("Corrective child scope must preserve or narrow the parent allowed paths.", { paths: invalidAllowed });
  }
}

function patternCovers(parentPattern: string, childPattern: string): boolean {
  if (parentPattern === childPattern) return true;
  if (parentPattern.endsWith("/**")) {
    const prefix = parentPattern.slice(0, -3).replace(/\/$/, "");
    return childPattern.startsWith(`${prefix}/`);
  }
  return false;
}

function lineageError(message: string, diagnostics: Record<string, unknown> = {}): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED", message, { diagnostics });
}

export function renderCodexManifest(
  input: CodexTaskWrite,
  prepared: CodexTaskResult,
  baseline: CodexBaseline,
  lineage?: CodexCorrectiveLineage
): string {
  return `${JSON.stringify({
    schema_version: 2,
    repo_id: prepared.repo_id,
    run_id: prepared.run_id,
    title: input.title,
    objective: input.objective,
    ...(input.context_summary ? { context_summary: input.context_summary } : {}),
    prompt_path: prepared.prompt_path,
    result_path: prepared.result_path,
    result_json_path: prepared.result_json_path,
    manifest_path: prepared.manifest_path,
    inspect_first: input.inspect_first,
    allowed_paths: input.allowed_paths,
    caller_forbidden_paths: input.forbidden_paths,
    effective_forbidden_paths: effectiveForbiddenPatterns(input.forbidden_paths),
    ...(input.implementation_scope ? { implementation_scope: input.implementation_scope } : {}),
    acceptance_criteria: numberedAcceptanceCriteria(input.acceptance_criteria),
    ...(lineage ? { lineage } : {}),
    runner: input.runner,
    ...(input.validation ? { validation: input.validation } : {}),
    verification_commands: input.verification_commands,
    baseline,
    baseline_sha256: baselineSha256(baseline),
    prompt_sha256: prepared.prompt_sha256,
    prompt_byte_count: prepared.prompt_byte_count,
    created_at: prepared.run_id.match(/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{6}Z/)?.[0] ?? null
  }, null, 2)}\n`;
}

export { codexRunPaths } from "../../src/services/codex-run-paths.js";
