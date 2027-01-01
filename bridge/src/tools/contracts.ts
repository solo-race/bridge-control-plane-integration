import type { z } from "zod";
import { AgentOperationInputSchema, AgentOperationResultSchema } from "../contracts/agent-operation.contract.js";
import { AgentRunsInputSchema, AgentRunsResultSchema } from "../contracts/agent-runs.contract.js";
import { AgentReplyInputSchema, AgentReplyResultSchema } from "../contracts/agent-reply.contract.js";
import { ChangePlanInputSchema, ChangePlanResultSchema } from "../contracts/change-plan.contract.js";
import { CodeIndexInputSchema, CodeIndexResultSchema } from "../contracts/code-index.contract.js";
import { CleanupPathsInputSchema, CleanupPathsResultSchema } from "../contracts/cleanup.contract.js";
import { CodexReviewInputSchema, CodexReviewResultSchema } from "../contracts/codex-task.contract.js";
import { CodexCancelInputSchema, CodexCancelResultSchema } from "../contracts/codex-cancel.contract.js";
import { CodexSteerInputSchema, CodexSteerResultSchema } from "../contracts/codex-steer.contract.js";
import {
  DelegationPreparedResultV3Schema,
  DelegationTaskV3ToolInputSchema,
  DelegationTaskV3WriteToolInputSchema,
  DelegationWriteResultV3Schema
} from "../contracts/delegation-v3.contract.js";
import { ContextMapInputSchema, ContextMapResultSchema } from "../contracts/context-map.contract.js";
import { DecisionLogInputSchema, DecisionLogResultSchema } from "../contracts/decision.contract.js";
import { DocumentReviewInputSchema, DocumentReviewResultSchema } from "../contracts/document-review.contract.js";
import { DownloadFileInputSchema, DownloadFileResultSchema, UploadFileInputSchema, UploadFileResultSchema } from "../contracts/file-transfer.contract.js";
import { FetchFileInputSchema, FileContentSchema, ReadManyInputSchema, ReadManyResultSchema } from "../contracts/file.contract.js";
import { FailureDiagnoseInputSchema, FailureDiagnoseResultSchema } from "../contracts/failure-diagnose.contract.js";
import { GitCommitInputSchema, GitCommitResultSchema, GitRecoverInputSchema, GitRecoverResultSchema, GitRestorePathsInputSchema, GitRestorePathsResultSchema, GitStageCommitInputSchema, GitStageCommitResultSchema, GitStageInputSchema, GitStageResultSchema, GitUnstageInputSchema, GitUnstageResultSchema } from "../contracts/git-operations.contract.js";
import {
  GitAheadBehindInputSchema, GitAheadBehindResultSchema, GitBranchesInputSchema, GitBranchesResultSchema,
  GitCreateBranchInputSchema, GitCreateBranchResultSchema, GitDiffInputSchema, GitDiffResultSchema,
  GitStatusInputSchema, GitStatusResultSchema
} from "../contracts/git.contract.js";
import {
  GitFetchInputSchema, GitFetchResultSchema, GitPullInputSchema, GitPullResultSchema, GitPushInputSchema, GitPushResultSchema,
  GitOperationInputSchema, GitOperationResultSchema, GitStartInputSchema
} from "../contracts/git-remote.contract.js";
import { GitReviewInputSchema, GitReviewResultSchema } from "../contracts/git-review.contract.js";
import { HandoffInputSchema, HandoffResultSchema } from "../contracts/handoff.contract.js";
import { ImagePreviewInputSchema, ImagePreviewResultSchema } from "../contracts/image-preview.contract.js";
import { LastWriteInputSchema, LastWriteResultSchema } from "../contracts/operation-receipt.contract.js";
import { OperationLedgerInputSchema, OperationLedgerResultSchema } from "../contracts/operation-ledger.contract.js";
import { PatchsetApplyInputSchema, PatchsetApplyResultSchema, PatchsetPrepareInputSchema, PatchsetPrepareResultSchema, PatchsetReviewInputSchema, PatchsetReviewResultSchema, PatchsetRollbackInputSchema, PatchsetRollbackResultSchema } from "../contracts/patchset.contract.js";
import { PolicyExplainInputSchema, PolicyExplainResultSchema } from "../contracts/policy.contract.js";
import { ProjectBriefInputSchema, ProjectBriefResultSchema } from "../contracts/project.contract.js";
import { RepoInputSchema, RepoListResultSchema, RepoTreeInputSchema } from "../contracts/repo.contract.js";
import { SearchInputSchema, SearchResponseSchema } from "../contracts/search.contract.js";
import { SemanticReviewInputSchema, SemanticReviewResultSchema } from "../contracts/semantic-review.contract.js";
import { ServiceLogsInputSchema, ServiceLogsResultSchema } from "../contracts/service-logs.contract.js";
import { SymbolContextInputSchema, SymbolContextResultSchema } from "../contracts/symbol-context.contract.js";
import { TaskInventoryInputSchema, TaskInventoryResultSchema } from "../contracts/task.contract.js";
import { RepoTreeResultSchema } from "../contracts/tree.contract.js";
import { ValidateInputSchema, ValidateResultSchema } from "../contracts/validation.contract.js";
import { CurrentWorkSessionInputSchema, CurrentWorkSessionResultSchema, StartWorkSessionInputSchema, StartWorkSessionResultSchema, UpdateWorkSessionInputSchema, UpdateWorkSessionResultSchema } from "../contracts/work-session.contract.js";
import { WriteChangesInputSchema, WriteChangesResultSchema, WriteFileInputSchema, WriteFileResultSchema } from "../contracts/write.contract.js";

export type ToolContract = {
  input: z.ZodObject<z.ZodRawShape>;
  output: z.ZodObject<z.ZodRawShape>;
};

export const toolContracts = {
  repo_list_roots: {
    input: RepoInputSchema.omit({ repo_id: true }),
    output: RepoListResultSchema
  },
  repo_policy_explain: {
    input: PolicyExplainInputSchema,
    output: PolicyExplainResultSchema
  },
  repo_last_write: {
    input: LastWriteInputSchema,
    output: LastWriteResultSchema
  },
  repo_operation_ledger: {
    input: OperationLedgerInputSchema,
    output: OperationLedgerResultSchema
  },
  repo_tree: {
    input: RepoTreeInputSchema,
    output: RepoTreeResultSchema
  },
  repo_search: {
    input: SearchInputSchema,
    output: SearchResponseSchema
  },
  repo_fetch_file: {
    input: FetchFileInputSchema,
    output: FileContentSchema
  },
  repo_download_file: {
    input: DownloadFileInputSchema,
    output: DownloadFileResultSchema
  },
  repo_upload_file: {
    input: UploadFileInputSchema,
    output: UploadFileResultSchema
  },
  repo_preview_image: {
    input: ImagePreviewInputSchema,
    output: ImagePreviewResultSchema
  },
  repo_review_document: {
    input: DocumentReviewInputSchema,
    output: DocumentReviewResultSchema
  },
  repo_read_many: {
    input: ReadManyInputSchema,
    output: ReadManyResultSchema
  },
  repo_context_map: {
    input: ContextMapInputSchema,
    output: ContextMapResultSchema
  },
  repo_symbol_context: {
    input: SymbolContextInputSchema,
    output: SymbolContextResultSchema
  },
  repo_code_index: {
    input: CodeIndexInputSchema,
    output: CodeIndexResultSchema
  },
  repo_failure_diagnose: {
    input: FailureDiagnoseInputSchema,
    output: FailureDiagnoseResultSchema
  },
  repo_service_logs: {
    input: ServiceLogsInputSchema,
    output: ServiceLogsResultSchema
  },
  repo_semantic_review: {
    input: SemanticReviewInputSchema,
    output: SemanticReviewResultSchema
  },
  repo_git_status: {
    input: GitStatusInputSchema,
    output: GitStatusResultSchema
  },
  repo_git_branches: {
    input: GitBranchesInputSchema,
    output: GitBranchesResultSchema
  },
  repo_git_create_branch: {
    input: GitCreateBranchInputSchema,
    output: GitCreateBranchResultSchema
  },
  repo_git_ahead_behind: {
    input: GitAheadBehindInputSchema,
    output: GitAheadBehindResultSchema
  },
  repo_git_fetch: {
    input: GitFetchInputSchema,
    output: GitFetchResultSchema
  },
  repo_git_pull: {
    input: GitPullInputSchema,
    output: GitPullResultSchema
  },
  repo_git_push: {
    input: GitPushInputSchema,
    output: GitPushResultSchema
  },
  repo_git_start: {
    input: GitStartInputSchema,
    output: GitOperationResultSchema
  },
  repo_git_operation: {
    input: GitOperationInputSchema,
    output: GitOperationResultSchema
  },
  repo_git_diff: {
    input: GitDiffInputSchema,
    output: GitDiffResultSchema
  },
  repo_git_review: {
    input: GitReviewInputSchema,
    output: GitReviewResultSchema
  },
  repo_git_restore_paths: {
    input: GitRestorePathsInputSchema,
    output: GitRestorePathsResultSchema
  },
  repo_write_stage: {
    input: GitStageInputSchema,
    output: GitStageResultSchema
  },
  repo_write_unstage: {
    input: GitUnstageInputSchema,
    output: GitUnstageResultSchema
  },
  repo_write_commit: {
    input: GitCommitInputSchema,
    output: GitCommitResultSchema
  },
  repo_write_stage_commit: {
    input: GitStageCommitInputSchema,
    output: GitStageCommitResultSchema
  },
  repo_write_recover: {
    input: GitRecoverInputSchema,
    output: GitRecoverResultSchema
  },
  repo_cleanup_paths: {
    input: CleanupPathsInputSchema,
    output: CleanupPathsResultSchema
  },
  repo_project_brief: {
    input: ProjectBriefInputSchema,
    output: ProjectBriefResultSchema
  },
  repo_task_inventory: {
    input: TaskInventoryInputSchema,
    output: TaskInventoryResultSchema
  },
  repo_decision_memory: {
    input: DecisionLogInputSchema,
    output: DecisionLogResultSchema
  },
  repo_change_plan: {
    input: ChangePlanInputSchema,
    output: ChangePlanResultSchema
  },
  repo_prepare_codex_task: {
    input: DelegationTaskV3ToolInputSchema,
    output: DelegationPreparedResultV3Schema
  },
  repo_write_codex_task: {
    input: DelegationTaskV3WriteToolInputSchema,
    output: DelegationWriteResultV3Schema
  },
  repo_agent_runs: {
    input: AgentRunsInputSchema,
    output: AgentRunsResultSchema
  },
  repo_agent_operation: {
    input: AgentOperationInputSchema,
    output: AgentOperationResultSchema
  },
  repo_write_agent_reply: {
    input: AgentReplyInputSchema,
    output: AgentReplyResultSchema
  },
  repo_steer_codex_turn: {
    input: CodexSteerInputSchema,
    output: CodexSteerResultSchema
  },
  repo_cancel_codex_task: {
    input: CodexCancelInputSchema,
    output: CodexCancelResultSchema
  },
  repo_codex_review: {
    input: CodexReviewInputSchema,
    output: CodexReviewResultSchema
  },
  repo_prepare_patchset: {
    input: PatchsetPrepareInputSchema,
    output: PatchsetPrepareResultSchema
  },
  repo_apply_patchset: {
    input: PatchsetApplyInputSchema,
    output: PatchsetApplyResultSchema
  },
  repo_review_patchset: {
    input: PatchsetReviewInputSchema,
    output: PatchsetReviewResultSchema
  },
  repo_rollback_patchset: {
    input: PatchsetRollbackInputSchema,
    output: PatchsetRollbackResultSchema
  },
  repo_validate: {
    input: ValidateInputSchema,
    output: ValidateResultSchema
  },
  repo_start_work_session: {
    input: StartWorkSessionInputSchema,
    output: StartWorkSessionResultSchema
  },
  repo_update_work_session: {
    input: UpdateWorkSessionInputSchema,
    output: UpdateWorkSessionResultSchema
  },
  repo_current_work_session: {
    input: CurrentWorkSessionInputSchema,
    output: CurrentWorkSessionResultSchema
  },
  repo_write_file: {
    input: WriteFileInputSchema,
    output: WriteFileResultSchema
  },
  repo_write_changes: {
    input: WriteChangesInputSchema,
    output: WriteChangesResultSchema
  },
  repo_write_handoff: {
    input: HandoffInputSchema,
    output: HandoffResultSchema
  }
} as const satisfies Record<string, ToolContract>;

export type ToolName = keyof typeof toolContracts;
