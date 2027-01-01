import { isObject, parse_iso, sha256, type Payload } from "./common.js";

const REF_KEYS = ["operationId", "operation_id", "workflowId", "workflow_id", "threadId", "thread_id", "turnId", "turn_id"];
const PUBLIC_CONTEXT_KEYS = [...REF_KEYS, "actionId", "action_id"];
// Stored command results can include raw request objects or serialized requests
// under arbitrary nested keys (worker_service.ts: bounded_worker_command_result).
const REQUEST_KEYS = ["request", "requestPayload", "request_json", "requestJson"];
const TEXT_KEYS = ["instructions", "prompt", "message", "title"];

export function normalize_public_status_payload(payload: Payload, { surface }: { surface: string }): Payload {
  const result = normalize_object(payload);
  replace_raw_requests(result);
  compact_thread_titles(result);
  cap_historical_debt(result);
  dedup_message_blocks(result);
  specialize_workflow(result);
  if (!Object.hasOwn(result, "statusContract")) result.statusContract = { version: "status-v2", surface };
  return result;
}

function normalize_object(value: Payload): Payload {
  let corrected = false;
  const result = Object.fromEntries(Object.entries(value).map(([key, item]) => {
    const normalized = normalize_value(item);
    if (key.toLowerCase().endsWith("at")) {
      const ms = parse_iso(normalized);
      if (ms != null && ms < Date.UTC(2020, 0, 1)) {
        corrected = true;
        return [key, null];
      }
    }
    return [key, normalized];
  }));
  if (corrected) result.timestampCorrected = true;
  return result;
}

function normalize_value(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalize_value);
  return isObject(value) ? normalize_object(value) : value;
}

function pick(value: Payload, keys: string[]): Payload {
  return Object.fromEntries(keys.filter(k => value[k] != null).map(k => [k, value[k]]));
}

function cap_historical_debt(payload: Payload): void {
  for (const key of ["staleOperations", "prematureTerminalOperations", "staleWorkflowRefs", "staleTurnRefs"]) {
    const items = payload[key];
    if (Array.isArray(items) && items.length > 5) {
      payload[key + "Count"] ||= items.length;
      payload[key + "Refs"] = items.slice(0, 5).filter(isObject).map(item => pick(item, [...REF_KEYS, "status"]));
      payload[key] = [];
      payload.detailsTruncated = true;
    }
  }
  if (isObject(payload.historicalDebt)) cap_historical_debt(payload.historicalDebt);
}

function replace_raw_requests(payload: unknown): void {
  if (Array.isArray(payload)) return payload.forEach(replace_raw_requests);
  if (!isObject(payload)) return;
  const publicContext = PUBLIC_CONTEXT_KEYS.some(k => Object.hasOwn(payload, k));
  for (const [key, value] of Object.entries(payload)) {
    const request = REQUEST_KEYS.includes(key);
    if (request && isObject(value)) {
      payload[key + "Summary"] = request_summary(value);
      delete payload[key];
    } else if ((key === "reviewTarget" || key === "target") && isObject(value)) {
      payload[key] = target_summary(value);
    } else if (typeof value === "string" && (request || (publicContext && TEXT_KEYS.includes(key)))) {
      payload[key + "Summary"] = text_summary(value);
      delete payload[key];
    } else replace_raw_requests(value);
  }
}

function nonempty(value: unknown): boolean {
  if (Array.isArray(value)) return value.length > 0;
  if (isObject(value)) return Object.keys(value).length > 0;
  return value != null && value !== "";
}

function request_summary(request: Payload): Payload {
  const summary: Payload = {
    operationType: request.operation_type,
    targetType: request.target_type,
    threadMode: request.thread_mode,
    dedupPolicy: request.dedup_policy,
    allowHistoricalContinuation: Boolean(request.allow_historical_continuation),
    delivery: request.delivery,
    runtimePolicy: runtime_policy_summary(request),
  };
  for (const key of ["thread", "source_thread", "project", "workflow"]) {
    const name = key === "source_thread" ? "sourceThread" : key;
    const id = request[key + "_id"];
    if (id != null && id !== "") summary[name + "Ref"] = String(id);
  }
  for (const key of ["message", "instructions", "title", "commit_title", "goal"]) {
    const text = request[key];
    if (typeof text === "string" && text.trim()) summary[(key === "commit_title" ? "commitTitle" : key) + "Summary"] = text_summary(text);
  }
  const state = request._input_item_state;
  if (isObject(state)) summary.inputItemState = state;
  else if (Array.isArray(request.input_items)) summary.inputItemState = { count: request.input_items.length };
  const schema = request._output_schema_state;
  if (isObject(schema)) summary.outputSchemaHash = schema.schemaHash || schema.schema_hash;
  else if (request.output_schema_hash) summary.outputSchemaHash = request.output_schema_hash;
  const resources = request.resource_keys;
  if (Array.isArray(resources)) summary.resourceKeys = resources.slice(0, 20).map(item => Array.from(String(item)).slice(0, 120).join(""));
  return Object.fromEntries(Object.entries(summary).filter(([, value]) => nonempty(value)));
}

function target_summary(target: Payload): Payload {
  return Object.fromEntries(Object.entries(target).map(([key, value]) => {
    if (typeof value === "string" && (["instructions", "prompt", "message", "rawDiff", "diff", "patch"].includes(key) || Array.from(value).length > 240)) {
      return [key + "Summary", text_summary(value)];
    }
    return [key, value];
  }));
}

function runtime_policy_summary(request: Payload): Payload {
  const policy = request._runtime_policy;
  if (isObject(policy)) return pick(policy, [
    "requestedSandbox", "effectiveSandbox", "appliedSandbox", "requestedApprovalPolicy", "effectiveApprovalPolicy",
    "appliedApprovalPolicy", "appliedSource", "approvalPolicy", "runtimePolicyAdjusted", "source",
  ]);
  const fallback = { sandbox: request.sandbox, approvalPolicy: request.approval_policy, model: request.model };
  return Object.fromEntries(Object.entries(fallback).filter(([, value]) => value != null && value !== ""));
}

function text_summary(value: string): Payload {
  const text = value.trim();
  const chars = Array.from(text).length;
  return { chars, sha256: sha256(text).slice(0, 16), truncated: chars > 160 };
}

function compact_thread_titles(payload: unknown): void {
  if (Array.isArray(payload)) return payload.forEach(compact_thread_titles);
  if (!isObject(payload)) return;
  const state = payload.threadState;
  if (isObject(state) && typeof state.title === "string" && state.title) {
    state.titleSummary = text_summary(state.title);
    delete state.title;
  }
  if (typeof payload.title === "string" && payload.title && PUBLIC_CONTEXT_KEYS.some(k => Object.hasOwn(payload, k))) {
    payload.titleSummary = text_summary(payload.title);
    delete payload.title;
  }
  Object.values(payload).forEach(compact_thread_titles);
}

function dedup_message_blocks(payload: Payload): void {
  for (const key of ["latestMessages", "last_messages", "messages"]) {
    const messages = payload[key];
    if (!Array.isArray(messages)) continue;
    const seen = new Set<string>();
    payload[key] = messages.filter(item => {
      if (!isObject(item)) return true;
      const text = String(item.text || "").trim();
      const role = String(item.role || "");
      if (role === "assistant" && !text) return false;
      const created = String(item.createdAt || item.created_at || "").slice(0, 19);
      const id = JSON.stringify([String(item.turnId || item.turn_id || ""), role, text, created]);
      if (seen.has(id)) return false;
      seen.add(id);
      return true;
    });
  }
  for (const value of Object.values(payload)) {
    if (isObject(value)) dedup_message_blocks(value);
    else if (Array.isArray(value)) value.filter(isObject).forEach(dedup_message_blocks);
  }
}

function specialize_workflow(payload: Payload): void {
  for (const plan of [payload.planOperation, payload.planTurn]) {
    if (!isObject(plan)) continue;
    for (const value of [plan, plan.turnStatus]) {
      if (!isObject(value)) continue;
      delete value.finalReport;
      delete value.final_report;
      value.finalMessage = null;
      value.final_message = null;
    }
  }
  if (isObject(payload.planOperation) && payload.planOperation.nextRecommendedAction === "read_final_report") {
    payload.planOperation.nextRecommendedAction = "read_plan_artifact";
  }
  const plan = payload.latestPlan;
  if (isObject(plan) && !Object.hasOwn(payload, "planArtifactSummary")) {
    payload.planArtifactSummary = {
      available: true, status: plan.status ?? null, planQuality: plan.planQuality || plan.quality || null,
      planHash: plan.planHash || plan.hash || null,
    };
  }
}
