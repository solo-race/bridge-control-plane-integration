import process from "node:process";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { setTimeout } from "node:timers";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, InitializeRequestSchema, ListToolsRequestSchema, McpError } from "@modelcontextprotocol/sdk/types.js";

const scenarioFilePath = process.env.FAKE_CONTROL_PLANE_SCENARIO_FILE;
const scenario = scenarioFilePath && existsSync(scenarioFilePath)
  ? readFileSync(scenarioFilePath, "utf8").trim() || "valid"
  : process.env.FAKE_CONTROL_PLANE_SCENARIO || "valid";
const executionMode = process.env.CODEX_MCP_EXECUTION_MODE;
const piProject = process.env.FAKE_CONTROL_PLANE_PI_PROJECT_ID;
const piCwd = process.env.FAKE_CONTROL_PLANE_PI_CWD;
const launchLogPath = process.env.FAKE_CONTROL_PLANE_LAUNCH_LOG;
const environmentLogPath = process.env.FAKE_CONTROL_PLANE_ENVIRONMENT_LOG;
const callLogPath = process.env.FAKE_CONTROL_PLANE_CALL_LOG;
const idempotencyStatePath = process.env.FAKE_CONTROL_PLANE_IDEMPOTENCY_STATE;
const interruptMode = process.env.FAKE_CONTROL_PLANE_INTERRUPT_MODE;
const interruptAckStatus = process.env.FAKE_CONTROL_PLANE_INTERRUPT_ACK_STATUS;
const interruptAckStatusOnce = process.env.FAKE_CONTROL_PLANE_INTERRUPT_ACK_STATUS_ONCE;
const MAX_IDEMPOTENCY_OPERATIONS = 64;
const MAX_IDEMPOTENCY_STATE_BYTES = 64 * 1024;
const durableIdempotency = readDurableIdempotencyState(idempotencyStatePath);
const operations = new Map(durableIdempotency.operations.map((operation) => [operation.operationId, operation]));
const answeredInteractions = new Map((durableIdempotency.answers || []).map((answer) => [answer.interactionId, answer]));
let operationSequence = durableIdempotency.operationSequence;
let lostAckEmitted = durableIdempotency.lostAckEmitted;
let expiredWorkerRequestId;

if (launchLogPath) appendFileSync(launchLogPath, `${process.pid}\n`, "utf8");
if (environmentLogPath) {
  const environment = {
    executionMode,
    permissionMode: process.env.CODEX_MCP_PERMISSION_MODE ?? null,
    logPath: process.env.CODEX_CONTROL_PLANE_MCP_LOG ?? null,
    instructionsFile: process.env.CODEX_MCP_INSTRUCTIONS_FILE ?? null,
    bridgeConfig: process.env.CODEX_WORKSPACE_BRIDGE_CONFIG ?? null,
    piAgentDir: process.env.PI_CODING_AGENT_DIR ?? null,
    piSessionDir: process.env.PI_SESSION_DIR ?? null
  };
  writeFileSync(environmentLogPath, `${JSON.stringify(environment)}\n`, "utf8");
}

const stableTools = [
  "codex_health_summary",
  "codex_get_worker_status",
  "codex_preflight_project_run",
  "codex_submit_task",
  "codex_get_operation_status",
  "codex_list_pending_interactions",
  "codex_answer_pending_interaction",
  "codex_interrupt_turn"
];

const server = new Server(
  { name: "fake-codex-control-plane", version: "1.0.0" },
  { capabilities: { tools: {} } }
);

if (scenario === "startup-sqlite-busy") {
  server.setRequestHandler(InitializeRequestSchema, () => {
    throw new McpError(-32010, "Untrusted DB failure.", { category: "sqlite_busy", lockWaitMs: 315, retryCount: 2 });
  });
}
if (scenario === "startup-exit") {
  server.setRequestHandler(InitializeRequestSchema, () => process.exit(23));
}

server.setRequestHandler(ListToolsRequestSchema, () => ({
  tools: stableTools.map((name) => ({ name, inputSchema: { type: "object" } }))
}));

server.setRequestHandler(CallToolRequestSchema, (request, { requestId }) => {
  const name = request.params.name;
  const args = request.params.arguments || {};
  if (callLogPath) appendFileSync(callLogPath, `${JSON.stringify({ name, args })}\n`, "utf8");
  if (executionMode !== "client") {
    return toolError("INVALID_ARGUMENT", "Tests require forced client execution mode.");
  }
  switch (name) {
    case "codex_health_summary":
      if (scenario === "bad-worker-frames") process.stdout.write("{Untrusted unrelated frame\n");
      if (scenario === "late-protocol-error") {
        // A response for an expired request. The SDK includes the entire
        // body of unexpected responses in the protocol error message.
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: 9999, result: { text: "Untrusted late receipt." } }) + "\n");
        throw new McpError(-32602, "Untrusted RPC error.");
      }
      if (piProject) return toolSuccess({ ...validHealth(), overallStatus: "broken" });
      if (scenario === "health-tool-error") {
        return toolError("CODEX_STATE_BUSY", "Raw upstream detail must not be logged.", true);
      }
      if (scenario === "malformed-health") return toolSuccess({ ok: true, overallStatus: "healthy" });
      if (scenario === "degraded-health" || scenario === "degraded-preflight-not-ready") {
        return toolSuccess({
          ...validHealth(),
          overallStatus: "degraded",
          nextRecommendedAction: "inspect_health"
        });
      }
      if (scenario === "broken-health" || scenario === "broken-health-no-worker") {
        return toolSuccess({
          ...validHealth(),
          overallStatus: "broken",
          nextRecommendedAction: "repair_health"
        });
      }
      if (scenario === "broken-health-after-submit" && countCalls("codex_health_summary") > 1) {
        return toolSuccess({
          ...validHealth(),
          overallStatus: "broken",
          nextRecommendedAction: "repair_health"
        });
      }
      return toolSuccess(validHealth());
    case "codex_preflight_project_run":
      if (scenario === "preflight-allowlist" || (scenario === "submit-db-unlocked-lost-ack" && lostAckEmitted)) {
        if (args.sandbox !== "workspace-write" || args.approval_policy !== "never") {
          const field = args.sandbox !== "workspace-write" ? "sandbox" : "approval_policy";
          return toolError("CODEX_PERMISSION_DENIED", "Untrusted path /private/config.", false, { field });
        }
      }
      if (scenario === "preflight-disallowed-root") {
        return toolError("INVALID_ARGUMENT", "cwd is outside configured allowed roots.");
      }
      if (scenario === "malformed-preflight") return toolSuccess({ ok: true, status: "ok" });
      if (args.project_id !== args.cwd || args.workflow_kind !== "write" || args.live_probe !== false) {
        return toolError("INVALID_ARGUMENT", "Preflight translation was invalid.");
      }
      if (piProject || scenario === "preflight-not-ready" || scenario === "preflight-no-worker" || scenario === "degraded-preflight-not-ready") {
        return { ...toolSuccess({
          ok: false,
          status: "failed",
          cwd: args.cwd,
          projectId: "canonical-project",
          checks: [{ name: "account", status: "error", message: "Codex account is not authenticated." }],
          nextRecommendedAction: "repair_repository",
          pollRecommended: false
        }), isError: true };
      }
      if (scenario === "preflight-redacted-cwd") {
        return toolSuccess({
          ok: true,
          status: "ok",
          cwd: "<agent-safe-path-reference>",
          projectId: "canonical-project",
          checks: [{ name: "allowed_root", status: "ok", message: "Allowed." }],
          nextRecommendedAction: "start_workflow",
          pollRecommended: false
        });
      }
      if (scenario === "preflight-root-mismatch") {
        return toolSuccess({
          ok: true,
          status: "ok",
          cwd: `${args.cwd}/foreign-root`,
          projectId: "canonical-project",
          checks: [{ name: "allowed_root", status: "ok", message: "Allowed." }],
          nextRecommendedAction: "start_workflow"
        });
      }
      return toolSuccess({
        ok: true,
        status: "ok",
        cwd: args.cwd,
        projectId: "canonical-project",
        checks: [{ name: "allowed_root", status: "ok", message: "Allowed." }],
        nextRecommendedAction: "start_workflow",
        pollRecommended: false,
        ...(scenario === "legacy-policy" ? {} : { runtimePolicy: {
          mode: "default", source: "codex", runtimePolicyAdjusted: false,
          requestedSandbox: args.sandbox ?? null, requestedApprovalPolicy: args.approval_policy ?? null,
          effectiveSandbox: scenario === "downgrade-policy" ? "read-only" : args.sandbox ?? null,
          effectiveApprovalPolicy: args.approval_policy ?? null,
          appliedSandbox: null, appliedApprovalPolicy: null, appliedSource: null
        } }),
        futurePreflightField: { accepted: true }
      });
    case "codex_get_worker_status": {
      if (!["codex_app_server", "pi_rpc"].includes(args.runner)) return toolError("INVALID_ARGUMENT", "Missing runner.");
      if (scenario === "worker-legacy") return toolSuccess({ ok: true, workers: [] });
      if (scenario === "worker-contradiction") return toolSuccess({
        ok: true, admission: { ready: true, reason: "no_live_worker" }
      });
      if (scenario === "worker-timeout" || (scenario === "worker-timeout-once" && countCalls(name) === 1)) return new Promise(() => {});
      if (scenario === "worker-db-locked" || (scenario === "worker-db-unlocked" && countCalls(name) === 1)) {
        return toolError("CODEX_STATE_BUSY", "Untrusted path /private/db.", true, {
          category: "sqlite_busy", lockWaitMs: 315, retryCount: 2
        });
      }
      if (scenario === "bad-worker-frames") {
        const call = countCalls(name);
        if (call === 1) process.stdout.write("{Untrusted invalid JSON\n");
        if (call === 2) {
          expiredWorkerRequestId = requestId;
          process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: requestId, result: null }) + "\n");
        }
        if (call === 3) process.stdout.write(JSON.stringify({
          jsonrpc: "2.0", id: expiredWorkerRequestId, result: toolSuccess({ text: "Untrusted late receipt." })
        }) + "\n");
        return new Promise(() => {});
      }
      const unavailable = scenario.startsWith("worker-deny-") ? scenario.slice("worker-deny-".length)
        : ["broken-health-no-worker", "preflight-no-worker"].includes(scenario) || (scenario === "worker-starting" && countCalls(name) === 1)
          ? "no_live_worker" : null;
      return toolSuccess({
        ok: true, admission: { ready: !unavailable, reason: unavailable ?? "compatible_worker_available" }
      });
    }
    case "codex_submit_task":
      return submit(args);
    case "codex_get_operation_status": {
      if (args.operation_id === "missing" || scenario === "steer-operation-missing") {
        return toolError("INVALID_ARGUMENT", "Codex operation was not found.");
      }
      if (args.operation_id === "invalid") {
        return toolError("INVALID_ARGUMENT", "Operation id is invalid.");
      }
      if (args.operation_id === "busy") {
        return toolError("CODEX_STATE_BUSY", "State DB is busy.", true);
      }
      if (scenario === "malformed-status") {
        const operation = [...operations.values()][0] || validOperation("malformed-operation", "gpt-repo:repo:run");
        const malformed = { ...operation };
        delete malformed.operationId;
        return toolSuccess(malformed);
      }
      if (scenario === "malformed-status-state") {
        const operation = [...operations.values()][0] || validOperation("malformed-operation", "gpt-repo:repo:run");
        const malformed = { ...operation };
        delete malformed.status;
        return toolSuccess(malformed);
      }
      const operation = operations.get(args.operation_id) || operationFromCallLog(args.operation_id);
      if (scenario === "pi-readonly-review") {
        const status = operationWithStatus({ ...operation, threadId: operation.threadId ?? "pi-thread" },
          configuredOperationStatus(args.operation_id));
        if (status.status !== "completed") return toolSuccess(status);
        return toolSuccess({
          ...status, reconciliationState: { trustedTerminal: true },
          sessionResult: { produced: true, source: "assistant" },
          finalReport: {
            text: "Reviewed src/app.ts: no defects found in the exported constant.",
            truncated: false, threadId: status.threadId, turnId: status.turnId
          }
        });
      }
      if (scenario.startsWith("execution-")) {
        const failed = scenario === "execution-failed";
        const red = scenario === "execution-red";
        const status = operationWithStatus({
          ...operation, threadId: operation.threadId ?? "thread-1", turnId: "turn-1"
        }, failed ? "failed" : "completed");
        return toolSuccess({
          ...status,
          executionObservation: {
            state: "terminal", process: { state: "exited", exitCode: failed ? 12 : 0 }
          },
          reconciliationState: { trustedTerminal: scenario !== "execution-untrusted" },
          sessionResult: { produced: !failed, source: failed ? null : "assistant" },
          executionEvidence: {
            truncated: scenario === "execution-truncated" || scenario.startsWith("execution-earlier-"),
            ...(scenario.startsWith("execution-earlier-") ? { earlierTests: scenario.slice("execution-earlier-".length) } : {}),
            actions: [
              { kind: "write", test: null, outcome: "succeeded", durationMs: 10, exitCode: null, observedAt: new Date().toISOString() },
              {
                kind: "command", test: "pnpm test", outcome: red ? "failed" : "succeeded", exitCode: red ? 1 : 0,
                durationMs: 120, observedAt: new Date().toISOString(), rawArgs: "private command line"
              }
            ]
          },
          finalReport: {
            text: "已完成。测试通过。 token=fixture_unsafe_secret", truncated: false,
            threadId: status.threadId, turnId: scenario === "execution-foreign" ? "other" : status.turnId
          }
        });
      }
      if (scenario === "observation-progress") {
        const poll = countCalls(name);
        if (poll === 3) return toolError("CODEX_STATE_BUSY", "State DB is busy.", true);
        return toolSuccess(observedOperation(operation, poll));
      }
      if (scenario === "observation-setup-denied") {
        const at = "2026-12-20T12:01:00.000000+00:00";
        return toolSuccess({
          ...operationWithStatus(operation, "failed"), turnStatus: null, completedAt: at,
          lastError: "private App Server error", runtimePolicy: {
            mode: "default", source: "codex", requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access",
            requestedApprovalPolicy: null, effectiveApprovalPolicy: null, appliedSource: "thread/start",
            appliedSandbox: "read-only", appliedApprovalPolicy: "on-request", runtimePolicyAdjusted: false
          },
          reconciliationState: {
            trustedTerminal: true, terminalEvidenceSource: "operation.pre_turn_rejection", terminalEventAt: at,
            preTurnRejection: { code: "CODEX_PERMISSION_DENIED", field: "sandbox", debug: "private RPC details" }
          }
        });
      }
      if (scenario === "observation-late-trusted" || scenario === "observation-late-untrusted") {
        return toolSuccess({
          ...operationWithStatus(operation, "failed"),
          createdAt: "2026-12-20T10:00:01Z", startedAt: "2026-12-20T10:06:00Z", completedAt: "2026-12-20T12:01:00Z",
          threadId: "thread-1", turnId: "turn-1",
          turnStatus: {
            threadId: "thread-1", turnId: "turn-1", startedAt: "2026-12-20T10:07:00Z",
            completedAt: "2026-12-20T12:00:00.000000+00:00", lastError: "private upstream detail"
          },
          reconciliationState: {
            trustedTerminal: scenario === "observation-late-trusted", terminalEventAt: "2026-12-20T12:00:00.000000+00:00"
          }
        });
      }
      if (args.include_controls && scenario.startsWith("steer-controls-")) {
        return toolSuccess(boundControls(operation, args));
      }
      if (scenario.startsWith("steer-pi-") && operation.runner === "pi_rpc" && operation.operationType !== "steer_turn") {
        return toolSuccess(piSteerTarget(operation));
      }
      if (scenario.startsWith("steer-") && operation.operationType !== "steer_turn") {
        if (scenario === "steer-queued") return toolSuccess(operation);
        const cwd = scenario === "steer-foreign-cwd" ? join(operation.cwd, "foreign") : operation.cwd;
        return toolSuccess(operationWithStatus({
          ...operation,
          cwd,
          threadId: "thread-1",
          turnId: "turn-1",
          projectId: scenario === "steer-foreign-project" ? "foreign-project" : operation.projectId
        }, scenario === "steer-ended" ? "completed" : "running"));
      }
      if (scenario === "pi-status-wrong-runner") {
        return toolSuccess({ ...operation, runner: "codex_app_server" });
      }
      if (scenario === "pi-status-wrong-operation") {
        return toolSuccess({ ...operation, operationId: "foreign-operation" });
      }
      if (scenario === "pi-worker-failed") {
        return toolSuccess({ ...operationWithStatus(operation, "failed"), turnId: null, lastError: "Pi executable was not found." });
      }
      if (["resume-completed", "resume-lost-ack"].includes(scenario) && operation.runner !== "pi_rpc" && operation.operationId === "operation-1") {
        return toolSuccess(operationWithStatus({ ...operation, threadId: "thread-resume", chatId: "thread-resume", turnId: "turn-source" }, "completed"));
      }
      if (scenario === "status-client-request-mismatch") {
        return toolSuccess({ ...operation, clientRequestId: "gpt-repo:foreign:2026-08-28T140000Z-foreign" });
      }
      if (scenario === "status-project-mismatch") {
        return toolSuccess({ ...operation, projectId: "foreign-project" });
      }
      if (scenario === "status-operation-type-mismatch") {
        return toolSuccess({ ...operation, operationType: "send_message" });
      }
      if (scenario === "operation-status-running-bound-turn") {
        return toolSuccess(operationWithStatus({ ...operation, threadId: "thread-1", turnId: "turn-1" }, "running"));
      }
      const responseVariant = configuredOperationResponseVariant(args.operation_id);
      if (responseVariant === "client_request_mismatch") {
        return toolSuccess({ ...operation, clientRequestId: "gpt-repo:foreign:2026-08-28T140000Z-foreign" });
      }
      if (responseVariant === "missing_operation_id") {
        const malformed = { ...operation };
        delete malformed.operationId;
        return toolSuccess(malformed);
      }
      const requestedStatus = configuredOperationStatus(args.operation_id) || operationStatusForScenario(scenario);
      if (requestedStatus === "running" && scenario === "answer-poll-busy") {
        return toolError("CODEX_STATE_BUSY", "State DB is busy.", true);
      }
      if (requestedStatus === "running" && (scenario === "answer-poll-stale" || scenario === "answer-poll-fresh")) {
        return toolSuccess({
          ...operationWithStatus(operation, requestedStatus),
          executionObservation: {
            state: "current", currentStatus: "running",
            lastObservedAt: scenario === "answer-poll-stale" ? "2020-01-01T00:00:00Z" : new Date().toISOString()
          }
        });
      }
      if (requestedStatus !== undefined) {
        return toolSuccess(operationWithStatus(operation, requestedStatus));
      }
      // A live operation whose guidance asks for something the runner may never
      // execute: the action is recorded as rejected guidance, never performed.
      if (scenario === "operation-status-repair-guidance") {
        return toolSuccess(operationWithStatus(operation, "running", "repair_operation"));
      }
      return toolSuccess(operation);
    }
    case "codex_list_pending_interactions":
      if (scenario === "projection-busy") return toolError("CODEX_STATE_BUSY", "State DB is busy.", true);
      return toolSuccess(pendingInteractions(args));
    case "codex_answer_pending_interaction":
      return answerPendingInteraction(args);
    case "codex_get_worker_command_status":
      return answerWorkerStatus(args);
    case "codex_interrupt_turn":
      return interruptTurn(name);
    default:
      return toolError("INVALID_ARGUMENT", "Unsupported fake tool.");
  }
});

await server.connect(new StdioServerTransport());

if (scenario === "unexpected-exit") {
  setTimeout(() => process.exit(23), 150);
}

function validHealth() {
  return {
    ok: true,
    overallStatus: "healthy",
    version: {
      serverName: "codex-control-plane-mcp",
      serverVersion: "0.2.1",
      contractVersion: "1",
      toolSurfaceHash: "a".repeat(64),
      guideVersion: "codex-mcp-agent-guide/v1",
      guideHash: "b".repeat(64),
      stableTools,
      futureVersionField: true
    },
    nextRecommendedAction: "none",
    pollRecommended: false,
    futureHealthField: true
  };
}

function submit(args) {
  if (args.operation_type === "steer_turn") return submitSteer(args);
  const pi = args.runner === "pi_rpc";
  const allowedKeys = new Set([
    "worker_admission",
    "operation_type",
    "thread_mode",
    "chat_id",
    "client_request_id",
    "project_id",
    "cwd",
    "agent_id",
    "title",
    "message",
    ...(pi ? ["runner", "timeout_seconds", "provider", "model_id", "thinking_level"] : ["model", "reasoning_effort", "sandbox", "approval_policy"])
  ]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    return toolError("INVALID_ARGUMENT", "Submit contained unrestricted arguments.");
  }
  const resume = args.operation_type === "send_message" && args.thread_mode === "continue_thread" && typeof args.chat_id === "string";
  const newThread = args.operation_type === "start_chat" && args.thread_mode === "new_thread" && args.chat_id === undefined;
  if ((resume && args.title !== undefined) || (args.title !== undefined && typeof args.title !== "string") || (!resume && !newThread)) {
    return toolError("INVALID_ARGUMENT", "Submit operation semantics were invalid.");
  }
  if (pi) {
    if (!piProject || (args.project_id !== undefined && args.project_id !== piProject) || args.cwd !== piCwd) {
      return toolError("CODEX_PROJECT_NOT_FOUND", "Pi project was not found in the registry.");
    }
    if ((args.provider === undefined) !== (args.model_id === undefined)
      || (resume && (args.project_id !== piProject || ![...operations.values()].some((operation) =>
        operation.runner === "pi_rpc" && operation.operationType === "start_chat" && operation.threadId === args.chat_id)))) {
      return toolError("INVALID_ARGUMENT", "Pi submission options were invalid.");
    }
    if (args.timeout_seconds !== undefined
      && (!Number.isInteger(args.timeout_seconds) || args.timeout_seconds < 1)) {
      return toolError("INVALID_ARGUMENT", "Pi timeout must be a positive integer.");
    }
    if (scenario === "pi-model-rejected") {
      return toolError("INVALID_ARGUMENT", "Pi does not support this model.");
    }
  } else if (args.project_id !== args.cwd || typeof args.project_id !== "string") {
    return toolError("INVALID_ARGUMENT", "Submit project boundary was invalid.");
  }
  const identity = String(args.client_request_id || "");
  const identityMatch = /^gpt-repo:([^:\r\n]+):(\d{4}-\d{2}-\d{2}T\d{6}Z-[a-z0-9][a-z0-9-]{0,79})$/.exec(identity);
  if (!identityMatch || args.agent_id !== `gpt-repo:${identityMatch[1]}`) {
    return toolError("INVALID_ARGUMENT", "Submit retry identity was invalid.");
  }
  const expectedMessage = `Read and execute .chatgpt/codex-runs/${identityMatch[2]}/PROMPT.md. Stay within the assigned permissions and exclusions. Use only the current checkout. Never create or manage worktrees.`;
  if (args.message !== expectedMessage) {
    return toolError("INVALID_ARGUMENT", "Submit message did not reference only the authoritative prompt artifact.");
  }
  if (scenario === "submit-denied") {
    return toolError("CODEX_PERMISSION_DENIED", "Untrusted path /private/config.", true,
      { field: "sandbox", allowed: ["read-only"] });
  }
  if (scenario === "submit-db-locked" || scenario === "submit-db-unknown"
    || (scenario.startsWith("submit-db-unlocked") && countCalls("codex_submit_task") === 1)) {
    return toolError("CODEX_STATE_BUSY", "Untrusted path /private/db.", true, {
      category: "sqlite_busy", lockWaitMs: 315, retryCount: 2,
      ...(scenario === "submit-db-unknown" ? {} : { submissionState: "not_committed" })
    });
  }
  if (scenario === "submit-failure") {
    return toolError("CODEX_STATE_BUSY", "State DB is busy.", true);
  }
  let operation = [...operations.values()].find((candidate) => candidate.clientRequestId === identity);
  if (!operation) {
    if (args.worker_admission === "existing_only") {
      return toolError("CODEX_SUBMISSION_UNCONFIRMED", "The original operation could not be confirmed.", true);
    }
    if (args.worker_admission === "require_compatible" && scenario === "worker-lost-at-submit") {
      return toolError("CODEX_WORKER_UNAVAILABLE", "Untrusted upstream message.", true, { reason: "stale_heartbeat" });
    }
    if (scenario === "submit-project-not-found") {
      return toolError("CODEX_PROJECT_NOT_FOUND", "Codex project was not found.");
    }
    operationSequence += 1;
    operation = validOperation(`operation-${operationSequence}`, identity);
    operation.cwd = args.cwd;
    if (pi) Object.assign(operation, {
      projectId: piProject,
      runner: "pi_rpc",
      threadId: `pi:${operation.operationId}`,
      chatId: `pi:${operation.operationId}`,
      acceptedCwdSha256: createHash("sha256")
        .update(scenario === "pi-cwd-mismatch" ? join(piCwd, "foreign") : piCwd).digest("hex")
    });
    if (resume) Object.assign(operation, { operationType: "send_message", threadId: args.chat_id, chatId: args.chat_id });
    if (scenario === "malformed-submit") delete operation.clientRequestId;
    if (scenario === "submit-project-mismatch" || scenario === "submit-lost-ack-project-mismatch") {
      operation.projectId = "foreign-project";
    }
    operations.set(operation.operationId, operation);
    writeDurableIdempotencyState();
  }
  if ((lostAckScenario(scenario) || (scenario === "resume-lost-ack" && resume)) && !lostAckEmitted) {
    lostAckEmitted = true;
    writeDurableIdempotencyState();
    process.exit(23);
  }
  return toolSuccess(scenario === "observation-progress" ? observedOperation(operation, 0) : operation);
}

function observedOperation(operation, poll) {
  const at = "2026-12-20T12:01:03.123000+00:00";
  return {
    ...operationWithStatus(operation, "running"),
    pollRecommended: false,
    executionObservation: {
      state: "current", recordedStatus: "running", currentStatus: "running", lastObservedAt: at,
      stage: poll === 0 ? "waiting_for_model" : "executing_tool", process: { state: "running" },
      connection: "connected", method: "progress", rawCommand: "private"
    },
    reconciliationState: { trustedTerminal: false, terminalEventAt: null },
    ...(poll > 3 ? { interruptState: { requestedAt: at, acknowledgedAt: at } } : {})
  };
}

function boundControls(operation, args) {
  const at = "2026-12-20T12:00:00.000000+00:00";
  const stopped = scenario === "steer-controls-interrupted";
  const delivery = { claimedAt: at, dispatchingAt: at, sentAt: at, acknowledgedAt: at };
  const steer = {
    operationId: "operation-2", status: "running", createdAt: at, claimedAt: at, startedAt: at,
    steerState: {
      ...delivery, accepted: true, targetThreadId: "thread-1",
      targetTurnId: scenario === "steer-controls-turn-mismatch" ? "replacement-turn" : "turn-1",
      clientUserMessageId: "mcp-steer:operation-2", message: "private-steer"
    }
  };
  const commands = [
    {
      operationId: scenario === "steer-controls-command-mismatch" ? "foreign-operation" : operation.operationId,
      commandId: "cmd-interrupt", commandType: "codex_interrupt_turn", status: "completed", delivery,
      result: { requestAccepted: true, interrupted: false, terminalConfirmed: false, lastError: "private-error" }
    },
    {
      operationId: operation.operationId, commandId: "cmd-answer", commandType: "codex_answer_pending_interaction",
      status: "timed_out", delivery: { ...delivery, reason: "deadline_elapsed" },
      interactionId: "int-reply", interactionStatus: "answered", resolvedAt: at,
      result: { response: "private-answer" }, request: { args: "private-command" }
    }
  ];
  const filter = args.steer_operation_id;
  return {
    ...operationWithStatus(operation, stopped ? "interrupted" : "running"),
    threadId: "thread-1", turnId: "turn-1",
    projectId: scenario === "steer-controls-project-mismatch" ? "foreign-project" : operation.projectId,
    interruptState: { acknowledgedAt: at, confirmedAt: stopped ? at : null },
    controls: {
      commands: filter ? [] : commands, truncated: false,
      steers: !filter || filter === steer.operationId || scenario === "steer-controls-filter-mismatch" ? [steer] : []
    }
  };
}

function submitSteer(args) {
  if (args.runner === "pi_rpc") return submitPiSteer(args);
  if (scenario === "steer-stale") {
    return toolError("CODEX_TURN_NOT_FOUND", "Raw stale turn detail.");
  }
  const existing = [...operations.values()].find((operation) => operation.clientRequestId === args.client_request_id);
  if (existing) return toolSuccess(existing);
  if (args.thread_id !== "thread-1" || args.expected_turn_id !== "turn-1") {
    return toolError("INVALID_ARGUMENT", "Incorrect steer target.");
  }
  const acked = scenario === "steer-delivered";
  const status = acked ? "completed" : scenario === "steer-worker-stale" ? "failed" : "queued";
  const operation = {
    ...operationWithStatus(validOperation(`operation-${++operationSequence}`, args.client_request_id), status),
    operationType: "steer_turn",
    threadId: args.thread_id,
    turnId: args.expected_turn_id,
    steerState: { accepted: acked, targetThreadId: args.thread_id, targetTurnId: args.expected_turn_id }
  };
  operations.set(operation.operationId, operation);
  writeDurableIdempotencyState();
  if (scenario === "steer-lost-ack") process.exit(23);
  if (scenario === "steer-mismatched-receipt") {
    return toolSuccess({ ...operation, steerState: { ...operation.steerState, targetTurnId: "replacement-turn" } });
  }
  if (scenario === "steer-missing-target-state") return toolSuccess({ ...operation, steerState: undefined });
  if (scenario === "steer-malformed-receipt") return toolSuccess({ ...operation, status: 7 });
  return toolSuccess(operation);
}

function piSteerTarget(operation) {
  const promptDisposition = {
    "steer-pi-prompt-not-started": "not_started",
    "steer-pi-prompt-disposition-omitted": undefined,
    "steer-pi-prompt-malformed": 42
  };
  return {
    ...operationWithStatus(operation, "running"),
    turnId: `pi:turn-${operation.operationId}`,
    projectId: scenario === "steer-pi-foreign-project" ? "foreign-project" : operation.projectId,
    runnerState: scenario === "steer-pi-runner-state-omitted" ? undefined : {
      promptDisposition: Object.hasOwn(promptDisposition, scenario) ? promptDisposition[scenario] : "started"
    }
  };
}

function submitPiSteer(args) {
  const allowed = ["runner", "operation_type", "thread_id", "expected_turn_id", "message", "client_request_id"];
  if (Object.keys(args).length !== allowed.length || Object.keys(args).some((key) => !allowed.includes(key))
    || !/^gpt-repo:steer:[a-f0-9]{64}$/.test(args.client_request_id)) {
    return toolError("INVALID_ARGUMENT", "Pi steer contained invalid arguments.");
  }
  const existing = [...operations.values()].find((operation) => operation.clientRequestId === args.client_request_id);
  if (existing) return toolSuccess(existing);
  const target = [...operations.values()]
    .filter((operation) => operation.runner === "pi_rpc" && ["start_chat", "send_message"].includes(operation.operationType))
    .map(piSteerTarget)
    .find((operation) => operation.threadId === args.thread_id && operation.turnId === args.expected_turn_id);
  if (target?.runnerState?.promptDisposition !== "started" || scenario === "steer-pi-stale") {
    return toolError("INVALID_ARGUMENT", "Raw stale turn detail.");
  }
  const disposition = scenario === "steer-pi-rpc-queued" ? "queued" : scenario === "steer-pi-rpc-handled" ? "handled" : null;
  const unknown = scenario === "steer-pi-worker-unknown";
  const operation = {
    ...operationWithStatus(validOperation(`operation-${++operationSequence}`, args.client_request_id),
      disposition ? "completed" : unknown ? "failed" : "queued"),
    runner: "pi_rpc",
    operationType: "steer_turn",
    projectId: target.projectId,
    threadId: target.threadId,
    turnId: null,
    steerState: {
      targetThreadId: target.threadId,
      targetTurnId: target.turnId,
      clientUserMessageId: null,
      accepted: disposition !== null,
      disposition,
      outcome: disposition ? "accepted" : unknown ? "unknown" : "pending"
    }
  };
  operations.set(operation.operationId, operation);
  writeDurableIdempotencyState();
  if (scenario === "steer-pi-lost-ack") process.exit(23);
  if (scenario === "steer-pi-mismatched-receipt") {
    return toolSuccess({ ...operation, steerState: { ...operation.steerState, targetThreadId: "replacement-thread", targetTurnId: "replacement-turn" } });
  }
  if (scenario === "steer-pi-malformed-receipt") {
    return toolSuccess({
      ...operation,
      steerState: {
        accepted: operation.steerState.accepted,
        targetThreadId: operation.steerState.targetThreadId,
        targetTurnId: operation.steerState.targetTurnId
      }
    });
  }
  return toolSuccess(operation);
}

function readDurableIdempotencyState(path) {
  if (!path || !existsSync(path)) {
    return { operationSequence: 0, lostAckEmitted: false, operations: [], answers: [] };
  }
  try {
    const raw = readFileSync(path, "utf8");
    if (Buffer.byteLength(raw, "utf8") > MAX_IDEMPOTENCY_STATE_BYTES) {
      throw new Error("Fake control-plane idempotency sidecar exceeded its bounded size.");
    }
    const parsed = JSON.parse(raw);
    if (parsed?.schema_version !== 1 || !Array.isArray(parsed.operations)) {
      throw new Error("Fake control-plane idempotency sidecar has an invalid schema.");
    }
    const operations = parsed.operations.filter((operation) => operation && typeof operation === "object");
    if (operations.length > MAX_IDEMPOTENCY_OPERATIONS) {
      throw new Error("Fake control-plane idempotency sidecar exceeded its bounded operation count.");
    }
    return {
      operationSequence: Number.isSafeInteger(parsed.operation_sequence) && parsed.operation_sequence >= 0
        ? parsed.operation_sequence
        : 0,
      lostAckEmitted: parsed.lost_ack_emitted === true,
      operations,
      answers: Array.isArray(parsed.answers)
        ? parsed.answers.filter((answer) => answer && typeof answer === "object")
        : []
    };
  } catch (error) {
    throw new Error(`Unable to read fake control-plane idempotency sidecar: ${error.message}`);
  }
}

function writeDurableIdempotencyState() {
  if (!idempotencyStatePath) return;
  const operationsToPersist = [...operations.values()];
  if (operationsToPersist.length > MAX_IDEMPOTENCY_OPERATIONS) {
    throw new Error("Fake control-plane idempotency sidecar exceeded its bounded operation count.");
  }
  const serialized = `${JSON.stringify({
    schema_version: 1,
    operation_sequence: operationSequence,
    lost_ack_emitted: lostAckEmitted,
    operations: operationsToPersist,
    answers: [...answeredInteractions.values()]
  }, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_IDEMPOTENCY_STATE_BYTES) {
    throw new Error("Fake control-plane idempotency sidecar exceeded its bounded size.");
  }
  mkdirSync(dirname(idempotencyStatePath), { recursive: true });
  const temporaryPath = join(
    dirname(idempotencyStatePath),
    `.${basename(idempotencyStatePath)}.${process.pid}.tmp`
  );
  writeFileSync(temporaryPath, serialized, "utf8");
  renameSync(temporaryPath, idempotencyStatePath);
}

function lostAckScenario(value) {
  return value === "submit-lost-ack"
    || value === "submit-db-unlocked-lost-ack"
    || value === "submit-lost-ack-after-upstream"
    || value === "lost-submit-ack"
    || value === "submit-lost-ack-project-mismatch";
}

function operationFromCallLog(operationId) {
  let clientRequestId = "gpt-repo:unknown:unknown";
  if (callLogPath) {
    try {
      const lines = readFileSync(callLogPath, "utf8").split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        const entry = JSON.parse(line);
        if (entry.name === "codex_submit_task" && typeof entry.args?.client_request_id === "string") {
          clientRequestId = entry.args.client_request_id;
        }
      }
    } catch {
      // The valid fallback remains intentionally bounded when no prior submit was logged.
    }
  }
  return validOperation(operationId, clientRequestId);
}

function countCalls(name) {
  if (!callLogPath) return 0;
  try {
    return readFileSync(callLogPath, "utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line))
      .filter((entry) => entry.name === name)
      .length;
  } catch {
    return 0;
  }
}

function operationStatusForScenario(value) {
  if (value === "projection-approval") return "waiting_for_approval";
  if (value.startsWith("projection-")) return "waiting_for_user_input";
  if (value.startsWith("approval-")) return "waiting_for_approval";
  if (isAnswerScenario(value)) {
    if (value === "answer-unsupported" || value === "answer-approval") return "waiting_for_approval";
    if (answerCompletionScenario(value) && answeredInteractions.size > 0) return "completed";
    if (value === "answer-next" && answeredInteractions.size > 0) return "waiting_for_user_input";
    return answeredInteractions.size > 0 ? "running" : "waiting_for_user_input";
  }
  const prefix = "operation-status-";
  if (!value.startsWith(prefix)) return undefined;
  const status = value.slice(prefix.length);
  return OPERATION_STATUSES.has(status) ? status : undefined;
}

function answerPendingInteraction(args) {
  if (!isAnswerScenario(scenario)) {
    if (args.interaction_id === "interaction-approval"
      && JSON.stringify(args.decision_payload) !== JSON.stringify({
        acceptWithExecpolicyAmendment: { execpolicy_amendment: ["git status"] }
      })) {
      return toolError("INVALID_ARGUMENT", "Structured approval answer was not translated.");
    }
    const response = { decision: args.decision_payload ?? args.decision };
    const interaction = pendingInteraction(
      "interaction-approval",
      "item/commandExecution/requestApproval",
      "command_approval",
      { threadId: "thread-1", turnId: "turn-1", status: "answered", terminal: true }
    );
    interaction.response = response;
    interaction.responseRedacted = false;
    return toolSuccess({ ok: true, answered: true, interaction, response, responseRedacted: false });
  }

  const allowedKeys = new Set(["interaction_id", "answers"]);
  if (Object.keys(args).some((key) => !allowedKeys.has(key))) {
    return toolError("INVALID_ARGUMENT", "Answer contained unrestricted arguments.");
  }
  const interactionId = answerInteractionIdForScenario(scenario);
  if (args.interaction_id !== interactionId) {
    return toolError("INVALID_ARGUMENT", "Answer targeted a different interaction.");
  }
  if (!args.answers || typeof args.answers !== "object" || Array.isArray(args.answers)) {
    return toolError("INVALID_ARGUMENT", "User-input answers must be an object.");
  }
  if (answeredInteractions.has(interactionId)) {
    return toolError("PENDING_INTERACTION_UNAVAILABLE", "Pending interaction is no longer answerable.");
  }
  const expectedIds = answerQuestionsForScenario(scenario).map(({ id }) => id);
  const suppliedIds = Object.keys(args.answers).sort();
  if (JSON.stringify(suppliedIds) !== JSON.stringify([...expectedIds].sort())) {
    return toolError("INVALID_ARGUMENT", "Answers did not target the current upstream question ids.");
  }

  // The upstream answer API has no client request id or duplicate-delivery
  // key. An acknowledgement lost before the upstream side effect remains
  // intentionally unresolved, so the consumer must not retry it.
  if (uncertainAnswerScenario(scenario)) {
    process.exit(23);
  }
  if (scenario.startsWith("answer-worker-")) {
    return commandAck(scenario === "answer-worker-wrong-receipt"
      ? "codex_interrupt_turn" : "codex_answer_pending_interaction");
  }

  const response = {
    answers: Object.fromEntries(Object.entries(args.answers).map(([questionId, value]) => [
      questionId,
      { answers: Array.isArray(value) ? value.map(String) : [String(value)] }
    ]))
  };
  const appliedResponse = scenario === "answer-direct-mismatch" || scenario === "answer-lost-ack-conflict"
    ? { answers: { "upstream-q-1": { answers: ["no"] } } }
    : response;
  const record = {
    interactionId,
    operationId: String(args.operation_id || "operation-1"),
    response: appliedResponse
  };
  answeredInteractions.set(interactionId, record);
  writeDurableIdempotencyState();

  if (lostAnswerAckScenario(scenario)) {
    process.exit(23);
  }

  return toolSuccess({
    ok: true,
    answered: true,
    interaction: answeredInteraction(interactionId, appliedResponse),
    response: appliedResponse,
    responseRedacted: false
  });
}

function answerWorkerStatus(args) {
  const commandType = "codex_answer_pending_interaction";
  const commandId = `cmd-${commandType}`;
  if (args.command_id !== commandId) return toolError("INVALID_ARGUMENT", "Wrong worker command.");
  const pending = scenario === "answer-worker-pending";
  const response = { answers: { "upstream-q-1": { answers: [scenario === "answer-worker-conflict" ? "no" : "yes"] } } };
  const interaction = answeredInteraction("interaction-input", response);
  if (scenario === "answer-worker-foreign") interaction.operationId = "other-operation";
  if (scenario === "answer-worker-redacted") interaction.responseRedacted = true;
  if (["answer-worker-delivered", "answer-worker-truncated", "answer-worker-unknown-delivered"].includes(scenario)) {
    answeredInteractions.set(interaction.interactionId, { interactionId: interaction.interactionId, response });
    writeDurableIdempotencyState();
  }
  return toolSuccess({
    ok: true,
    commandId: scenario === "answer-worker-wrong-id" ? "cmd-other" : commandId,
    commandType: scenario === "answer-worker-wrong-type" ? "codex_interrupt_turn" : commandType,
    status: pending ? "running" : scenario === "answer-worker-failed" ? "failed"
      : scenario.startsWith("answer-worker-unknown") ? "unknown" : scenario === "answer-worker-timed_out" ? "timed_out" : "completed",
    recommendedPollAfterSeconds: 0,
    pollRecommended: pending,
    resultTruncated: scenario === "answer-worker-truncated",
    result: pending ? null : scenario === "answer-worker-truncated" ? { truncated: true }
      : { ok: true, answered: true, interaction, response, responseRedacted: false }
  });
}

function answeredInteraction(interactionId, response) {
  const operationId = [...operations.keys()][0] || "operation-1";
  const interaction = pendingInteraction(
    interactionId,
    "item/tool/requestUserInput",
    "user_input",
    {
      operationId,
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "Proceed?",
      availableDecisions: [],
      questions: answerQuestionsForScenario(scenario),
      status: "answered",
      terminal: true
    }
  );
  interaction.response = response;
  interaction.responseRedacted = scenario === "answer-lost-ack-redacted"
    || scenario === "answer-preanswered-redacted";
  return interaction;
}

function answerQuestionsForScenario(value) {
  if (value === "answer-multi") {
    return [
      { id: "upstream-q-1", question: "Proceed?", isSecret: false, options: ["yes", "no"] },
      { id: "upstream-q-2", question: "Which?", isSecret: false, options: ["left", "right"] }
    ];
  }
  return [{ id: "upstream-q-1", question: "Proceed?", isSecret: false, options: ["yes", "no"] }];
}

function answerCompletionScenario(value) {
  return value === "answer-completed"
    || value === "answer-lost-ack-after-upstream-completed";
}

function answerInteractionIdForScenario(value) {
  if (value === "answer-unsupported" || value === "answer-approval") return "interaction-approval";
  if (value === "answer-stale") return "interaction-stale";
  if (value === "answer-next" && answeredInteractions.has("interaction-input")) return "interaction-next";
  return "interaction-input";
}

function isAnswerScenario(value) {
  return value.startsWith("answer-") || value === "lost-answer-ack";
}

function lostAnswerAckScenario(value) {
  return value === "answer-lost-ack-after-upstream"
    || value === "answer-receipt-pending"
    || value === "answer-lost-ack"
    || value === "answer-lost-ack-conflict"
    || value === "answer-lost-ack-redacted"
    || value === "lost-answer-ack";
}

function uncertainAnswerScenario(value) {
  return value === "answer-uncertain"
    || value === "answer-lost-ack-before-upstream"
    || value === "answer-lost-ack-uncertain";
}

const OPERATION_STATUSES = new Set([
  "queued",
  "starting_app_server",
  "starting_thread",
  "starting_review",
  "starting_turn",
  "accepted",
  "started",
  "running",
  "first_message_received",
  "waiting_for_approval",
  "waiting_for_user_input",
  "completed",
  "failed",
  "aborted",
  "cancelled",
  "canceled",
  "interrupted",
  "orphaned",
  "timed_out", "unknown_after_app_server_exit"
]);

const STATUS_RESPONSE_VARIANTS = new Set([
  "valid",
  "client_request_mismatch",
  "missing_operation_id"
]);

const configuredStatusSequence = parseStatusSequence(process.env.FAKE_CONTROL_PLANE_STATUS_SEQUENCE);
const statusSequenceIndices = new Map();
const configuredStatusResponseSequence = parseStatusResponseSequence(process.env.FAKE_CONTROL_PLANE_STATUS_RESPONSE_SEQUENCE);
const statusResponseSequenceIndices = new Map();
const pollRecommendedOverride = parseBoolean(process.env.FAKE_CONTROL_PLANE_POLL_RECOMMENDED);
const recommendedPollAfterSecondsOverride = parseInteger(process.env.FAKE_CONTROL_PLANE_RECOMMENDED_POLL_AFTER_SECONDS);

function configuredOperationStatus(operationId) {
  if (configuredStatusSequence.length === 0) return undefined;
  const index = statusSequenceIndices.get(operationId) || 0;
  statusSequenceIndices.set(operationId, index + 1);
  return configuredStatusSequence[Math.min(index, configuredStatusSequence.length - 1)];
}

function configuredOperationResponseVariant(operationId) {
  if (configuredStatusResponseSequence.length === 0) return undefined;
  const index = statusResponseSequenceIndices.get(operationId) || 0;
  statusResponseSequenceIndices.set(operationId, index + 1);
  return configuredStatusResponseSequence[Math.min(index, configuredStatusResponseSequence.length - 1)];
}

function operationWithStatus(operation, status, nextRecommendedAction) {
  const waiting = status === "waiting_for_user_input" || status === "waiting_for_approval";
  return {
    ...operation,
    threadId: waiting ? operation.threadId || "thread-1" : operation.threadId,
    turnId: operation.runner === "pi_rpc" ? `pi:${operation.operationId}`
      : waiting ? operation.turnId || "turn-1" : operation.turnId,
    status,
    phase: status,
    ...(["completed", "failed", "aborted", "cancelled", "canceled", "interrupted", "timed_out"].includes(status) ? { reconciliationState: { trustedTerminal: true } } : {}),
    nextRecommendedAction: nextRecommendedAction ?? (status === "completed" ? "none" : "observe_operation"),
    recommendedPollAfterSeconds: recommendedPollAfterSecondsOverride ?? operation.recommendedPollAfterSeconds,
    pollRecommended: pollRecommendedOverride ?? status !== "completed"
  };
}

function parseStatusSequence(value) {
  if (!value) return [];
  const sequence = value.split(",").map((status) => status.trim()).filter(Boolean);
  return sequence.every((status) => OPERATION_STATUSES.has(status)) ? sequence : [];
}

function parseStatusResponseSequence(value) {
  if (!value) return [];
  const sequence = value.split(",").map((variant) => variant.trim()).filter(Boolean);
  return sequence.every((variant) => STATUS_RESPONSE_VARIANTS.has(variant)) ? sequence : [];
}

function parseBoolean(value) {
  if (value === "true") return true;
  if (value === "false") return false;
  return undefined;
}

function parseInteger(value) {
  if (!value || !/^[0-9]+$/.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) && parsed <= 86_400 ? parsed : undefined;
}

function pendingInteractions(args) {
  const operation = operations.get(args.operation_id) || operationFromCallLog(args.operation_id);
  const operationId = scenario === "pending-stale-operation" ? "operation-stale" : args.operation_id;
  const threadId = scenario === "pending-stale-thread" ? "thread-stale" : operation.threadId || "thread-1";
  const turnId = scenario === "pending-stale-turn" ? "turn-stale" : operation.turnId || "turn-1";
  const interactions = [
    pendingInteraction("interaction-approval", "item/commandExecution/requestApproval", "command_approval", {
      threadId: "thread-1",
      turnId: "turn-1"
    }),
    pendingInteraction("interaction-input", "item/tool/requestUserInput", "user_input", {
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "Choose an option.",
      availableDecisions: [],
      questions: [{ id: "q-1", question: "Proceed?", isSecret: false, options: ["yes", "no"] }]
    })
  ];
  if (scenario === "projection-with-permission") {
    interactions[0] = pendingInteraction("interaction-permission", "item/permissions/requestApproval", "permissions", {
      threadId, turnId
    });
  }
  if (scenario === "projection-two-interactions") {
    interactions.splice(0, interactions.length,
      pendingInteraction("interaction-b", "item/tool/requestUserInput", "user_input", {
        threadId: "thread-1",
        turnId: "turn-1",
        prompt: "Second interaction.",
        availableDecisions: [],
        questions: [{ id: "upstream-b", question: "Second?", isSecret: false, options: ["b"] }]
      }),
      pendingInteraction("interaction-a", "item/tool/requestUserInput", "user_input", {
        threadId: "thread-1",
        turnId: "turn-1",
        prompt: "First interaction.",
        availableDecisions: [],
        questions: [{ id: "upstream-a", question: "First?", isSecret: false, options: ["a"] }]
      })
    );
  }
  if (scenario === "projection-different-interaction") {
    interactions.splice(0, interactions.length,
      pendingInteraction("interaction-c", "item/tool/requestUserInput", "user_input", {
        threadId: "thread-1",
        turnId: "turn-1",
        prompt: "Changed interaction.",
        availableDecisions: [],
        questions: [{ id: "upstream-c", question: "Changed?", isSecret: false, options: ["c"] }]
      })
    );
  }
  if (scenario === "projection-pending-empty") {
    interactions.splice(0, interactions.length);
  }
  if (scenario === "projection-multi-question") {
    interactions[1].questions = [
      { id: "upstream-1", question: "One?", isSecret: false, options: ["yes", "no"] },
      { id: "upstream-2", question: "Two?", isSecret: false, options: ["left", "right"] },
      { id: "upstream-3", question: "Three?", isSecret: false, options: ["a", "b", "c"] }
    ];
  }
  if (scenario === "projection-secret") {
    interactions[1].questions = [{ id: "secret", question: "Secret?", isSecret: true, options: [] }];
  }
  if (scenario === "projection-too-many-questions") {
    interactions[1].questions = [1, 2, 3, 4].map((index) => ({
      id: `upstream-${index}`,
      question: `Question ${index}?`,
      isSecret: false,
      options: []
    }));
  }
  if (scenario === "projection-too-many-options") {
    interactions[1].questions = [{
      id: "upstream-options",
      question: "Pick one.",
      isSecret: false,
      options: ["1", "2", "3", "4", "5", "6", "7", "8", "9"]
    }];
  }
  if (scenario === "projection-long-question") {
    interactions[1].questions = [{
      id: "upstream-long",
      question: "x".repeat(2_001),
      isSecret: false,
      options: []
    }];
  }
  if (scenario === "projection-missing-id") {
    interactions[1].questions = [{ id: null, question: "Missing id?", isSecret: false, options: [] }];
  }
  if (scenario === "projection-approval") {
    interactions.splice(0, interactions.length,
      pendingInteraction("interaction-approval", "item/commandExecution/requestApproval", "command_approval", {
        threadId: "thread-1",
        turnId: "turn-1"
      })
    );
  }
  if (scenario === "pending-unrelated") {
    interactions.push(pendingInteraction("interaction-foreign", "item/tool/requestUserInput", "user_input", {
      operationId: "operation-foreign",
      threadId: "foreign-thread",
      turnId: "foreign-turn"
    }));
  }
  if (scenario === "pending-ambiguous") {
    interactions.push(pendingInteraction("interaction-input", "item/tool/requestUserInput", "user_input", {
      threadId: "thread-1",
      turnId: "turn-1",
      prompt: "A conflicting duplicate.",
      availableDecisions: [],
      questions: [{ id: "q-1", question: "Different?", isSecret: false, options: ["yes", "no"] }]
    }));
  }
  if (scenario === "pending-malformed") {
    delete interactions[0].interactionId;
  }
  if (scenario === "pending-unsupported-type") {
    interactions[0].kind = "unsupported_interaction";
  }
  if (scenario === "pending-opaque-turn-mismatch") {
    interactions[0].turnId = "turn-opaque-stale";
    interactions[0].turn_id = "turn-opaque-stale";
  }
  if (scenario.startsWith("projection-resolved-")) {
    const resolvedStatus = scenario.slice("projection-resolved-".length);
    const allowedResolved = new Set(["auto_declined", "expired", "failed", "orphaned_after_app_server_exit"]);
    if (allowedResolved.has(resolvedStatus) && args.status === resolvedStatus) {
      interactions.splice(0, interactions.length,
        pendingInteraction("interaction-input", "item/tool/requestUserInput", "user_input", {
          threadId: "thread-1",
          turnId: "turn-1",
          prompt: "Choose an option.",
          availableDecisions: [],
          questions: [{ id: "q-1", question: "Proceed?", isSecret: false, options: ["yes", "no"] }],
          status: resolvedStatus,
          terminal: true
        })
      );
    } else {
      interactions.splice(0, interactions.length);
    }
  }
  if (isAnswerScenario(scenario)) {
    if (scenario === "answer-unsupported" || scenario === "answer-approval") {
      interactions.splice(0, interactions.length,
        pendingInteraction("interaction-approval", "item/commandExecution/requestApproval", "command_approval", {
          threadId: "thread-1",
          turnId: "turn-1"
        })
      );
    } else {
      interactions.splice(0, interactions.length,
        pendingInteraction(answerInteractionIdForScenario(scenario), "item/tool/requestUserInput", "user_input", {
          threadId: "thread-1",
          turnId: "turn-1",
          prompt: "Proceed?",
          availableDecisions: [],
          questions: answerQuestionsForScenario(scenario)
        })
      );
    }

    const externalAnswered = scenario === "answer-preanswered-conflict"
      ? {
          interactionId: "interaction-input",
          response: { answers: { "upstream-q-1": { answers: ["no"] } } }
        }
      : scenario === "answer-preanswered-redacted" || scenario === "answer-preanswered-exact-next"
        ? {
            interactionId: "interaction-input",
            response: { answers: { "upstream-q-1": { answers: ["yes"] } } }
          }
        : undefined;
    const answered = externalAnswered ?? answeredInteractions.get(answerInteractionIdForScenario(scenario));
    if (answered && scenario === "answer-receipt-pending") {
      if (args.status === null) Object.assign(interactions[0], { status: "receipt_pending", terminal: false });
      else interactions.length = 0;
    } else if (args.status === "answered") {
      interactions.splice(0, interactions.length, ...(answered
        ? [answeredInteraction(answered.interactionId, answered.response)]
        : []));
    } else if (answered) {
      if (scenario === "answer-next" || scenario === "answer-preanswered-exact-next") {
        interactions.splice(0, interactions.length,
          pendingInteraction("interaction-next", "item/tool/requestUserInput", "user_input", {
            threadId: "thread-1",
            turnId: "turn-1",
            prompt: "Continue?",
            availableDecisions: [],
            questions: [{ id: "upstream-q-2", question: "Continue?", isSecret: false, options: ["yes", "no"] }]
          })
        );
      } else if (answerCompletionScenario(scenario)) {
        interactions.splice(0, interactions.length);
      } else {
        interactions.splice(0, interactions.length);
      }
    }
    if (scenario === "answer-duplicate" && !answered && args.status !== "answered") {
      interactions.push(pendingInteraction("interaction-input", "item/tool/requestUserInput", "user_input", {
        threadId: "thread-1",
        turnId: "turn-1",
        prompt: "Conflicting duplicate.",
        availableDecisions: [],
        questions: answerQuestionsForScenario(scenario)
      }));
    }
  }
  const response = {
    ok: true,
    operationId,
    workflowId: null,
    threadId,
    turnId,
    interactions,
    returned_count: interactions.length,
    returnedCount: interactions.length
  };
  return response;
}

function pendingInteraction(interactionId, method, kind, overrides = {}) {
  const status = overrides.status ?? "pending";
  return {
    interaction_id: interactionId,
    interactionId,
    ...(overrides.operationId === undefined ? {} : { operationId: overrides.operationId }),
    method,
    kind,
    thread_id: overrides.threadId ?? "thread-1",
    threadId: overrides.threadId ?? "thread-1",
    turn_id: overrides.turnId ?? "turn-1",
    turnId: overrides.turnId ?? "turn-1",
    status,
    terminal: overrides.terminal ?? status !== "pending",
    ...(scenario.startsWith("answer-worker-")
      ? { promptSummary: { chars: 8, sha256: scenario === "answer-worker-bad-summary" ? "invalid" : "7d2a89fa56032bf2", truncated: false } }
      : { prompt: overrides.prompt ?? "Approve the command?" }),
    availableDecisions: overrides.availableDecisions ?? [
      { acceptWithExecpolicyAmendment: { execpolicy_amendment: [] } },
      "decline"
    ],
    questions: overrides.questions ?? [],
    additiveInteractionField: true
  };
}

function validOperation(operationId, clientRequestId) {
  const pendingBound = scenario.startsWith("pending-")
    || scenario.startsWith("projection-")
    || scenario.startsWith("approval-")
    || isAnswerScenario(scenario)
    || scenario === "operation-status-waiting_for_user_input";
  return {
    ok: true,
    operationId,
    clientRequestId,
    operationType: "start_chat",
    status: "queued",
    phase: "queued",
    projectId: "canonical-project",
    chatId: null,
    threadId: pendingBound ? "thread-1" : null,
    turnId: pendingBound ? "turn-1" : null,
    workflowId: null,
    queueState: {
      queueStatus: "queued",
      queuedReason: "waiting_for_worker",
      workerId: null,
      additiveQueueField: true
    },
    nextRecommendedAction: "wait_for_worker_slot",
    recommendedPollAfterSeconds: 2,
    pollRecommended: true,
    additiveOperationField: true
  };
}

function toolSuccess(payload) {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}

function commandAck(name, status = "queued") {
  return toolSuccess({
    ok: true,
    commandId: `cmd-${name}`,
    commandType: name,
    status,
    executionMode,
    nextRecommendedAction: "poll_worker_command",
    recommendedPollAfterSeconds: 2,
    pollRecommended: true
  });
}

const INTERRUPT_MODES = new Set(["ok", "unsupported", "timeout", "no-ack"]);
const INTERRUPT_ACK_STATUSES = new Set(["queued", "completed", "failed"]);

/**
 * Bounded interrupt behavior: `ok` acknowledges as before, `unsupported` and
 * `timeout` return upstream error envelopes, and `no-ack` throws so the call
 * never produces a result at all.
 */
function interruptTurn(name) {
  const mode = INTERRUPT_MODES.has(interruptMode) ? interruptMode : "ok";
  if (mode === "no-ack") {
    throw new Error("Fake interrupt transport produced no acknowledgement.");
  }
  if (mode === "unsupported") {
    return toolError("INVALID_ARGUMENT", "Codex interrupt is unsupported for this operation.");
  }
  if (mode === "timeout") {
    return toolError("CODEX_TIMEOUT", "Interrupt acknowledgement timed out.", true);
  }
  const onceStatus = INTERRUPT_ACK_STATUSES.has(interruptAckStatusOnce) ? interruptAckStatusOnce : undefined;
  const everyStatus = INTERRUPT_ACK_STATUSES.has(interruptAckStatus) ? interruptAckStatus : undefined;
  // The current call is already in the log, so a first call is exactly one.
  const status = countCalls("codex_interrupt_turn") === 1 ? onceStatus ?? everyStatus : everyStatus;
  return commandAck(name, status || "queued");
}

function toolError(code, message, retryable = false, details) {
  const payload = { ok: false, error: { code, message, retryable, details } };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(payload) }],
    structuredContent: payload
  };
}
