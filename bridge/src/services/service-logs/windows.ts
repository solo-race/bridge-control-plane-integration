import { lstat, open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { RepoReaderError } from "../../runtime/errors.js";
import { isAbsoluteHostPath, isNotFoundError } from "../../runtime/fs-helpers.js";
import { sha256 } from "../../runtime/sha256.js";
import { invalidLogCursor, unavailableLogs, type LogLine, type LogQuery, type LogSource } from "./source.js";

const WINDOW_BYTES = 256 * 1024;
const MAX_MESSAGE_BYTES = 4096;
const ANCHOR_BYTES = 64;
const MarkSchema = z.tuple([z.int().nonnegative(), z.string().regex(/^[a-f0-9]{32}$/)]);
type Mark = z.infer<typeof MarkSchema>;

function parsePosition(position: string | undefined, count: number): (Mark | null)[] {
  if (position === undefined) return [];
  try {
    const marks = z.array(MarkSchema.nullable()).length(count).parse(JSON.parse(position));
    if (marks.some(Boolean)) return marks;
  } catch { /* Never surface cursor contents. */ }
  throw invalidLogCursor();
}

function timestamp(message: string): string | null {
  // Worker timestamps are UTC even though logging_utils.ts omits the zone.
  const worker = /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d,\d{3})\s/.exec(message);
  let value: unknown = worker ? worker[1].replace(" ", "T").replace(",", ".") + "Z" : message.split(" ", 1)[0];
  if (message.startsWith("{")) {
    try { value = JSON.parse(message).timestamp; } catch { return null; }
  }
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value)) {
    return null;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

async function readStream(path: string, mark: Mark | null | undefined, query: LogQuery, warnings: Set<string>) {
  if (!isAbsoluteHostPath(path)) throw unavailableLogs();
  const info = await lstat(path, { bigint: true }).catch(error => {
    if (!isNotFoundError(error)) throw error;
    return null;
  });
  if (!info) {
    if (mark) throw invalidLogCursor();
    return null;
  }
  if (!info.isFile()) throw unavailableLogs();

  const file = await open(path, "r");
  try {
    const stat = await file.stat({ bigint: true });
    const size = Number(stat.size);
    if (!stat.isFile() || stat.dev !== info.dev || stat.ino !== info.ino || !Number.isSafeInteger(size)) {
      throw unavailableLogs();
    }
    // Native redirection is UTF-8; Windows PowerShell can write UTF-16LE with a BOM.
    const header = Buffer.alloc(2);
    await file.read(header, 0, 2, 0);
    const width = header.readUInt16LE() === 0xfeff ? 2 : 1;
    const encoding = width === 2 ? "utf16le" : "utf8";
    const tail = !query.position && !query.since;
    // Explicit ranges scan the active file forwards, even if the requested
    // interval is older than the window used for a default tail.
    const start = mark?.[0] ?? (tail ? Math.max(0, size - size % width - WINDOW_BYTES) : 0);
    if (start > size || start % width) throw invalidLogCursor();
    if (!mark && start) warnings.add("SERVICE_LOG_HISTORY_LIMIT");

    const base = Math.max(0, start - ANCHOR_BYTES);
    const end = Math.min(size, start + WINDOW_BYTES);
    const bytes = Buffer.alloc(end - base);
    for (let offset = 0; offset < bytes.length;) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, base + offset);
      if (!bytesRead) throw unavailableLogs();
      offset += bytesRead;
    }

    // Bind the byte offset to both file identity and the preceding bytes, so
    // rename/replace and copy-truncate cannot silently skip new records.
    const stamp = (offset: number) => {
      const anchor = bytes.toString("base64", Math.max(0, offset - ANCHOR_BYTES), offset);
      return sha256(`${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${base + offset}:${anchor}`).slice(0, 32);
    };
    let offset = start - base;
    if (mark && mark[1] !== stamp(offset)) throw invalidLogCursor();
    const more = end < size;
    const rows: { line: LogLine; start: number }[] = [];
    let skipFragment = offset > 0 && bytes.toString(encoding, offset - width, offset) !== "\n";
    while (offset < bytes.length) {
      const newline = bytes.indexOf("\n", offset, encoding);
      if (newline < 0) {
        // Leave an incomplete final write for the next poll. An oversized
        // record spanning an entire window must still allow forward progress.
        if (more && offset === start - base) {
          warnings.add("SERVICE_LOG_MESSAGE_OMITTED");
          offset = bytes.length;
        }
        break;
      }
      const lineStart = offset;
      offset = newline + width;
      if (skipFragment) {
        skipFragment = false;
        continue;
      }
      const message = bytes.toString(encoding, lineStart, newline).replace(/^\uFEFF|\r$/g, "");
      if (!message) continue;
      if (message.includes("\0") || Buffer.byteLength(message) > MAX_MESSAGE_BYTES) {
        warnings.add("SERVICE_LOG_MESSAGE_OMITTED");
        continue;
      }
      const line = { timestamp: timestamp(message), message };
      if (!query.matches(line)) continue;
      rows.push({ line, start: lineStart });
      if (rows.length > query.limit) {
        if (!tail) break;
        warnings.add("SERVICE_LOG_HISTORY_LIMIT");
        rows.shift();
      }
    }
    return {
      rows, more,
      position(): Mark {
        const next = rows[0]?.start ?? offset;
        return [base + next, stamp(next)];
      }
    };
  } finally {
    await file.close();
  }
}

/** Source, bundled server and bundled CLI live at different depths inside Bridge. */
function installedRuntimeDirectory(): string {
  const root = import.meta.url.endsWith(".ts") ? "../../../" : import.meta.url.endsWith("/server.js") ? "../" : "../../";
  return fileURLToPath(new URL(root + ".runtime/", import.meta.url));
}

export function createWindowsSource(options: { runtimeDirectory?: string; workerLog?: string } = {}): LogSource {
  const runtime = options.runtimeDirectory ?? installedRuntimeDirectory();
  const paths = {
    bridge: [join(runtime, "mcp.stderr.log"), join(runtime, "mcp.stdout.log")],
    runner: [join(runtime, "runner.stderr.log")],
    worker: [options.workerLog ?? (process.env.CODEX_CONTROL_PLANE_MCP_LOG || join(homedir(), ".codex-control-plane", "worker.log"))]
  };
  return {
    backend: "windows",
    async read(query) {
      if (!Object.hasOwn(paths, query.service)) throw unavailableLogs();
      const files = paths[query.service];
      const marks = parsePosition(query.position, files.length);
      const warnings = new Set<string>();
      try {
        const streams = await Promise.all(files.map((path, index) => readStream(path, marks[index], query, warnings)));
        if (!streams.some(Boolean)) throw unavailableLogs();
        // Merge Bridge's two streams by timestamp without reordering either
        // file. Each cursor points to its own first unread matching record.
        const [first, second] = streams;
        const lines: LogLine[] = [];
        const tail = !query.position && !query.since;
        while (tail || lines.length < query.limit) {
          // A sparse stream may still have an earlier match beyond this
          // window. Resume its scan before advancing the other stream.
          if (!tail && streams.some(stream => stream?.more && !stream.rows.length)) break;
          const a = first?.rows[0];
          const b = second?.rows[0];
          if (!a && !b) break;
          const stream = b && (!a || (b.line.timestamp ?? "") < (a.line.timestamp ?? "")) ? second : first;
          lines.push(stream!.rows.shift()!.line);
        }
        if (lines.length > query.limit) warnings.add("SERVICE_LOG_HISTORY_LIMIT");
        return {
          lines: lines.slice(-query.limit),
          position: JSON.stringify(streams.map(stream => stream?.position() ?? null)),
          truncated: streams.some(stream => stream && (stream.more || stream.rows.length > 0)),
          warnings: [...warnings]
        };
      } catch (error) {
        if (error instanceof RepoReaderError) throw error;
        throw unavailableLogs();
      }
    }
  };
}
