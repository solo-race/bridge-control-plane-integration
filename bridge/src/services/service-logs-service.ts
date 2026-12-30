import { z } from "zod";
import { type ServiceLogsInput, type ServiceLogsResult } from "../contracts/service-logs.contract.js";
import { redactDiagnostic } from "../runtime/diagnostics.js";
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

export class ServiceLogsService {
  constructor(private readonly source: LogSource | undefined = platformSource()) {}

  async read(input: ServiceLogsInput): Promise<ServiceLogsResult> {
    if (!this.source) throw unavailableLogs();
    const { service, run_id, operation_id, limit = 50 } = input;
    const since = input.since && new Date(input.since).toISOString();
    const until = input.until && new Date(input.until).toISOString();
    const backend = this.source.backend;
    const scope = sha256(JSON.stringify([backend, service, since, until, run_id, operation_id]));
    const position = input.cursor ? parsePosition(input.cursor, scope) : undefined;
    // The strict input schema allows only literal ID characters, never regex
    // syntax. Apply both filters locally; neither ID reaches journalctl.
    const ids = [run_id, operation_id].flatMap(id => id ? [new RegExp("(?<![A-Za-z0-9_-])" + id + "(?![A-Za-z0-9_-])")] : []);
    const page = await this.source.read({
      service, since, until, run_id, limit, position,
      matches({ timestamp, message }) {
        if (since && (!timestamp || timestamp < since)) return false;
        if (until && (!timestamp || timestamp > until)) return false;
        if (!ids.length) return true;
        const safe = redactDiagnostic(message);
        return ids.every(id => id.test(safe));
      }
    });
    // Keep an entire page under 128 KiB, including JSON escaping. Bound
    // individual messages, not the number consumed, so cursors never skip.
    const warnings = new Set(page.warnings);
    const budget = Math.floor(112 * 1024 / Math.max(page.lines.length, 1));
    const lines = page.lines.map(({ timestamp, message }) => {
      let safe = redactDiagnostic(message);
      if (safe.length > 4096 || Buffer.byteLength(JSON.stringify(safe)) > budget) {
        warnings.add("SERVICE_LOG_MESSAGE_TRUNCATED");
        // Three bytes per UTF-16 unit covers escaped quotes and backslashes
        // as well as ordinary Unicode (control characters were removed).
        safe = safe.slice(0, Math.min(4095, Math.floor((budget - 5) / 3))) + "…";
      }
      return { timestamp, message: safe };
    });
    const next = JSON.stringify({ v: 1, scope, position: page.position });
    return {
      ok: true, service, backend, lines, returned_count: lines.length,
      next_cursor: Buffer.from(next).toString("base64url"),
      truncated: page.truncated,
      warnings: [...warnings]
    };
  }
}
