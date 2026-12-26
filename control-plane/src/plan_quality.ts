import { json_loads_dict } from "./common.js";
import { normalize_prompt, prompt_hash } from "./prompt_dedup.js";

export const PROPOSED_PLAN_RE = /<proposed_plan>\s*(.*?)\s*<\/proposed_plan>/is;
const BLOCKER_MARKERS = [
  "createprocessasuserw failed", "не могу", "не удалось", "нужен доступ", "без доступа",
  "нет доступа", "не буду реконструировать", "cannot access", "can't access",
  "permission denied", "access is denied", "blocked",
];
const QUESTION_MARKERS = ["нужно уточнить", "уточните", "пришлите", "which option", "please provide"];

type PlanQuality = "unknown" | "valid_plan" | "blocker" | "question" | "partial" | "needs_review";

export function extract_proposed_plan(text?: string | null): string | null {
  const match = text?.match(PROPOSED_PLAN_RE);
  return match ? match[1].trim() || text!.trim() : null;
}

export function classify_plan_text(text?: string | null): PlanQuality {
  const raw = text?.trim();
  if (!raw) return "unknown";
  const lowered = raw.toLowerCase();
  if (extract_proposed_plan(raw)) return "valid_plan";
  if (BLOCKER_MARKERS.some(marker => lowered.includes(marker))) return "blocker";
  if (raw.includes("?") && QUESTION_MARKERS.some(marker => lowered.includes(marker))) return "question";
  return Array.from(raw).length < 300 ? "partial" : "needs_review";
}

export function classify_plan_artifact(text?: string | null, payload_json?: string | null): PlanQuality {
  const quality = classify_plan_text(text);
  if (payload_json == null || (quality !== "partial" && quality !== "needs_review")) return quality;
  // Persisted plan records predate structured method metadata. Only synthetic
  // assistant-message and transcript fallbacks require an explicit plan tag.
  const { source } = json_loads_dict(payload_json);
  return source === "assistant_final_message_fallback" || source === "transcript_import" ? quality : "valid_plan";
}

export function plan_quality_payload(text?: string | null, payload_json?: string | null) {
  const quality = classify_plan_artifact(text, payload_json);
  return {
    quality, valid: quality === "valid_plan",
    requiresReview: ["needs_review", "partial", "unknown"].includes(quality),
    isBlocker: quality === "blocker",
  };
}

export function plan_hash_for_text(text?: string | null): string | null {
  return text?.trim() ? prompt_hash(normalize_prompt(text.trim())) : null;
}

export function plan_candidate_payload({
  turn_id, thread_id, text, source, item_id = null, created_at = null, updated_at = null,
  completed_at = null, max_chars = 8000,
}: {
  turn_id: string; thread_id: string; text: string; source: string; item_id?: string | null;
  created_at?: string | null; updated_at?: string | null; completed_at?: string | null; max_chars?: number;
}) {
  const quality = plan_quality_payload(text);
  const chars = Array.from(text);
  const truncated = chars.length > max_chars;
  const markdown = truncated ? chars.slice(0, max_chars).join("") + "\n[truncated]" : text;
  return {
    turnId: turn_id, threadId: thread_id, itemId: item_id, planHash: plan_hash_for_text(text), source,
    createdAt: created_at, updatedAt: updated_at, completedAt: completed_at,
    markdown, text: markdown, truncated, originalChars: truncated ? chars.length : null,
    planQuality: quality.quality, ...quality,
  };
}
