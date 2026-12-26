import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { isObject, type Payload } from "./common.js";
import { clean_windows_path, is_allowed_path, normcase, type ServerConfig } from "./config.js";
import { TranscriptMessage, TranscriptSummary, TranscriptTurn } from "./models.js";
import { message_id, mtime_iso, type ParseOptions, type StatusEvidence } from "./transcripts.js";

export interface KbThreadRecord {
  thread_id: string;
  project_key: string;
  project_name: string;
  project_path: string;
  thread_dir: string;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
  status: string;
  last_message_preview: string | null;
  turn_count: number;
  message_count: number;
}

export interface KbThreadFingerprint {
  path: string;
  file_count: number;
  total_size: number;
  max_mtime_ns: bigint;
  mtime: string | null;
}

function compare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function entries(root: string, files = false): string[] {
  try {
    return readdirSync(root, { withFileTypes: true })
      .filter(item => files ? item.isFile() && item.name.endsWith(".json") : item.isDirectory())
      .sort((a, b) => compare(a.name.toLowerCase(), b.name.toLowerCase()))
      .map(item => join(root, item.name));
  } catch { return []; }
}

function read_json(path: string): Payload | null {
  try {
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path)));
    if (isObject(payload)) return payload;
  } catch { /* Malformed or partially-written turn. */ }
  return null;
}

function timestamp(payload: Payload | undefined, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = payload?.[key];
    if (typeof value === "string" && value) return value.replace(/Z$/, "+00:00");
  }
  return null;
}

function created(payload: Payload): string | null {
  return timestamp(payload.timestamps, "created_at_utc", "created_at_local");
}

function updated(payload: Payload): string | null {
  return timestamp(payload.timestamps, "updated_at_utc", "updated_at_local", "completed_at_utc", "completed_at_local");
}

function captured(message: Payload): string | null {
  return timestamp(message, "captured_at_utc", "captured_at_local");
}

function raw_messages(payload: Payload): Payload[] {
  if (!Array.isArray(payload.messages)) return [];
  const messages: Payload[] = payload.messages.filter(isObject);
  return messages.sort((a, b) => compare(captured(a) || "", captured(b) || "") ||
    (Math.trunc(Number(a.sequence)) || 0) - (Math.trunc(Number(b.sequence)) || 0));
}

function role_of(message: Payload): string {
  const role = String(message.role || "event").toLowerCase();
  return ["user", "assistant", "system", "tool"].includes(role) ? role : "event";
}

function include_role(role: string, options: ParseOptions): boolean {
  if (role === "event") return !!options.include_reasoning;
  if (role === "tool") return !!(options.include_tool_calls || options.include_tool_outputs || options.include_command_outputs);
  return true;
}

function status_of(payload: Payload): string {
  const normalized = String(payload.status || "unknown").trim().toLowerCase();
  switch (normalized) {
    case "completed": case "complete": case "done": return "completed";
    case "in_progress": case "running": case "started": return "running";
    case "failed": case "error": return "failed";
    case "aborted": case "cancelled": case "canceled": return "aborted";
    default: return normalized || "unknown";
  }
}

function preview(text: string, length: number): string {
  return Array.from(text.trim().split(/[\r\n]/, 1)[0]).slice(0, length).join("");
}

function cwd_of(payload: Payload): string {
  return typeof payload.project?.cwd === "string" ? clean_windows_path(payload.project.cwd) : "";
}

export class KbHistoryReader {
  readonly root: string;

  constructor(readonly config: ServerConfig) {
    this.root = config.kb_history_projects_root;
  }

  private *thread_dirs(): Generator<string> {
    for (const project of entries(this.root)) yield* entries(join(project, "threads"));
  }

  list_thread_records(): KbThreadRecord[] {
    const result: KbThreadRecord[] = [];
    for (const dir of this.thread_dirs()) {
      const record = this.thread_record(dir);
      if (record) result.push(record);
    }
    return result;
  }

  locate_thread_dir(thread_id: string): string | null {
    for (const dir of this.thread_dirs()) {
      if (basename(dir) === thread_id && this.thread_record(dir)?.thread_id === thread_id) return dir;
    }
    return null;
  }

  parse_bound_turn(thread_id: string, turn_id: string, project_path: string): TranscriptSummary | null {
    // The latest file may belong to a different project. Check the individual
    // turn files instead of reading the whole thread once to infer its root.
    for (const dir of this.thread_dirs()) {
      if (basename(dir) !== thread_id) continue;
      const summary = this.parse_thread_dir(dir, { project_path, turn_id });
      if (summary.turns[turn_id]) return summary;
    }
    return null;
  }

  parse_thread_dir(thread_dir: string, options: ParseOptions & { project_path?: string; turn_id?: string } = {}): TranscriptSummary {
    const project = options.project_path === undefined ? undefined : normcase(options.project_path);
    const summary = new TranscriptSummary({
      thread_id: basename(thread_dir), title: null, project_path: null, created_at: null, updated_at: null,
      transcript_path: thread_dir, messages: [], turns: Object.create(null),
    });
    for (const path of entries(thread_dir, true)) {
      const payload = read_json(path);
      if (!payload) { summary.parse_errors++; continue; }
      const thread_id = String(payload.ids?.thread_id || summary.thread_id);
      const turn_id = String(payload.ids?.turn_id || basename(path, ".json"));
      if (options.turn_id !== undefined && turn_id !== options.turn_id) continue;
      const cwd = cwd_of(payload);
      if (project !== undefined && (!cwd || normcase(cwd) !== project || thread_id !== summary.thread_id)) continue;
      summary.thread_id = thread_id;
      summary.project_path = cwd || summary.project_path;
      const start = created(payload);
      const end = updated(payload);
      if (start && (!summary.created_at || start < summary.created_at)) summary.created_at = start;
      if (end && (!summary.updated_at || end > summary.updated_at)) summary.updated_at = end;
      const status = status_of(payload);
      const turn = new TranscriptTurn({
        turn_id, thread_id, started_at: start, status,
        completed_at: ["completed", "failed", "aborted", "interrupted"].includes(status) ? end : null,
        model: String(payload.environment?.model || "") || null,
        approval_policy: String(payload.environment?.permission_mode || "") || null,
        source_line_start: summary.messages.length + 1,
      });
      summary.turns[turn_id] = turn;
      for (const raw of raw_messages(payload)) {
        if (("turn_id" in raw && raw.turn_id !== turn_id) || ("thread_id" in raw && raw.thread_id !== thread_id)) continue;
        const role = role_of(raw);
        if (role === "tool" && ["tool_result", "tool_output"].includes(raw.type) &&
          typeof raw.text === "string" && raw.text.trim() && !raw.isError) turn.result_source = "tool";
        if (!include_role(role, options)) continue;
        const text = String(raw.text || "");
        const line = summary.messages.length + 1;
        if (!summary.title && role === "user" && text.trim()) summary.title = preview(text, 80);
        summary.messages.push(new TranscriptMessage({
          message_id: String(raw.message_id || message_id(`kb-history:${thread_id}:${turn_id}`, line, role)),
          thread_id, turn_id, role, created_at: captured(raw) || start, text,
          items: [{ type: "text", text, metadata: { source: "kb_history" } }],
          metadata: {
            source: "kb_history", turn_file: path, hook_event_name: raw.hook_event_name ?? null,
            sequence: raw.sequence ?? null, char_count: raw.char_count ?? null,
          },
          source_line_start: line, source_line_end: line,
        }));
      }
      turn.source_line_end = summary.messages.length || turn.source_line_start;
    }
    summary.messages.sort((a, b) => compare(a.created_at || "", b.created_at || "") ||
      (a.source_line_start || 0) - (b.source_line_start || 0));
    return summary;
  }

  fingerprint(thread_dir: string): KbThreadFingerprint {
    let file_count = 0;
    let total_size = 0;
    let max_mtime_ns = 0n;
    for (const path of entries(thread_dir, true)) {
      try {
        const stat = statSync(path, { bigint: true });
        file_count++;
        total_size += Number(stat.size);
        if (max_mtime_ns < stat.mtimeNs) max_mtime_ns = stat.mtimeNs;
      } catch { /* A turn can disappear between directory listing and stat. */ }
    }
    return { path: thread_dir, file_count, total_size, max_mtime_ns, mtime: mtime_iso(max_mtime_ns) };
  }

  infer_thread_status(thread_dir: string): StatusEvidence {
    let latest: Payload | null = null;
    let id = "";
    for (const path of entries(thread_dir, true)) {
      const payload = read_json(path);
      if (payload && (!latest || (updated(payload) || "") > (updated(latest) || ""))) {
        latest = payload;
        id = payload.ids?.turn_id || basename(path, ".json");
      }
    }
    if (!latest) return ["unknown", "low", ["kb history has no readable turn files"]];
    const evidence = [`kb latest turn ${id} status is ${latest.status || "unknown"}`];
    switch (status_of(latest)) {
      case "running": return ["running", "medium", evidence];
      case "aborted": case "failed": return ["failed", "medium", evidence];
      case "completed": return ["idle", "medium", evidence];
      default: return ["unknown", "low", evidence];
    }
  }

  private thread_record(thread_dir: string): KbThreadRecord | null {
    let first: Payload | null = null;
    let latest: Payload | null = null;
    let title: string | null = null;
    let last_message_preview: string | null = null;
    let turn_count = 0;
    let message_count = 0;
    for (const path of entries(thread_dir, true)) {
      const payload = read_json(path);
      if (!payload) continue;
      first ??= payload;
      if (!latest || (updated(payload) || "") >= (updated(latest) || "")) latest = payload;
      turn_count++;
      for (const raw of raw_messages(payload)) {
        message_count++;
        const role = role_of(raw);
        if (typeof raw.text !== "string" || !raw.text.trim()) continue;
        if (!title && role === "user") title = preview(raw.text, 80);
        if (["user", "assistant", "system"].includes(role)) last_message_preview = preview(raw.text, 240);
      }
    }
    if (!latest || !first) return null;
    const cwd = cwd_of(latest);
    if (!cwd || !existsSync(cwd) || !is_allowed_path(cwd, this.config.allowed_roots)) return null;
    return {
      thread_id: String(latest.ids?.thread_id || basename(thread_dir)),
      project_key: String(latest.project?.key || basename(dirname(dirname(thread_dir)))),
      project_name: String(latest.project?.name || latest.project?.key || basename(cwd)),
      project_path: cwd, thread_dir, title, created_at: created(first), updated_at: updated(latest),
      status: status_of(latest), last_message_preview, turn_count, message_count,
    };
  }
}
