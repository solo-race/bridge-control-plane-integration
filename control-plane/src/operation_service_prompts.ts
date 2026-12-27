import { isObject, new_id, now_iso, optional_string, type Payload } from "./common.js";
import { duplicate_prompt_active, invalid_argument } from "./errors.js";
import { DEFAULT_PROMPT_SIMILARITY_THRESHOLD, normalize_prompt, prompt_hash, prompt_similarity } from "./prompt_dedup.js";
import { tracked_result } from "./session_result.js";
import { OPERATION_ACTIVE_STATUSES, OPERATION_TERMINAL_STATUSES } from "./statuses.js";
import {
  image_input_detail, normalize_local_image_input, normalize_remote_image_input, redacted_preview, safe_digest,
} from "./tool_inputs.js";
import type { ToolService } from "./tools.js";

interface PromptSubmission {
  project_id: string | null;
  project_path_key: string;
  operation_type: string;
  message: string;
  dedup_basis: string;
  operation_id?: string | null;
  chat_id?: string | null;
  thread_id?: string | null;
  workflow_id?: string | null;
  ignore_submission_id?: string | null;
  ignore_operation_id?: string | null;
  strict_hash_only?: boolean;
  resource_keys?: string[];
  dedup_policy?: string;
  allow_historical_continuation?: boolean;
}

export function safe_json_list(value: unknown): unknown[] {
  try {
    const data: unknown = JSON.parse(String(value));
    if (Array.isArray(data)) return data;
  } catch { /* A missing optional scheduling entry has no resource keys. */ }
  return [];
}

function dedup_decision(current: string[], existing: unknown[]): Payload {
  const keys = (list: unknown[]) => new Set(list.filter(item => String(item).trim())
    .map(item => String(item).toUpperCase().toLowerCase()));
  const left = keys(current);
  const right = keys(existing);
  const overlap = [...left].filter(key => right.has(key)).sort();
  const compared = left.size > 0 && right.size > 0;
  return {
    reason: !compared ? "missing_resource_keys" : overlap.length ? "overlapping_resource_keys" : "disjoint_resource_keys",
    resourceKeysCompared: compared, resourceKeyOverlap: overlap,
  };
}

function similarity_score(match: Payload): number {
  return Number(Number(match.similarity || 0).toFixed(4));
}

export function dedup_metadata_for_result(dedup?: Payload | null): Payload {
  if (!dedup || dedup.action === "new") return {};
  return {
    deduplicated: true, dedupAction: "continued_existing_chat",
    duplicateOfSubmissionId: dedup.duplicateOfSubmissionId, similarity: similarity_score(dedup),
    originalOperationType: dedup.originalOperationType, existingOperationId: dedup.existingOperationId,
    existingChatId: dedup.existingChatId, existingThreadId: dedup.existingThreadId,
    existingTurnId: dedup.existingTurnId, existingStatus: dedup.existingStatus,
  };
}

/** Guard prompt identity independently of the caller's idempotency key. */
export class OperationPrompts {
  constructor(readonly ctx: ToolService) {}

  prompt_dedup_basis(operation_type: string, message: string, workflow?: Payload | null): string {
    if (operation_type !== "execute_plan" || !workflow) return message;
    this.ctx.workflows.require_binding(workflow);
    const plan = this.ctx.storage.get_latest_plan_for_turn(String(workflow.plan_turn_id || ""));
    const text = String(plan?.text || "").trim();
    return text ? message + "\n\n[latest completed plan]\n" + text : message;
  }

  normalize_turn_input_items(message: string, raw_items: unknown, cwd: string): [Payload[], Payload | null] {
    const { config } = this.ctx;
    const normalized: Payload[] = [{ type: "text", text: message }];
    if (raw_items == null || raw_items === "") return [normalized, null];
    if (!Array.isArray(raw_items)) throw invalid_argument("input_items must be an array of image input objects.");
    if (raw_items.length > config.max_image_input_items) throw invalid_argument("Too many image input items.", {
      maxItems: config.max_image_input_items, actualItems: raw_items.length,
    });
    const items: Payload[] = [], dedup: Payload[] = [];
    let imageUrlCount = 0;
    for (const [index, item] of raw_items.entries()) {
      if (!isObject(item)) throw invalid_argument("input_items entries must be objects.", { index });
      const type = String(item.type || "");
      const detail = image_input_detail(item.detail, { index });
      if (type !== "image" && type !== "localImage") throw invalid_argument("Unsupported input_items type.", { index, type });
      const [input, summary, descriptor] = type === "image"
        ? normalize_remote_image_input(item, { detail, index })
        : normalize_local_image_input(item, { detail, index, cwd,
          allowed_roots: config.allowed_roots, max_bytes: config.max_image_input_bytes });
      if (type === "image") imageUrlCount++;
      normalized.push(input);
      items.push(summary);
      dedup.push(descriptor);
    }
    return [normalized, {
      provided: true, count: items.length, imageUrlCount, localImageCount: items.length - imageUrlCount,
      types: [...new Set(items.map(item => String(item.type || "")))].sort(), items,
      dedupHash: safe_digest(dedup), maxItems: config.max_image_input_items, maxLocalImageBytes: config.max_image_input_bytes,
    }];
  }

  private effective_status(row: Payload): string {
    const { storage } = this.ctx;
    const turn_id = optional_string(row.turn_id);
    const turn = turn_id && storage.get_tracked_turn(turn_id);
    if (turn && turn_id) {
      // A completed notification can precede operation polling. A blank or
      // explicitly failed attempt is never eligible for historical reuse.
      if (turn.status === "completed") {
        if (row.status !== "completed" && OPERATION_TERMINAL_STATUSES.has(row.status)) return row.status;
        if (!turn.completed_at) return "running";
        if (!tracked_result(turn, storage.get_tracked_turn_plans(turn_id, turn.thread_id)).produced) return "failed";
      }
      return String(turn.status || row.status || "unknown");
    }
    const operation_id = optional_string(row.operation_id);
    return String((operation_id && storage.get_operation(operation_id)?.status) || row.status || "unknown");
  }

  private find_duplicate(options: PromptSubmission, normalized: string, hash: string): Payload | null {
    const { storage, catalog } = this.ctx;
    const { project_path_key } = options;
    const candidates = new Map<string, [Payload, number]>();
    for (const row of storage.find_prompt_submissions_by_hash(project_path_key, hash, { limit: 50 })) {
      if (row.prompt_submission_id) candidates.set(row.prompt_submission_id, [row, 1]);
    }
    if (!options.strict_hash_only) {
      for (const row of storage.list_prompt_submissions_for_project(project_path_key, { limit: 200 })) {
        if (!row.prompt_submission_id || candidates.has(row.prompt_submission_id)) continue;
        const similarity = prompt_similarity(normalized, String(row.prompt_normalized || ""));
        if (similarity >= DEFAULT_PROMPT_SIMILARITY_THRESHOLD) candidates.set(row.prompt_submission_id, [row, similarity]);
      }
    }
    const matches: Payload[] = [];
    for (const [row, similarity] of candidates.values()) {
      if ((options.ignore_submission_id && row.prompt_submission_id === options.ignore_submission_id)
          || (options.ignore_operation_id && row.operation_id === options.ignore_operation_id)) continue;
      const effective_status = this.effective_status(row);
      const active = OPERATION_ACTIVE_STATUSES.has(effective_status);
      const scheduling = row.operation_id ? storage.get_operation_scheduling(row.operation_id) : null;
      const dedupDecision = dedup_decision(options.resource_keys ?? [], safe_json_list(scheduling?.resource_keys_json));
      if (active && dedupDecision.reason === "disjoint_resource_keys") continue;
      matches.push({ ...row, similarity, effective_status, active, dedupDecision });
    }
    matches.sort((a, b) => b.similarity - a.similarity || String(b.updated_at).localeCompare(String(a.updated_at)));
    const active = matches.find(match => match.active);
    if (active || !options.allow_historical_continuation) return active ?? null;
    return matches.find(match => {
      if (match.effective_status !== "completed") return false;
      const thread = optional_string(match.thread_id) || optional_string(match.chat_id);
      return thread && !catalog.get_chat(thread, optional_string(match.project_id))?.archived;
    }) ?? null;
  }

  prepare_prompt_submission(options: PromptSubmission): Payload {
    const { storage, config, catalog } = this.ctx;
    const { project_id, project_path_key, operation_type, message, dedup_basis } = options;
    const normalized = normalize_prompt(dedup_basis);
    const hash = prompt_hash(normalized);
    const match = options.dedup_policy === "idempotency_only" ? null : this.find_duplicate(options, normalized, hash);
    if (match?.active) throw duplicate_prompt_active({
      existingOperationId: match.operation_id, existingChatId: match.chat_id || match.thread_id,
      existingThreadId: match.thread_id || match.chat_id, existingTurnId: match.turn_id,
      existingStatus: match.effective_status || match.status, duplicateOfSubmissionId: match.prompt_submission_id,
      similarity: similarity_score(match), dedupDecision: match.dedupDecision, nextRecommendedAction: "poll_existing_turn",
    });
    if (match && config.bound_projects !== null) {
      catalog.require_bound_thread(String(match.thread_id || match.chat_id || ""), project_id);
    }
    const duplicate = optional_string(match?.prompt_submission_id);
    const similarity = match ? Number(match.similarity || 0) : null;
    const promptSubmissionId = new_id("ps_");
    const now = now_iso();
    storage.create_prompt_submission({
      prompt_submission_id: promptSubmissionId, project_id, project_path_key, operation_type,
      prompt_hash: hash, prompt_normalized: normalized, prompt_preview: redacted_preview(message),
      operation_id: options.operation_id ?? null, chat_id: options.chat_id ?? null,
      thread_id: options.thread_id ?? null, turn_id: null, workflow_id: options.workflow_id ?? null,
      status: "queued", duplicate_of_submission_id: duplicate, similarity, created_at: now, updated_at: now,
    });
    return !match ? { action: "new", promptSubmissionId } : {
      action: "continue_existing_chat", promptSubmissionId, duplicateOfSubmissionId: duplicate, similarity,
      existingChatId: match.chat_id || match.thread_id, existingThreadId: match.thread_id || match.chat_id,
      existingTurnId: match.turn_id, existingOperationId: match.operation_id,
      existingStatus: match.effective_status || match.status, originalOperationType: operation_type,
    };
  }
}
