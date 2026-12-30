import { appendFileSync, mkdirSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, parse } from "node:path";
import { format } from "node:util";
import { redact_text } from "./diagnostics.js";

const BACKUPS = 5;

export function diagnostic_log_path(): string {
  return process.env.CODEX_CONTROL_PLANE_MCP_LOG || join(import.meta.dirname, "..", "logs", "server.log");
}

export function rotated_log_paths(path: string): string[] {
  return [path, ...Array.from({ length: BACKUPS }, (_, index) => path + "." + (index + 1))];
}

// Opening only during append avoids retaining file handles over another
// process's rollover. The PID fallback also handles Windows sharing violations.
export class SafeRotatingFileHandler {
  constructor(private path: string, private readonly maxBytes = 5_000_000) {}

  private rotate(): void {
    const paths = rotated_log_paths(this.path);
    try {
      rmSync(paths.at(-1)!, { force: true });
      for (let index = BACKUPS; index > 0; index--) {
        const source = paths[index - 1];
        if (statSync(source, { throwIfNoEntry: false })) renameSync(source, paths[index]);
      }
    } catch {
      const { dir, name, ext } = parse(this.path);
      this.path = join(dir, name + "-" + process.pid + ext);
    }
  }

  write(line: string): void {
    try {
      const size = statSync(this.path, { throwIfNoEntry: false })?.size ?? 0;
      if (size && size + Buffer.byteLength(line) >= this.maxBytes) this.rotate();
      appendFileSync(this.path, line, { mode: 0o600 });
    } catch {
      // Logging must never break a turn or write diagnostics on MCP stdio.
    }
  }
}

let handler: SafeRotatingFileHandler | undefined;
let workerJournal = false;

export function get_logger(name: string) {
  const logger = name ? "codex_control_plane_mcp." + name : "codex_control_plane_mcp";
  const output = (level: string) => (message: string, ...args: unknown[]) => {
    if (!handler) return;
    const timestamp = new Date().toISOString().replace("T", " ").replace(".", ",").slice(0, -1);
    const text = redact_text(format(message, ...args));
    handler.write(`${timestamp} ${level} pid=${process.pid} ${logger}: ${text}\n`);
  };
  return {
    info: output("INFO"), warning: output("WARNING"), error: output("ERROR"),
  };
}

// Only the standalone worker opts in to journald. Never tee general server
// logs, argv, request frames, prompts, or child streams into the journal.
export function worker_event(event: string, fields: Record<string, string | number | null | undefined> = {}, error?: unknown): void {
  try {
    const errorCode = error instanceof Error && "code" in error ? String(error.code) : undefined;
    const code = errorCode && /^[A-Za-z_0-9-]{1,64}$/.test(errorCode) ? errorCode : undefined;
    const detail = error instanceof Error && !code?.startsWith("ERR_PARSE_ARGS")
      ? error.message.split(/[\r\n]/, 1)[0]
        .replace(/(?:cookie|authorization|secret|token|password|api[_-]?key|prompt|arguments|private[_-]?key)(?:\\?["'])?\s*[:=].*/i, "[redacted]")
        .replace(/\b(?:Basic|Bearer)\s+\S+|\b\w+:\/\/\S+|(?<!\w)(?:[A-Za-z]:[\\/]|\\\\|\/).*/gi, "[redacted]")
      : undefined;
    const line = JSON.stringify({
      event: "worker_" + event, ...fields,
      exception: error instanceof Error ? error.name : undefined,
      code, detail: detail && redact_text(detail, { embedded_keys: true, max_chars: 512 }),
    });
    const logger = get_logger("worker");
    if (error !== undefined) logger.error("%s", line);
    else logger.info("%s", line);
    if (workerJournal || event === "startup_failed" || event === "failed") console.error(line);
  } catch {
    // A diagnostic failure cannot change the RPC result.
  }
}

export function configure_logging(base_dir = process.cwd(), { worker = false } = {}): string {
  workerJournal = worker && process.platform === "linux" && !!process.env.JOURNAL_STREAM;
  const path = process.env.CODEX_CONTROL_PLANE_MCP_LOG || join(base_dir, "logs", "server.log");
  try {
    mkdirSync(dirname(path), { recursive: true });
    handler = new SafeRotatingFileHandler(path);
    // CLI arguments can contain prompts. The executable version and cwd are
    // sufficient to correlate startup diagnostics without logging argv.
    get_logger("").info("logging configured path=%s node=%s cwd=%s", path, process.version, process.cwd());
  } catch {
    // A read-only installation may have nowhere to store diagnostic logs.
    handler = undefined;
  }
  return path;
}
