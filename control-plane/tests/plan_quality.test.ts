import { expect, it } from "vitest";
import { normalize_prompt, prompt_hash, prompt_similarity } from "../src/prompt_dedup.js";
import { classify_plan_artifact, classify_plan_text, extract_proposed_plan, plan_candidate_payload,
  plan_hash_for_text, plan_quality_payload } from "../src/plan_quality.js";

it("preserves casefolded Unicode and whitespace-insensitive prompt hashes", () => {
  const raw = "  Нужно\r\nпроверить   ПРОЕКТ и подготовить план внедрения идемпотентности. ";
  const normalized = "нужно проверить проект и подготовить план внедрения идемпотентности.";
  expect(normalize_prompt(raw)).toBe(normalized);
  expect(plan_hash_for_text(raw)).toBe(prompt_hash(normalized));
  expect(normalize_prompt("ẞß, СТРАССЕ Σςσ\nıᎠꭰ Ａ①")).toBe("ssss, страссе σσσ ıᎠᎠ a1");
  expect(plan_hash_for_text("  ")).toBeNull();
});

it("matches both character and token-sorted SequenceMatcher ratios, without autojunk", () => {
  const a = normalize_prompt("Проанализируй MCP сервер Codex и подготовь подробный план исправления таймаутов и дублей");
  expect(prompt_similarity(a, a.replace("mcp сервер", "mcp-сервер"))).toBe(1);
  expect(prompt_similarity(a, normalize_prompt("Составь короткую справку по настройке Telegram канала"))).toBeLessThan(0.9);
  expect(prompt_similarity("short prompt", "short promzz")).toBe(0);
  expect(prompt_similarity("short prompt", "short prompt")).toBe(1);
  expect(prompt_similarity("abca".repeat(18), "acba".repeat(18))).toBe(0.75);
  expect(prompt_similarity("word a:b? ".repeat(10), "word b d! ".repeat(8))).toBe(0.7375);
  expect(prompt_similarity("alpha beta gamma delta epsilon zeta eta theta", "zeta gamma alpha beta delta epsilon eta theta")).toBe(1);
});

it("distinguishes plan items, imported fallbacks, blockers, and questions", () => {
  const tagged = "<PROPOSED_PLAN>\n  hello\nworld\n</proposed_plan>";
  expect(extract_proposed_plan(tagged)).toBe("hello\nworld");
  expect(classify_plan_text(tagged)).toBe("valid_plan");
  expect(classify_plan_text("Which option?")).toBe("question");
  expect(classify_plan_text("x".repeat(300))).toBe("needs_review");
  expect(classify_plan_artifact("do it", '{"method":"turn/plan/updated"}')).toBe("valid_plan");
  expect(classify_plan_artifact("do it", '{"source":"assistant_final_message_fallback"}')).toBe("partial");
  expect(plan_quality_payload("Не удалось: Permission Denied", "{}")).toEqual({
    valid: false, requiresReview: false, isBlocker: true, quality: "blocker",
  });
  expect(plan_candidate_payload({ turn_id: "turn", thread_id: "thread", source: "assistant", text: "🌠abc", max_chars: 1 }))
    .toMatchObject({ originalChars: 4, text: "🌠\n[truncated]", truncated: true, planHash: plan_hash_for_text("🌠abc") });
});
