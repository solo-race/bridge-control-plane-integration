import { createHash } from "node:crypto";
import { closeSync, openSync, readdirSync, readSync, statSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { isObject, type Payload } from "./common.js";
import { clean_windows_path } from "./config.js";
import { TranscriptMessage, TranscriptSummary, TranscriptTurn } from "./models.js";
import { has_output, nonblank } from "./session_result.js";

const TRUNCATE_CHARS = 4000;
const TAIL_STATUS_BYTES = 512 * 1024;
const CALLS = new Set(["function_call", "custom_tool_call", "tool_search_call", "mcp_tool_call_end"]);
const OUTPUTS = new Set(["function_call_output", "custom_tool_call_output", "tool_search_output"]);
const OUTCOMES = new Map([["task_complete", "completed"], ["turn_aborted", "aborted"], ["error", "failed"]]);

function* files(directory: string, archived: boolean): Generator<[string, boolean]> {
  let entries;
  try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) yield* files(path, archived);
    else if (entry.name.endsWith(".jsonl") && (entry.isFile() ||
      (entry.isSymbolicLink() && statSync(path, { throwIfNoEntry: false })?.isFile()))) yield [path, archived];
  }
}

export function* iter_transcript_files(
  sessions_dir: string, archived_sessions_dir?: string | null, include_archived = true,
): Generator<[string, boolean]> {
  yield* files(sessions_dir, false);
  if (include_archived && archived_sessions_dir) yield* files(archived_sessions_dir, true);
}

// Read incrementally: metadata discovery must not load multi-MB rollouts, and
// a UTF-8 character can straddle the read boundary.
export function* file_lines(path: string): Generator<string> {
  const fd = openSync(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(65536);
    const decoder = new StringDecoder("utf8");
    let tail = "";
    for (;;) {
      const size = readSync(fd, buffer);
      if (!size) break;
      const lines = decoder.write(buffer.subarray(0, size)).split("\n");
      lines[0] = tail + lines[0];
      tail = lines.pop()!;
      yield* lines;
    }
    tail += decoder.end();
    if (tail) yield tail;
  } finally { closeSync(fd); }
}

function record(line: string): Payload | null {
  try {
    const row: unknown = JSON.parse(line);
    return isObject(row) ? row : null;
  } catch { return null; }
}

export function read_session_meta(path: string): Payload | null {
  try {
    for (const line of file_lines(path)) {
      if (!line.trim()) continue;
      const row = record(line);
      if (row?.type !== "session_meta" || !isObject(row.payload)) return null;
      const data = row.payload;
      return {
        thread_id: data.id ?? null,
        created_at: data.timestamp || row.timestamp || null,
        cwd: clean_windows_path(typeof data.cwd === "string" ? data.cwd : null),
        originator: data.originator ?? null,
        source: data.source ?? null,
        thread_source: data.thread_source ?? null,
        cli_version: data.cli_version ?? null,
        model_provider: data.model_provider ?? null,
      };
    }
  } catch { /* Missing/unreadable rollout. */ }
  return null;
}

export type StatusEvidence = [status: string, confidence: string, evidence: string[]];

export function infer_transcript_tail_status(
  path: string, { max_bytes = TAIL_STATUS_BYTES }: { max_bytes?: number } = {},
): StatusEvidence {
  let data: Buffer;
  try {
    const size = statSync(path).size;
    const start = Math.max(0, size - max_bytes);
    const fd = openSync(path, "r");
    try {
      const buffer = Buffer.allocUnsafe(size - start);
      data = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, start));
    } finally { closeSync(fd); }
    if (start > 0) data = data.subarray(data.indexOf(10) + 1);
  } catch { return ["unknown", "low", ["failed to read transcript tail"]]; }

  const turns = new Map<string, { status: string; last: string }>();
  let current = "";
  let errors = 0;
  for (const line of data.toString("utf8").split(/\r?\n/)) {
    if (!line.trim()) continue;
    const row = record(line);
    if (!row) { errors++; continue; }
    const payload = isObject(row.payload) ? row.payload : {};
    const context = row.type === "turn_context";
    const id = payload.turn_id || payload.turnId;
    if (context) current = String(payload.turn_id || "");
    else if (id) current = String(id);
    const type = payload.type;
    if (!current || !(context || id || type === "task_started" || OUTCOMES.has(type) || CALLS.has(type) ||
      ["message", "user_message", "agent_message", "reasoning"].includes(type))) continue;
    const turn = turns.get(current) ?? { status: "unknown", last: "" };
    turns.set(current, turn);
    if (typeof row.timestamp === "string" && row.timestamp) turn.last = row.timestamp;
    if (context) continue;
    if (type === "task_started" || (CALLS.has(type) && turn.status === "unknown")) turn.status = "running";
    else if (OUTCOMES.has(type)) turn.status = OUTCOMES.get(type)!;
  }
  const latest = Array.from(turns).sort((a, b) => b[1].last.localeCompare(a[1].last))[0];
  const evidence = [latest ? `tail latest turn ${latest[0]} status is ${latest[1].status}` : "transcript tail has no turns"];
  if (errors) evidence.push(`tail parse errors: ${errors}`);
  if (!latest) return ["idle", "low", evidence];
  switch (latest[1].status) {
    case "running": return ["running", "medium", evidence];
    case "failed": case "aborted": return ["failed", "medium", evidence];
    case "completed": return ["idle", "medium", evidence];
    default: return ["unknown", "low", evidence];
  }
}

function content_text(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map(item => {
    const value = isObject(item) ? item.text || item.content : item;
    return typeof value === "string" ? value : "";
  }).join("");
}

function payload_text(payload: Payload): string {
  for (const key of ["message", "text", "output", "result", "summary"]) {
    if (typeof payload[key] === "string") return payload[key];
  }
  return content_text(payload.content);
}

function truncate(text: string): [string, Payload] {
  if (text.length <= TRUNCATE_CHARS) return [text, {}];
  const chars = Array.from(text);
  if (chars.length <= TRUNCATE_CHARS) return [text, {}];
  return [chars.slice(0, TRUNCATE_CHARS).join("") + "\n[truncated]",
    { truncated: true, original_chars: chars.length, returned_chars: TRUNCATE_CHARS }];
}

// Legacy message/event IDs use RFC 9562 UUIDv5 with the URL namespace.
const URL_NAMESPACE = Buffer.from("6ba7b8119dad11d180b400c04fd430c8", "hex");
export function message_id(thread_id: string | null, line: number, role: string): string {
  const id = createHash("sha1").update(URL_NAMESPACE).update(`${thread_id || "unknown"}:${line}:${role}`).digest();
  id[6] = (id[6] & 15) | 80;
  id[8] = (id[8] & 63) | 128;
  const hex = id.subarray(0, 16).toString("hex");
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

export interface ParseOptions {
  archived?: boolean;
  include_tool_calls?: boolean;
  include_tool_outputs?: boolean;
  include_command_outputs?: boolean;
  include_reasoning?: boolean;
}

export function parse_transcript(path: string, options: ParseOptions = {}): TranscriptSummary {
  const summary = new TranscriptSummary({
    thread_id: null, title: null, project_path: null, created_at: null, updated_at: null,
    transcript_path: path, messages: [], turns: Object.create(null), archived: options.archived ?? false,
  });
  const { turns, messages } = summary;
  let current: string | null = null;
  let line_no = 0;

  function ensure_turn(timestamp: string | null): TranscriptTurn | null {
    if (!current) return null;
    const turn = turns[current] ??= new TranscriptTurn({
      turn_id: current, thread_id: summary.thread_id || "", started_at: timestamp, status: timestamp ? "running" : "unknown",
    });
    if (timestamp) turn.started_at ??= timestamp;
    return turn;
  }

  try {
    for (const line of file_lines(path)) {
      line_no++;
      if (!line.trim()) continue;
      const row = record(line);
      if (!row) { summary.parse_errors++; continue; }
      const timestamp = typeof row.timestamp === "string" ? row.timestamp : null;
      if (timestamp !== null) summary.updated_at = timestamp;
      let payload: Payload = isObject(row.payload) ? row.payload : {};
      let type: string = payload.type;
      if (row.type === "session_meta") {
        summary.thread_id = String(payload.id || summary.thread_id || "") || null;
        summary.created_at = String(payload.timestamp || timestamp || "") || summary.created_at;
        if (typeof payload.cwd === "string") summary.project_path = clean_windows_path(payload.cwd) || summary.project_path;
        continue;
      }
      if (row.type === "turn_context") {
        current = String(payload.turn_id || "");
        const turn = ensure_turn(timestamp);
        if (turn) {
          turn.model = payload.model ?? null;
          turn.approval_policy = payload.approval_policy ?? null;
          turn.sandbox_policy = isObject(payload.sandbox_policy) ? payload.sandbox_policy : null;
          turn.source_line_start ??= line_no;
        }
        continue;
      }
      if (payload.turn_id || payload.turnId) {
        current = String(payload.turn_id || payload.turnId);
        ensure_turn(timestamp);
      }
      if (type === "task_started") {
        const turn = ensure_turn(timestamp);
        if (turn) turn.status = "running";
        continue;
      }
      if (OUTCOMES.has(type)) {
        const turn = ensure_turn(timestamp);
        if (turn) {
          if (!["failed", "aborted"].includes(turn.status))
            turn.status = payload.error || payload.success === false ? "failed" : OUTCOMES.get(type)!;
          turn.completed_at = timestamp;
          turn.source_line_end = line_no;
        }
        if (type !== "task_complete" || !nonblank(payload.last_agent_message)) continue;
        type = "agent_message";
        payload = { message: payload.last_agent_message };
      }

      // Result evidence is independent of the caller's output visibility options.
      const turn = current && turns[current];
      if (turn && payload.success !== false && !payload.error) {
        if ((OUTPUTS.has(type) || type === "mcp_tool_call_end") && (has_output(payload.output) || has_output(payload.result)))
          turn.result_source = "tool";
        else if (type === "exec_command_end" && payload.exit_code === 0 && nonblank(payload.aggregated_output))
          turn.result_source = "tool";
        else if (type === "patch_apply_end" && payload.success && payload.changes && Object.keys(payload.changes).length)
          turn.result_source = "artifact";
      }

      const append = (role: string, text: string, itemType: string, metadata: Payload = {}) => {
        messages.push(new TranscriptMessage({
          message_id: message_id(summary.thread_id, line_no, role), thread_id: summary.thread_id || "",
          turn_id: current, role, created_at: timestamp, text, items: [{ type: itemType, text, metadata }],
          metadata: itemType === "text" ? { payload_type: type, source_record_type: row.type ?? null } : { payload_type: type },
          source_line_start: line_no, source_line_end: line_no,
        }));
      };
      if (type === "message") {
        const role = ["user", "assistant", "system", "tool"].includes(payload.role) ? payload.role : "event";
        const text = content_text(payload.content);
        if (!summary.title && role === "user" && text.trim())
          summary.title = Array.from(text.trim().split(/[\r\n]/, 1)[0]).slice(0, 80).join("");
        append(role, text, "text");
      } else if (type === "user_message" || type === "agent_message") {
        const role = type === "user_message" ? "user" : "assistant";
        const text = payload_text(payload);
        const last = messages.at(-1);
        if (last?.turn_id === current && last.role === role && last.text === text) continue;
        append(role, text, "text");
      } else if (type === "reasoning" && options.include_reasoning) {
        append("event", payload_text(payload), "event", { kind: "reasoning" });
      } else if (CALLS.has(type) && options.include_tool_calls !== false) {
        const name = String(payload.name || payload.tool || type || "tool");
        const input = payload.arguments || payload.input || name;
        const [text, metadata] = truncate(typeof input === "string" ? input : JSON.stringify(input));
        append("tool", text, "tool_call", { tool_name: name, ...metadata });
      } else if (OUTPUTS.has(type) && (options.include_tool_outputs || (options.include_command_outputs && type.includes("command")))) {
        const [text, metadata] = truncate(payload_text(payload) || JSON.stringify(payload));
        append("tool", text, "tool_result", metadata);
      } else if (type === "context_compacted" || type === "patch_apply_end") {
        append("event", type, "event", { payload_type: type });
      }
    }
  } catch (error) {
    if (!(error instanceof Error && "code" in error)) throw error;
    summary.parse_errors++;
  }
  for (const turn of Object.values(turns)) turn.thread_id ||= summary.thread_id || "";
  return summary;
}

export function latest_transcript_mtime(path: string | null | undefined): number {
  if (!path) return 0;
  try { return statSync(path).mtimeMs / 1000; } catch { return 0; }
}

export function mtime_iso(ns: bigint): string | null {
  if (!ns) return null;
  const us = (ns + 500n) / 1000n;
  const date = new Date(Number(us / 1000n)).toISOString().slice(0, 19);
  const fraction = (us % 1_000_000n).toString().padStart(6, "0");
  return date + (fraction === "000000" ? "" : "." + fraction) + "+00:00";
}
