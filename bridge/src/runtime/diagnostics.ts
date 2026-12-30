import { stripVTControlCharacters } from "node:util";
import { redactSensitiveText } from "./result-envelope.js";

// Service diagnostics can contain URLs, host paths, headers and data that
// should never be forwarded, even if a service logged them by mistake.
export function redactDiagnostic(raw: string): string {
  const text = stripVTControlCharacters(raw).replace(/[\p{Cf}\p{Cs}]/gu, "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
  if (/PRIVATE KEY-----|^[A-Za-z0-9+/]{48,}={0,2}$/.test(text)) return "[REDACTED_SECRET]";
  // Cover quoted and JSON-escaped assignments as well as command-line flags.
  // Remove complete host paths before the general redactor splits on spaces.
  const safe = text
    .replace(/(?:authorization|cookie|password|passwd|pwd|secret|token|api[_-]?key|prompt|arguments|private[_-]?key)(?:\\?["'])?\s*[:=].*/i, "[REDACTED]")
    .replace(/--(?:[\w-]+-)?(?:authorization|cookie|password|passwd|pwd|secret|token|api[_-]?key|prompt|arguments|private[_-]?key)\s+.*/i, "[REDACTED]")
    .replace(/\beyJ[\w-]+\.[\w-]+\.[\w-]+/g, "[REDACTED_SECRET]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED_SECRET]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/\/t\/[^\s/"'?#]+/g, "/t/[REDACTED]")
    .replace(/(?<![\w.-])(?:[A-Za-z]:[\\/]|\\\\|\/)[^"']*/g, "[REDACTED_PATH]");
  return redactSensitiveText(safe);
}

export function exceptionSummary(error: unknown) {
  const code = error instanceof Error && "code" in error ? error.code : undefined;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : undefined;
  return {
    exception: error instanceof Error ? redactDiagnostic(error.name).slice(0, 64) : typeof error,
    code: typeof code === "string" || typeof code === "number" ? redactDiagnostic(String(code)).slice(0, 80) : undefined,
    // The first line carries the human-readable cause. Do not include a
    // subprocess's stdout/stderr, source excerpts, or follow-on stack frames.
    detail: redactDiagnostic(message?.split(/[\r\n]/, 1)[0] ?? "").slice(0, 512) || "No exception message"
  };
}
