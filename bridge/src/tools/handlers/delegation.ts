import { repoBuildStatus } from "../../runner/build-status.js";
import { cancelCodexRun } from "../../runner/cancel-codex-run.js";
import { readAgentOperation, steerCodexRun } from "../../runner/steer-codex-run.js";
import { AgentReplyService } from "../../services/agent-reply-service.js";
import { AgentRunsService } from "../../services/agent-runs-service.js";
import { CodexResultService } from "../../services/codex-result-service.js";
import { DelegationV3TaskService } from "../../services/delegation-v3-task-service.js";
import { PathSandbox } from "../../services/path-sandbox.js";
import type { RepoConfig } from "../../services/root-registry.js";
import { WritePolicy } from "../../services/write-policy.js";
import { createSuccessEnvelope } from "../../runtime/result-envelope.js";
import { audit } from "../../runtime/telemetry.js";
import type { AgentOperationInput } from "../../contracts/agent-operation.contract.js";
import type { AgentReplyInput } from "../../contracts/agent-reply.contract.js";
import type { AgentRunsInput } from "../../contracts/agent-runs.contract.js";
import type { CodexReviewInput } from "../../contracts/codex-task.contract.js";
import type { CodexCancelInput } from "../../contracts/codex-cancel.contract.js";
import type { CodexSteerInput } from "../../contracts/codex-steer.contract.js";
import type { DelegationTaskV3ToolInput, DelegationTaskV3WriteToolInput } from "../../contracts/delegation-v3.contract.js";
import { safeTool, type ToolHandler } from "../handler-support.js";

function taskService({ root, writes, operations }: RepoConfig) {
  return new DelegationV3TaskService(root, new PathSandbox(root), new WritePolicy(writes), undefined, operations);
}

export const prepareCodexTaskHandler: ToolHandler = async (input, context) => safeTool<DelegationTaskV3ToolInput>("repo_prepare_codex_task", input, async (args) => {
  const repo = context.registry.get(args.repo_id);
  const result = await taskService(repo).prepare(args);
  audit({ tool: "repo_prepare_codex_task", repo_id: args.repo_id, run_id: result.run_id, paths: [result.prompt_path, result.manifest_path], warnings: result.warnings });
  return createSuccessEnvelope(result, `Prepared Delegation v3 task ${result.run_id}.`, { warnings: result.warnings });
});

export const writeCodexTaskHandler: ToolHandler = async (input, context) => safeTool<DelegationTaskV3WriteToolInput>("repo_write_codex_task", input, async (args) => {
  const repo = context.registry.get(args.repo_id);
  const result = await taskService(repo).write(args);
  audit({ tool: "repo_write_codex_task", repo_id: args.repo_id, run_id: result.run_id, paths: result.written_paths, warnings: result.warnings });
  return createSuccessEnvelope(result, result.dry_run ? `Dry run checked Delegation v3 task ${result.run_id}.` : `Wrote Delegation v3 task ${result.run_id}.`, { warnings: result.warnings });
});

export const agentRunsHandler: ToolHandler = async (input, context) => safeTool<AgentRunsInput>("repo_agent_runs", input, async (args) => {
  const repo = context.registry.get(args.repo_id);
  const result = await new AgentRunsService(repo.root, new PathSandbox(repo.root)).read(args);
  if (args.include_builds) result.builds = await repoBuildStatus(context.registry, args.repo_id);
  audit({ tool: "repo_agent_runs", repo_id: args.repo_id, run_id: args.run_id, counts: { matched: result.matched_count, returned: result.returned_count }, truncated: result.truncated, warnings: result.warnings });
  return createSuccessEnvelope(result, result.mode === "detail" ? `Read agent run ${result.run?.run_id}.` : `Returned ${result.returned_count} agent runs.`, { warnings: result.warnings, truncated: result.truncated });
});

export const agentOperationHandler: ToolHandler = async (input, context) => safeTool<AgentOperationInput>("repo_agent_operation", input, async (args) => {
  const result = await readAgentOperation(context.registry, args);
  audit({ tool: "repo_agent_operation", repo_id: args.repo_id, run_id: args.run_id, truncated: result.controls.truncated });
  return createSuccessEnvelope(result, `Target: ${result.status}. Control receipts do not prove the model followed a steer or the target stopped.`);
});

export const writeAgentReplyHandler: ToolHandler = async (input, context) => safeTool<AgentReplyInput>("repo_write_agent_reply", input, async (args) => {
  const repo = context.registry.get(args.repo_id);
  const result = await new AgentReplyService(repo.root, new PathSandbox(repo.root)).write(args);
  audit({ tool: "repo_write_agent_reply", repo_id: args.repo_id, run_id: args.run_id, paths: [result.written_path], counts: { answers: args.answers.length }, warnings: result.warnings });
  const check = result.next_tool_payloads.repo_agent_operation ? "repo_agent_operation" : "repo_agent_runs";
  return createSuccessEnvelope(result, `Saved reply for turn ${result.turn_index} locally. Check ${check} for delivery.`);
});

export const steerCodexTurnHandler: ToolHandler = async (input, context) => safeTool<CodexSteerInput>("repo_steer_codex_turn", input, async (args) => {
  const receipt = await steerCodexRun(context.registry, args);
  audit({ tool: "repo_steer_codex_turn", repo_id: args.repo_id, run_id: args.run_id });
  return createSuccessEnvelope({ ok: true, ...receipt }, `${"outcome" in receipt.steerState ? "Pi" : "Codex"} steer: ${receipt.delivery} (${receipt.status}). Check repo_agent_operation for delivery, not model compliance.`);
});

export const cancelCodexTaskHandler: ToolHandler = async (input, context) => safeTool<CodexCancelInput>("repo_cancel_codex_task", input, async (args) => {
  const receipt = await cancelCodexRun(context.registry, args);
  audit({ tool: "repo_cancel_codex_task", repo_id: args.repo_id, run_id: args.run_id });
  return createSuccessEnvelope({ ok: true, ...receipt }, `Cancellation: ${receipt.cancel_state}. Check repo_agent_runs for the outcome; use its operation_id with repo_agent_operation for dispatch and ACK.`);
});

export const codexReviewHandler: ToolHandler = async (input, context) => safeTool<CodexReviewInput>("repo_codex_review", input, async (args) => {
  const repo = context.registry.get(args.repo_id);
  const result = await new CodexResultService(repo.root).review(args);
  audit({ tool: "repo_codex_review", repo_id: args.repo_id, run_id: args.run_id, counts: { changed: result.changed_paths.length }, warnings: result.warnings });
  return createSuccessEnvelope(result, `Run ${result.run_id}: ${result.status}.`, { warnings: result.warnings });
});
