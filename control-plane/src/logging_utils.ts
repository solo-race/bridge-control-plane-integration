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
    exception: output("ERROR"), critical: output("CRITICAL"),
  };
}

export function configure_logging(base_dir = process.cwd()): string {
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
