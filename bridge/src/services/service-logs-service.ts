import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { type ServiceLogsInput, type ServiceLogsResult } from "../contracts/service-logs.contract.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { sha256 } from "../runtime/sha256.js";
import { createJournaldSource } from "./service-logs/journald.js";
import { invalidLogCursor, unavailableLogs, type LogSource } from "./service-logs/source.js";
import { createWindowsSource } from "./service-logs/windows.js";

function platformSource(): LogSource | undefined {
  if (process.platform === "linux") return createJournaldSource();
  if (process.platform === "win32") return createWindowsSource();
}

const Cursor = z.object({
  v: z.literal(1),
  scope: z.string(),
  position: z.string().min(1).max(1024)
}).strict();

function parsePosition(token: string, scope: string): string {
  try {
    const bytes = Buffer.from(token, "base64url");
    const cursor = Cursor.parse(JSON.parse(bytes.toString("utf8")));
    if (bytes.toString("base64url") === token && cursor.scope === scope) return cursor.position;
  } catch { /* Do not echo untrusted cursor data. */ }
  throw invalidLogCursor();
}

// Service diagnostics can contain URLs, host paths, headers and data that
// should never be forwarded, even if a service logged them by mistake.
function publicMessage(raw: string): string {
  const text = stripVTControlCharacters(raw).replace(/\p{Cf}/gu, "").replace(/[\p{Cc}\u2028\u2029]+/gu, " ");
  if (/PRIVATE KEY-----|^[A-Za-z0-9+/]{48,}={0,2}$/.test(text)) return "[REDACTED_SECRET]";
  // Cover quoted and JSON-escaped assignments as well as command-line flags.
  // Remove complete host paths before the general redactor splits on spaces.
  const safe = text
    .replace(/(?:authorization|cookie|password|passwd|pwd|secret|token|api[_-]?key|prompt|arguments|private[_-]?key)(?:\\?["'])?\s*[:=].*/i, "[REDACTED]")
    .replace(/--(?:[\w-]+-)?(?:authorization|cookie|password|passwd|pwd|secret|token|api[_-]?key|prompt|arguments|private[_-]?key)\s+.*/i, "[REDACTED]")
    .replace(/\b(?:Bearer|Basic)\s+\S+/gi, "[REDACTED_SECRET]")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"']+/gi, "[REDACTED_URL]")
    .replace(/\/t\/[^\s/"'?#]+/g, "/t/[REDACTED]")
    .replace(/(?<![\w.-])(?:[A-Za-z]:[\\/]|\\\\|\/)[^"']*/g, "[REDACTED_PATH]");
  return redactSensitiveText(safe).slice(0, 4096);
}

export class ServiceLogsService {
  constructor(private readonly source: LogSource | undefined = platformSource()) {}

  async read(input: ServiceLogsInput): Promise<ServiceLogsResult> {
    if (!this.source) throw unavailableLogs();
    const { service, run_id, limit = 50 } = input;
    const since = input.since && new Date(input.since).toISOString();
    const until = input.until && new Date(input.until).toISOString();
    const backend = this.source.backend;
    const scope = sha256(JSON.stringify([backend, service, since, until, run_id]));
    const position = input.cursor ? parsePosition(input.cursor, scope) : undefined;
    // The contract restricts run IDs to letters, digits and hyphens. Match
    // whole IDs in JSON, key=value logs and Delegation artifact paths.
    const run = run_id && new RegExp("(?<![A-Za-z0-9_-])" + run_id + "(?![A-Za-z0-9_-])");
    const page = await this.source.read({
      service, since, until, run_id, limit, position,
      matches({ timestamp, message }) {
        if (since && (!timestamp || timestamp < since)) return false;
        if (until && (!timestamp || timestamp > until)) return false;
        return !run || run.test(message);
      }
    });
    const lines = page.lines.map(({ timestamp, message }) => ({ timestamp, message: publicMessage(message) }));
    const next = JSON.stringify({ v: 1, scope, position: page.position });
    return {
      ok: true, service, backend, lines, returned_count: lines.length,
      next_cursor: Buffer.from(next).toString("base64url"),
      truncated: page.truncated,
      warnings: page.warnings
    };
  }
}
