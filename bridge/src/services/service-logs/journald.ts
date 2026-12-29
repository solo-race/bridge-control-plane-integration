import { execFile } from "node:child_process";
import {
  invalidLogCursor,
  unavailableLogs,
  type LogLine,
  type LogPage,
  type LogQuery,
  type LogService,
  type LogSource
} from "./source.js";

const UNITS: Record<LogService, string> = {
  bridge: "gpt-repo-bridge.service",
  runner: "gpt-repo-plane-runner.service",
  worker: "gpt-repo-plane-worker.service"
};
const MAX_RECORDS = 1024;
const MAX_BYTES = 2 * 1024 * 1024;
const START = "start"; // Empty journal: next poll must scan forwards, not take another tail.
const CURSOR = /^s=[a-f0-9]{32};i=[a-f0-9]{1,16};b=[a-f0-9]{32};m=[a-f0-9]{1,16};t=[a-f0-9]{1,16};x=[a-f0-9]{1,16}$/;

export function createJournaldSource(): LogSource {
  return { backend: "journald", read };
}

async function read(query: LogQuery): Promise<LogPage> {
  if (!Object.hasOwn(UNITS, query.service)) throw unavailableLogs();
  const anchor = query.position === START ? undefined : query.position;
  if (anchor !== undefined && !CURSOR.test(anchor)) throw invalidLogCursor();
  const tail = query.position === undefined && !query.since;
  const args = ["--user", "-u", UNITS[query.service], "--no-pager", "--quiet", "--output=json", "--output-fields=MESSAGE"];
  // Older journalctl versions interpret --lines=+N as a tail, skipping unread history.
  if (tail) args.push("--reverse", `--lines=${MAX_RECORDS + 1}`);
  if (anchor) args.push(`--cursor=${anchor}`);
  else if (query.since) args.push(`--since=${journalTime(query.since)}`);
  if (query.until) args.push(`--until=${journalTime(query.until, true)}`);

  const { rows, overflow } = await runJournalctl(args);
  // A seek can land on a nearby entry after rotation. Check the inclusive
  // anchor before skipping it; --after-cursor alone could lose a new entry.
  if (anchor && (!rows.length || parseEntry(rows.shift()!).cursor !== anchor)) throw invalidLogCursor();
  const warnings = new Set<string>();
  const lines: LogLine[] = [];
  let position = query.position ?? START;
  let scanned = 0;
  while (scanned < rows.length && scanned < MAX_RECORDS) {
    const { cursor, line } = parseEntry(rows[scanned]);
    if (!line) warnings.add("SERVICE_LOG_MESSAGE_OMITTED");
    else if (query.matches(line)) {
      // Consume skipped entries, but never advance past the next page's first match.
      if (lines.length === query.limit) break;
      lines.push(line);
    }
    if (!tail || scanned === 0) position = cursor;
    scanned++;
  }
  if (overflow && !scanned) throw unavailableLogs();
  const more = scanned < rows.length || overflow;
  if (tail && more) warnings.add("SERVICE_LOG_HISTORY_LIMIT");
  return {
    lines: tail ? lines.reverse() : lines,
    position,
    truncated: !tail && more,
    warnings: [...warnings]
  };
}

function journalTime(value: string, until = false): string {
  // An inclusive upper bound includes the entire last millisecond.
  return new Date(value).toISOString().replace("T", " ").replace("Z", until ? "999 UTC" : " UTC");
}

async function runJournalctl(args: string[]): Promise<{ rows: string[]; overflow: boolean }> {
  const { stdout, overflow } = await new Promise<{ stdout: Buffer; overflow: boolean }>((resolve, reject) => {
    execFile("journalctl", args, {
      shell: false,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: MAX_BYTES,
      encoding: "buffer"
    }, (error, stdout) => {
      const overflow = error?.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" && stdout.length === MAX_BYTES;
      if (error && !overflow) reject(error);
      else resolve({ stdout, overflow });
    });
  }).catch(() => { throw unavailableLogs(); });
  // Only acknowledge complete JSON records. The partial one is fetched again on continuation.
  const data = overflow ? stdout.subarray(0, stdout.lastIndexOf(10) + 1) : stdout;
  const rows = data.toString("utf8").split("\n", MAX_RECORDS + 2).filter(Boolean);
  return { rows, overflow };
}

function parseEntry(row: string): { cursor: string; line?: LogLine } {
  let entry: Record<string, unknown>;
  try {
    entry = JSON.parse(row);
  } catch {
    throw unavailableLogs();
  }
  const cursor = entry?.__CURSOR;
  const micros = entry?.__REALTIME_TIMESTAMP;
  if (typeof cursor !== "string" || !CURSOR.test(cursor) || typeof micros !== "string" || !/^\d{1,18}$/.test(micros)) {
    throw unavailableLogs();
  }
  // journalctl outputs null for oversized fields and arrays for binary data.
  if (typeof entry.MESSAGE !== "string") return { cursor };
  const timestamp = new Date(Math.floor(Number(micros) / 1000)).toISOString();
  return { cursor, line: { timestamp, message: entry.MESSAGE } };
}
