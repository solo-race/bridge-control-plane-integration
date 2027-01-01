import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import {
  DelegationPreparedResultV3Schema,
  DelegationRunManifestV3Schema,
  DelegationTaskV3Schema,
  DelegationTaskV3WriteToolInputSchema,
  DelegationWriteResultV3Schema,
  type DelegationTaskV3ToolInput,
  type DelegationTaskV3WriteToolInput
} from "../contracts/delegation-v3.contract.js";
import { AGENT_RUNNER_RUNS_DIR, MAX_HANDOFF_BYTES } from "../delegation/artifact-contracts.js";
import { readResumeSourceBinding } from "../delegation/resume-source.js";
import { resolveRunsDirectory } from "../delegation/safe-artifact.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAlreadyExistsError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { isRunMetadata } from "../policies/delegation-control-artifacts.js";
import { codexRunPaths, createCodexRunId } from "./codex-run-paths.js";
import { resolveDelegationAuthorization } from "./codex-task-policy.js";
import { delegationBaselineSha256V3, delegationTaskSha256V3 } from "./delegation-v3-normalizer.js";
import { renderDelegationPromptV3 } from "./delegation-v3-renderer.js";
import { FileWriter } from "./file-writer.js";
import { GitService } from "./git-service.js";
import type { OperationsPolicyConfig } from "./operations-policy.js";
import type { PathSandbox } from "./path-sandbox.js";
import type { WritePolicy } from "./write-policy.js";

export class DelegationV3TaskService {
  private readonly writer: FileWriter;
  private readonly git: GitService;

  constructor(
    private readonly root: string,
    sandbox: PathSandbox,
    private readonly writePolicy: WritePolicy,
    private readonly now: () => Date = () => new Date(),
    private readonly operations?: OperationsPolicyConfig
  ) {
    this.writer = new FileWriter(root, sandbox, writePolicy);
    this.git = new GitService(root);
  }

  private async resolveTask(input: DelegationTaskV3ToolInput) {
    // Never derive a public id, path or thread title from a private prompt.
    const runId = input.run_id ?? createCodexRunId(`task-${randomUUID()}`, this.now());
    // Default only new handoffs. Stored pre-grant tasks must retain their exact hashes.
    const task = DelegationTaskV3Schema.parse({ ...input, run_id: runId, git_commit: input.git_commit ?? false });
    const { runner, repo_id } = task;
    if (runner.resume_from_run_id !== undefined) {
      await readResumeSourceBinding(this.root, repo_id, runId, runner.resume_from_run_id, runner.requested_runner);
    }
    const authorization = await resolveDelegationAuthorization(this.root, task, this.writePolicy, this.operations);
    const paths = codexRunPaths(runId);
    const prepared = DelegationPreparedResultV3Schema.parse({
      ok: true, schema_version: 3, repo_id, run_id: runId, authorization,
      prompt_path: paths.promptPath, result_json_path: paths.resultJsonPath, manifest_path: paths.manifestPath,
      warnings: []
    });
    return { task, paths, prepared };
  }

  async prepare(input: DelegationTaskV3ToolInput) {
    return (await this.resolveTask(input)).prepared;
  }

  async write(input: DelegationTaskV3WriteToolInput) {
    const { dry_run = false, reason, ...request } = DelegationTaskV3WriteToolInputSchema.parse(input);
    const { task, prepared, paths } = await this.resolveTask(request);
    // Reject redirected run directories before Git inspects the baseline.
    await resolveRunsDirectory(this.root);
    const baseline = await this.captureBaseline();
    const handoff = {
      task, authorization: prepared.authorization,
      task_sha256: delegationTaskSha256V3(task),
      baseline_sha256: delegationBaselineSha256V3(baseline)
    };
    const prompt = renderDelegationPromptV3(handoff);
    const manifest = DelegationRunManifestV3Schema.parse({
      schema_version: 3, result_mode: "runner_observed",
      repo_id: task.repo_id, run_id: task.run_id, title: task.run_id,
      prompt_path: paths.promptPath, result_json_path: paths.resultJsonPath, manifest_path: paths.manifestPath,
      ...handoff, baseline,
      prompt_sha256: sha256(prompt), prompt_byte_count: Buffer.byteLength(prompt),
      created_at: this.now().toISOString()
    });
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    if (manifest.prompt_byte_count > MAX_HANDOFF_BYTES || Buffer.byteLength(manifestText) > MAX_HANDOFF_BYTES) {
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", "The task or its Git baseline exceeds the runner handoff limit.");
    }

    // Validate both writes before reserving an exclusive run directory. Publish
    // run.json last: discovery must never claim a partially written request.
    const file = { action: "write", create_dirs: true, expected_missing: true, reason } as const;
    const promptFile = { ...file, path: paths.promptPath, content: prompt };
    const manifestFile = { ...file, path: paths.manifestPath, content: manifestText };
    await this.writer.write({ ...promptFile, dry_run: true });
    await this.writer.write({ ...manifestFile, dry_run: true });
    if (dry_run) return DelegationWriteResultV3Schema.parse({ ...prepared, dry_run, written_paths: [] });

    await mkdir(join(this.root, AGENT_RUNNER_RUNS_DIR), { recursive: true });
    try {
      await mkdir(join(this.root, paths.runDir));
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      throw new RepoReaderError("WRITE_TARGET_EXISTS", "Run id already in use. Choose a new run_id.");
    }
    const promptWrite = await this.writer.write(promptFile);
    const manifestWrite = await this.writer.write(manifestFile);
    return DelegationWriteResultV3Schema.parse({
      ...prepared, dry_run, written_paths: [paths.promptPath, paths.manifestPath],
      next_tool_payloads: { repo_agent_runs: { repo_id: task.repo_id, run_id: task.run_id } },
      warnings: [...new Set([...promptWrite.warnings, ...manifestWrite.warnings])]
    });
  }

  private async captureBaseline() {
    const status = await this.git.status();
    const initialChangedPaths = status.files
      .flatMap((file) => [file.original_path, file.path])
      .filter((path): path is string => typeof path === "string")
      .filter((path) => !path.endsWith("/") && !isRunMetadata(path));
    const paths = [...new Set(initialChangedPaths)].sort((left, right) => left.localeCompare(right));
    const [worktreeFingerprint, initialPathStates] = await Promise.all([
      this.git.worktreeFingerprint(status.files),
      this.git.pathStates(paths, true)
    ]);
    return {
      head_sha: status.head_sha,
      branch: status.branch,
      worktree_fingerprint: worktreeFingerprint,
      initial_changed_paths: paths,
      initial_path_states: initialPathStates
    };
  }
}
