import { realpath, stat } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { ZodError, type ZodType } from "zod";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import type { CodexSteerReceipt } from "../contracts/codex-steer.contract.js";
import { AgentRunnerRunIdSchema, formatClientRequestId, type AgentRunnerMetadata } from "../delegation/artifact-contracts.js";
import { runPaths } from "../services/codex-run-paths.js";
import { RepoReaderError } from "../runtime/errors.js";
import type { PlaneRouting } from "./steering-runtime.js";
import { ControlPlaneClient } from "./control-plane-client.js";
import {
  ControlPlaneAnswerAcknowledgementSchema,
  ControlPlaneAnswerCommandStatusSchema,
  ControlPlaneCommandAckSchema,
  ControlPlaneHealthResponseSchema,
  ControlPlaneInteractionAnswerSchema,
  ControlPlaneOperationResponseSchema,
  ControlPlanePendingInteractionsResponseSchema,
  ControlPlanePiSteerResponseSchema,
  ControlPlanePreflightResponseSchema,
  ControlPlaneWorkerStatusSchema,
  type ControlPlaneCommandAck,
  type ControlPlaneAnswerAcknowledgement,
  type ControlPlaneHealth,
  type ControlPlaneInteractionAnswer,
  type ControlPlaneOperation,
  type ControlPlanePendingInteractions,
  type ControlPlanePendingInteractionStatus,
  type ControlPlanePreflight,
  type ControlPlaneRunner,
  type ControlPlaneToolName
} from "./control-plane-contracts.js";

export type CodexControlPlaneAdapterOptions = {
  executablePath: string;
  runner: ControlPlaneRunner;
  repository: {
    repoId: string;
    root: string;
  };
  callTimeoutMs?: number;
  routing?: PlaneRouting;
};

export class CodexControlPlaneAdapter {
  readonly runner: ControlPlaneRunner;
  private readonly client: ControlPlaneClient;
  private readonly repoId: string;
  private readonly configuredRoot: string;
  private approvedRoot: string | undefined;

  constructor(options: CodexControlPlaneAdapterOptions) {
    this.runner = options.runner;
    this.repoId = validateRepoId(options.repository.repoId);
    this.configuredRoot = options.repository.root;
    this.client = new ControlPlaneClient({
      executablePath: options.executablePath,
      runner: options.runner,
      routing: options.routing,
      ...(options.callTimeoutMs === undefined ? {} : { callTimeoutMs: options.callTimeoutMs })
    });
  }

  async connect(): Promise<void> {
    this.approvedRoot ??= await validateApprovedRoot(this.configuredRoot);
    await this.client.connect();
  }

  async health(): Promise<ControlPlaneHealth> {
    return this.callAndParse("codex_health_summary", {}, ControlPlaneHealthResponseSchema);
  }

  async workerAdmission(timeoutMs: number) {
    const tool = "codex_get_worker_status";
    const response = await this.client.call(tool, { runner: this.runner }, timeoutMs);
    return parseResponse(tool, response, ControlPlaneWorkerStatusSchema).admission;
  }

  async preflight(
    { sandbox, approval_policy }: Pick<AgentRunnerMetadata, "sandbox" | "approval_policy"> = {}
  ): Promise<ControlPlanePreflight> {
    const root = this.requireApprovedRoot();
    return this.callAndParse("codex_preflight_project_run", {
      project_id: root,
      cwd: root,
      workflow_kind: "write",
      sandbox, approval_policy,
      live_probe: false
    }, ControlPlanePreflightResponseSchema);
  }

  async submit(
    runId: string,
    {
      resumeThreadId, threadName, model, reasoning_effort, sandbox, approval_policy,
      piProjectId, timeout_seconds, provider, model_id, thinking_level, workerAdmission
    }: {
      resumeThreadId?: string;
      threadName?: string;
      model?: string;
      reasoning_effort?: string;
      sandbox?: AgentRunnerMetadata["sandbox"];
      approval_policy?: AgentRunnerMetadata["approval_policy"];
      piProjectId?: string;
      timeout_seconds?: number;
      provider?: string;
      model_id?: string;
      thinking_level?: string;
      workerAdmission?: "require_compatible" | "existing_only";
    } = {}
  ): Promise<ControlPlaneOperation> {
    const root = this.requireApprovedRoot();
    const identity = controlPlaneClientRequestId(this.repoId, runId);
    const promptPath = runPaths(runId).prompt_path;
    const message = `Read and execute ${promptPath}. Stay within the assigned permissions and exclusions. Use only the current checkout. Never create or manage worktrees.`;
    const pi = this.runner === "pi_rpc";
    const request = resumeThreadId === undefined
      ? { operation_type: "start_chat", thread_mode: "new_thread", title: threadName }
      : { operation_type: "send_message", thread_mode: "continue_thread", chat_id: parseId(resumeThreadId, "chat_id") };
    const response = await this.callAndParse("codex_submit_task", {
      ...request,
      ...(workerAdmission === undefined ? {} : { worker_admission: workerAdmission }),
      ...(pi
        ? { runner: "pi_rpc", timeout_seconds, provider, model_id, thinking_level }
        : { model, reasoning_effort, sandbox, approval_policy }),
      client_request_id: identity,
      project_id: pi ? piProjectId : root,
      cwd: root,
      agent_id: `gpt-repo:${this.repoId}`,
      message
    }, ControlPlaneOperationResponseSchema);
    this.assertRunner(response, "codex_submit_task");
    if (response.clientRequestId !== identity) throw malformedResponse("codex_submit_task", ["clientRequestId"]);
    if (response.operationType !== request.operation_type) throw malformedResponse("codex_submit_task", ["operationType"]);
    if (pi && piProjectId === undefined
      && response.acceptedCwdSha256 !== sha256(root)) {
      throw malformedResponse("codex_submit_task", ["acceptedCwdSha256"]);
    }
    if (request.chat_id !== undefined && response.threadId !== request.chat_id) {
      throw malformedResponse("codex_submit_task", ["threadId"]);
    }
    return response;
  }

  async getStatus(operationId: string, controls?: { steerOperationId?: string }): Promise<ControlPlaneOperation> {
    const parsedOperationId = parseId(operationId, "operation_id");
    const response = await this.callAndParse("codex_get_operation_status", {
      operation_id: parsedOperationId,
      ...(controls ? { include_controls: true, last_messages: 1, progress_events: 0,
        steer_operation_id: controls.steerOperationId } : {})
    }, ControlPlaneOperationResponseSchema);
    this.assertRunner(response, "codex_get_operation_status");
    if (response.operationId !== parsedOperationId) {
      throw malformedResponse("codex_get_operation_status", ["operationId"]);
    }
    if (controls) {
      const receipts = response.controls;
      if (!receipts || receipts.commands.some(command => command.operationId !== parsedOperationId)
        || receipts.steers.some(steer => steer.operationId === parsedOperationId
          || steer.steerState.targetThreadId !== response.threadId || steer.steerState.targetTurnId !== response.turnId
          || (controls.steerOperationId && steer.operationId !== controls.steerOperationId))
        || (controls.steerOperationId && (receipts.commands.length || receipts.steers.length > 1))) {
        throw malformedResponse("codex_get_operation_status", ["controls"]);
      }
      if (controls.steerOperationId && receipts.steers.length === 0) {
        throw new RepoReaderError("RUNNER_CONTROL_PLANE_NOT_FOUND", "No such steer is bound to the selected operation.");
      }
    }
    return response;
  }

  async steerTurn(
    target: ControlPlaneOperation & { projectId: string; threadId: string; turnId: string },
    message: string
  ): Promise<CodexSteerReceipt> {
    this.requireApprovedRoot();
    const pi = this.runner === "pi_rpc";
    if (target.runner !== this.runner) {
      throw new RepoReaderError("RUNNER_STEER_REJECTED", `Only an active ${pi ? "Pi" : "Codex"} turn supports steering.`);
    }
    // The same text on the same bound turn has one durable Plane operation.
    const digest = sha256(JSON.stringify([
      target.clientRequestId, target.operationId, target.projectId, target.threadId, target.turnId, message
    ]));
    const clientRequestId = `gpt-repo:steer:${digest}`;
    const threadId = parseId(target.threadId, "thread_id");
    const turnId = parseId(target.turnId, "expected_turn_id");
    const args = {
      operation_type: "steer_turn",
      thread_id: threadId,
      expected_turn_id: turnId,
      message: `Apply the following steering only within the original Delegation task's authorization scope and exclusions. It does not grant new authorization. Use only the current checkout. Never create or manage worktrees.\n\n${message}`,
      client_request_id: clientRequestId,
      ...(pi ? { runner: "pi_rpc" } : { agent_id: `gpt-repo:${this.repoId}` })
    };
    const parsed = pi
      ? { pi: true as const, response: await this.submitSteer(args, ControlPlanePiSteerResponseSchema, pi) }
      : { pi: false as const, response: await this.submitSteer(args, ControlPlaneOperationResponseSchema, pi) };
    const { response } = parsed;
    const steerState = response.steerState;
    const mismatches = Object.entries({
      runner: response.runner !== this.runner,
      operationType: response.operationType !== "steer_turn",
      operationId: response.operationId === target.operationId,
      clientRequestId: response.clientRequestId !== clientRequestId,
      projectId: response.projectId !== target.projectId,
      threadId: response.threadId !== threadId,
      // Pi's steer is a separate operation with no turnId of its own.
      turnId: !pi && response.turnId !== turnId,
      steerState: !pi && steerState === undefined,
      "steerState.targetThreadId": steerState !== undefined && steerState.targetThreadId !== threadId,
      "steerState.targetTurnId": steerState !== undefined && steerState.targetTurnId !== turnId
    }).filter(([, mismatch]) => mismatch).map(([field]) => field);
    if (mismatches.length > 0) {
      throw new RepoReaderError("RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
        `Control Plane returned a mismatched steer receipt (${mismatches.join(", ")}); delivery is not established. Check repo_agent_operation with the main operation ID before attempting another steer.`,
        { diagnostics: { category: "receipt_identity", tool: "codex_submit_task", paths: mismatches } });
    }
    const pending = ["queued", "starting_app_server", "starting_turn"].includes(response.status);
    if (parsed.pi) {
      return {
        operationId: response.operationId,
        status: response.status,
        delivery: pending || parsed.response.steerState.accepted ? "accepted" : "unconfirmed",
        steerState: parsed.response.steerState
      };
    }
    return {
      operationId: response.operationId,
      status: response.status,
      delivery: pending ? "accepted" : steerState?.accepted ? "delivered" : "unconfirmed",
      steerState: parsed.response.steerState!
    };
  }

  private async submitSteer<T>(args: Record<string, unknown>, schema: ZodType<T>, pi: boolean): Promise<T> {
    try {
      return await this.callAndParse("codex_submit_task", args, schema);
    } catch (error) {
      // Plane checks the exact target again before queueing. Do not forward
      // its raw error text, retry the write, or fall back to a new turn.
      if (error instanceof RepoReaderError) {
        const { category, dispatched, upstream_code } = error.diagnostics;
        if (category === "not_connected" || dispatched === false) throw error;
        if (upstream_code === "CODEX_TURN_NOT_FOUND" || upstream_code === "INVALID_ARGUMENT") {
          throw new RepoReaderError("RUNNER_STEER_REJECTED", `Control Plane rejected the steer: the bound ${pi ? "Pi" : "Codex"} turn is no longer an eligible target.`);
        }
      }
      throw new RepoReaderError("RUNNER_STEER_RECEIPT_UNKNOWN", "Steer receipt is unconfirmed. Check repo_agent_operation with the main operation ID before attempting another steer; Bridge did not resend it.");
    }
  }

  async listPendingInteractions(
    operationId: string,
    status: ControlPlanePendingInteractionStatus | null = "pending"
  ): Promise<ControlPlanePendingInteractions> {
    return this.callAndParse("codex_list_pending_interactions", {
      operation_id: parseId(operationId, "operation_id"),
      status
    }, ControlPlanePendingInteractionsResponseSchema);
  }

  async answerInteraction(
    input: ControlPlaneInteractionAnswer,
    onQueued?: (commandId: string) => Promise<void>
  ): Promise<ControlPlaneAnswerAcknowledgement> {
    const parsed = ControlPlaneInteractionAnswerSchema.safeParse(input);
    if (!parsed.success) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
        "Invalid pending-interaction answer."
      );
    }
    const tool = "codex_answer_pending_interaction";
    const payload = await this.client.call(tool, interactionAnswerArguments(parsed.data));
    if (!("commandId" in payload) && !("commandType" in payload)) {
      return parseResponse(tool, payload, ControlPlaneAnswerAcknowledgementSchema);
    }
    const receipt = parseResponse(tool, payload, ControlPlaneCommandAckSchema);
    if (receipt.commandType !== tool || receipt.status === "failed" || "answered" in payload) {
      throw malformedResponse(tool, ["commandType", "status"]);
    }
    await onQueued?.(receipt.commandId);
    return this.waitForAnswerCommand(receipt.commandId);
  }

  /** Only poll the recorded command. Never resubmit a pending answer. */
  async waitForAnswerCommand(commandId: string): Promise<ControlPlaneAnswerAcknowledgement> {
    const tool = "codex_get_worker_command_status";
    const args = { command_id: parseId(commandId, "command_id") };
    // Limit this invocation's polling even if the worker is offline. The
    // caller retains the receipt so the next invocation can resume safely.
    for (let remaining = 6; remaining > 0; remaining--) {
      const command = await this.callAndParse(tool, args, ControlPlaneAnswerCommandStatusSchema);
      if (command.commandId !== commandId) throw malformedResponse(tool, ["commandId"]);
      if (command.status === "completed") {
        if (command.resultTruncated || command.resultIncluded === false) throw malformedResponse(tool, ["result"]);
        return parseResponse(tool, command.result, ControlPlaneAnswerAcknowledgementSchema);
      }
      if (command.status !== "queued" && command.status !== "running") {
        // A deadline or a lost worker after dispatch is not evidence that
        // the answer failed. Reconcile the exact interaction, never resend.
        if (command.status === "unknown" || command.status === "timed_out") {
          const category = command.status === "unknown" ? "answer_command_unknown" : "answer_command_timed_out";
          throw new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "The worker could not confirm answer delivery.", {
            diagnostics: { category, tool }
          });
        }
        throw new RepoReaderError("RUNNER_CONTROL_PLANE_CALL_FAILED", "The worker could not deliver the answer.", {
          diagnostics: { category: "answer_command_failed", tool }
        });
      }
      if (!command.pollRecommended || remaining === 1) break;
      await delay(Math.max(100, Math.min(2_000, command.recommendedPollAfterSeconds * 1_000)));
    }
    throw new RepoReaderError(
      "RUNNER_CONTROL_PLANE_CALL_FAILED",
      "The worker has not finished delivering the answer.",
      { retryable: true, diagnostics: { category: "answer_command_pending", tool } }
    );
  }

  async interrupt(operationId: string, target?: { threadId: string; turnId: string }): Promise<ControlPlaneCommandAck> {
    const receipt = await this.callAndParse("codex_interrupt_turn", {
      operation_id: parseId(operationId, "operation_id"),
      ...(target === undefined ? {} : {
        thread_id: parseId(target.threadId, "thread_id"),
        turn_id: parseId(target.turnId, "turn_id")
      })
    }, ControlPlaneCommandAckSchema);
    if (receipt.commandType !== "codex_interrupt_turn") throw malformedResponse("codex_interrupt_turn", ["commandType"]);
    return receipt;
  }

  async close(): Promise<void> {
    await this.client.close();
  }

  private assertRunner(operation: ControlPlaneOperation, tool: ControlPlaneToolName): void {
    if (operation.runner !== this.runner) {
      throw malformedResponse(tool, ["runner"]);
    }
  }

  private requireApprovedRoot(): string {
    if (!this.approvedRoot) {
      throw new RepoReaderError(
        "RUNNER_CONTROL_PLANE_CALL_FAILED",
        "Codex control-plane adapter is not connected.",
        { retryable: true, diagnostics: { category: "not_connected" } }
      );
    }
    return this.approvedRoot;
  }

  private async callAndParse<T>(
    tool: ControlPlaneToolName,
    args: Record<string, unknown>,
    schema: ZodType<T>
  ): Promise<T> {
    return parseResponse(tool, await this.client.call(tool, args), schema);
  }
}

function parseResponse<T>(tool: ControlPlaneToolName, payload: unknown, schema: ZodType<T>): T {
  try {
    return schema.parse(payload);
  } catch (error) {
    if (!(error instanceof ZodError)) throw error;
    throw malformedResponse(tool, error.issues.slice(0, 10).map((issue) => issue.path.map(String).join(".")));
  }
}

export function controlPlaneClientRequestId(repoId: string, runId: string): string {
  const validatedRepoId = validateRepoId(repoId);
  const validatedRunId = parseRunId(runId);
  return formatClientRequestId(validatedRepoId, validatedRunId);
}

async function validateApprovedRoot(root: string): Promise<string> {
  try {
    if (!isAbsoluteHostPath(root)) throw new Error("Repository root must be absolute.");
    const canonical = await realpath(root);
    if (!(await stat(canonical)).isDirectory()) throw new Error("Repository root is not a directory.");
    return canonical;
  } catch {
    throw new RepoReaderError(
      "RUNNER_CONTROL_PLANE_STARTUP_FAILED",
      "The approved repository root is unavailable.",
      { diagnostics: { category: "approved_root" } }
    );
  }
}

function validateRepoId(repoId: string): string {
  if (typeof repoId !== "string" || repoId.length < 1 || repoId.length > 200 || /[\0\r\n]/.test(repoId)) {
    throw new RepoReaderError("RUNNER_CONTROL_PLANE_INVALID_REQUEST", "Invalid approved repository id.");
  }
  return repoId;
}

function parseId(value: string, field: string): string {
  if (value.length < 1 || value.length > 1_024 || /[\0\r\n]/.test(value)) {
    throw new RepoReaderError(
      "RUNNER_CONTROL_PLANE_INVALID_REQUEST",
      "Invalid Codex control-plane identity.",
      { diagnostics: { field } }
    );
  }
  return value;
}

function parseRunId(runId: string): string {
  const parsed = AgentRunnerRunIdSchema.safeParse(runId);
  if (!parsed.success) {
    throw new RepoReaderError("RUNNER_CONTROL_PLANE_INVALID_REQUEST", "Invalid Delegation run id.");
  }
  return parsed.data;
}

function interactionAnswerArguments(
  answer: ReturnType<typeof ControlPlaneInteractionAnswerSchema.parse>
): Record<string, unknown> {
  switch (answer.kind) {
    case "approval":
      return {
        interaction_id: answer.interactionId,
        ...(answer.decision === undefined ? {} : { decision: answer.decision }),
        ...(answer.decisionPayload === undefined ? {} : { decision_payload: answer.decisionPayload })
      };
    case "user_input":
      return { interaction_id: answer.interactionId, answers: answer.answers };
    case "elicitation":
      return {
        interaction_id: answer.interactionId,
        action: answer.action,
        ...(answer.content === undefined ? {} : { content: answer.content })
      };
    case "permissions":
      return {
        interaction_id: answer.interactionId,
        permissions: answer.permissions,
        scope: answer.scope
      };
  }
}

function malformedResponse(tool: ControlPlaneToolName, paths: string[]): RepoReaderError {
  return new RepoReaderError(
    "RUNNER_CONTROL_PLANE_RESPONSE_INVALID",
    "Codex control plane returned a malformed required response.",
    { diagnostics: { category: "schema", tool, paths } }
  );
}
