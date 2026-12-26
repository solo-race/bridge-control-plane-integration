import { type Payload, parse_iso } from "./common.js";
import { canonical_existing_path, clean_windows_path, is_allowed_path, normcase, type ServerConfig } from "./config.js";
import { TranscriptMessage, TranscriptSummary, TranscriptTurn } from "./models.js";
import type { McpStorage } from "./storage.js";
import type { StatusEvidence } from "./transcripts.js";

export const HOOK_HISTORY_PREFIX = "hook_history:";

export interface HookThreadRecord {
  thread_id: string;
  project_name: string;
  project_path: string;
  transcript_uri: string;
  title: string | null;
  created_at: string | null;
  updated_at: string | null;
  status: string;
  last_message_preview: string | null;
  turn_count: number;
  message_count: number;
}

export interface HookThreadFingerprint {
  path: string;
  message_count: number;
  total_size: number;
  max_mtime_ns: bigint;
  mtime: string | null;
}

function first_line(text: string, length: number): string | null {
  return Array.from(text.trim().split(/[\r\n]/, 1)[0]).slice(0, length).join("") || null;
}

function latest_turn(turns: Payload[]): Payload | null {
  const time = (turn: Payload) => turn.updated_at || turn.completed_at || turn.started_at || "";
  return turns.reduce<Payload | null>((last, turn) => !last || time(turn) >= time(last) ? turn : last, null);
}

function chat_status(status: string): string {
  const normalized = status.trim().toLowerCase();
  if (["failed", "aborted", "cancelled", "canceled", "interrupted"].includes(normalized)) return "failed";
  return normalized === "completed" ? "idle" : normalized || "unknown";
}

function iso_to_ns(value: string): bigint {
  const ms = parse_iso(value);
  if (ms === null) return 0n;
  const fraction = value.match(/\.(\d+)/)?.[1] || "";
  const micros = Number(fraction.padEnd(6, "0").slice(3, 6));
  return BigInt(Math.trunc((ms / 1000 + micros / 1e6) * 1e9));
}

export class HookHistoryReader {
  constructor(readonly config: ServerConfig, readonly storage: McpStorage) {}

  thread_uri(thread_id: string): string {
    return HOOK_HISTORY_PREFIX + thread_id;
  }

  thread_id_from_uri(uri: string): string | null {
    return uri.startsWith(HOOK_HISTORY_PREFIX) ? uri.slice(HOOK_HISTORY_PREFIX.length) : null;
  }

  list_thread_records(): HookThreadRecord[] {
    if (!this.config.hook_history_enabled) return [];
    const records: HookThreadRecord[] = [];
    for (const row of this.storage.list_hook_threads({ limit: 10_000 })) {
      const project_path = canonical_existing_path(row.project_path);
      const thread_id = String(row.thread_id || "");
      if (!thread_id || !project_path || !is_allowed_path(project_path, this.config.allowed_roots)) continue;
      const turns = this.storage.list_hook_turns(thread_id);
      const messages = this.storage.list_hook_messages({ thread_id });
      const last = latest_turn(turns);
      const first_user = messages.find(item => item.role === "user" && item.text?.trim());
      const preview = messages.findLast(item => ["user", "assistant", "system"].includes(item.role) && item.text?.trim());
      records.push({
        thread_id, project_name: project_path.split(/[\\/]/).at(-1)!, project_path, transcript_uri: this.thread_uri(thread_id),
        title: row.title || first_line(first_user?.text || "", 80) || thread_id.slice(0, 16),
        created_at: row.created_at, updated_at: row.updated_at || last?.updated_at || null,
        status: last?.status || "unknown", last_message_preview: first_line(preview?.text || "", 240),
        turn_count: turns.length, message_count: messages.length,
      });
    }
    return records;
  }

  locate_thread(thread_id: string): string | null {
    if (!this.config.hook_history_enabled || !this.storage.get_hook_thread(thread_id)) return null;
    return this.thread_uri(thread_id);
  }

  locate_turn_thread(turn_id: string): string | null {
    if (!this.config.hook_history_enabled) return null;
    const row = this.storage.find_hook_thread_by_turn(turn_id);
    return row ? this.thread_uri(row.thread_id) : null;
  }

  parse_thread(thread_id: string): TranscriptSummary {
    return this.parse_rows(thread_id, this.storage.get_hook_thread(thread_id), this.storage.list_hook_turns(thread_id));
  }

  parse_bound_turn(thread_id: string, turn_id: string, project_path: string): TranscriptSummary | null {
    if (!this.config.hook_history_enabled) return null;
    // Hook rows record cwd on the thread, not on individual messages. Require
    // its root and the exact turn/thread pair from the tracked receipt.
    const thread = this.storage.get_hook_thread(thread_id);
    if (!thread?.project_path || normcase(thread.project_path) !== normcase(project_path)) return null;
    const turn = this.storage.get_hook_turn(turn_id);
    if (turn?.thread_id !== thread_id) return null;
    return this.parse_rows(thread_id, thread, [turn], turn_id);
  }

  private parse_rows(thread_id: string, thread: Payload | null, rows: Payload[], turn_id?: string): TranscriptSummary {
    const turns: Record<string, TranscriptTurn> = Object.create(null);
    for (const row of rows) {
      turns[row.turn_id] = new TranscriptTurn({
        turn_id: row.turn_id, thread_id: row.thread_id, started_at: row.started_at, completed_at: row.completed_at,
        status: row.status || "unknown", model: row.model, approval_policy: row.permission_mode,
      });
    }
    let title = thread?.title || null;
    const messages = this.storage.list_hook_messages({ thread_id, turn_id }).map(row => {
      const role = row.role || "event";
      const text = String(row.text || "");
      if (!title && role === "user") title = first_line(text, 80);
      const line = Number(row.id) || null;
      const turn = turns[row.turn_id];
      if (turn && line) {
        turn.source_line_start ??= line;
        turn.source_line_end = line;
      }
      return new TranscriptMessage({
        message_id: row.message_id || "", thread_id: row.thread_id || thread_id, turn_id: row.turn_id,
        role, created_at: row.created_at, text,
        items: [{ type: "text", text, metadata: { source: "hook_history", textKind: row.text_kind } }],
        metadata: { source: "hook_history", hook_event_name: row.hook_event_name, text_kind: row.text_kind, sequence: row.sequence },
        source_line_start: line, source_line_end: line,
      });
    });
    return new TranscriptSummary({
      thread_id, title, project_path: clean_windows_path(thread?.project_path),
      created_at: thread?.created_at ?? null, updated_at: thread?.updated_at ?? null,
      transcript_path: this.thread_uri(thread_id), messages, turns,
    });
  }

  fingerprint(thread_id: string): HookThreadFingerprint {
    const messages = this.storage.list_hook_messages({ thread_id });
    let total_size = 0;
    let latest = "";
    for (const row of messages) {
      total_size += Array.from(String(row.text || "")).length;
      if (row.created_at > latest) latest = row.created_at;
    }
    return {
      path: this.thread_uri(thread_id), message_count: messages.length, total_size,
      max_mtime_ns: iso_to_ns(latest), mtime: latest || null,
    };
  }

  infer_thread_status(thread_id: string): StatusEvidence {
    const last = latest_turn(this.storage.list_hook_turns(thread_id));
    if (!last) return ["unknown", "low", ["hook history has no turn rows"]];
    const status = chat_status(last.status || "unknown");
    return [status, status !== "unknown" ? "medium" : "low", [`hook latest turn ${last.turn_id} status is ${last.status}`]];
  }
}
