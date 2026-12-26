import { statSync } from "node:fs";
import type { ProjectChatCatalog } from "./catalog.js";
import { now_iso, parse_iso, type Payload } from "./common.js";
import type { ServerConfig } from "./config.js";
import { HOOK_HISTORY_PREFIX } from "./hook_history.js";
import type { Chat, TranscriptMessage, TranscriptSummary } from "./models.js";
import type { McpStorage } from "./storage.js";
import { parse_transcript } from "./transcripts.js";

const SEARCHABLE_ROLES = new Set(["user", "assistant", "system"]);
const MAX_SEARCH_CHUNK_CHARS = 12_000;
const FTS_MATCH_SCAN_LIMIT = 5_000;

export class SearchIndexStatus {
  refreshed = false;
  indexed_files = 0;
  skipped_unchanged_files = 0;
  pending_files = 0;
  time_budget_exhausted = false;

  constructor(fields: Partial<Omit<SearchIndexStatus, "to_tool">> = {}) {
    Object.assign(this, fields);
  }

  to_tool(): Payload {
    return { ...this };
  }
}

export interface ParsedQuery {
  original: string;
  normalized: string;
  match_mode: string;
  fts_query: string;
  terms: string[];
  phrase: string | null;
}

interface ChatSearchHit {
  chat: Chat;
  score: number;
  match_count: number;
  matched_fields: Set<string>;
  snippets: Payload[];
}

interface SearchOptions {
  match_mode: string;
  project_id: string | null;
  include_archived: boolean;
  limit: number;
  offset: number;
  include_snippets: boolean;
  snippets_per_chat: number;
  snippet_max_chars: number;
}

interface IndexSource {
  total_size: number;
  max_mtime_ns: bigint;
  read: () => TranscriptSummary;
}

export class SearchIndex {
  constructor(readonly config: ServerConfig, readonly storage: McpStorage, readonly catalog: ProjectChatCatalog) {}

  refresh({ include_archived, time_budget_seconds }: { include_archived: boolean; time_budget_seconds: number }): SearchIndexStatus {
    const status = new SearchIndexStatus({ refreshed: true });
    if (time_budget_seconds > 3 || this.config.bound_projects !== null) this.catalog.refresh();
    else if (!this.catalog.has_refreshed) {
      this.catalog.load_cached_chats();
      if (!this.catalog.chats.size) {
        status.time_budget_exhausted = true;
        status.pending_files = 1;
        return status;
      }
    }
    const chats = [...this.catalog.chats.values()].filter(chat => include_archived || !chat.archived);
    this.storage.transaction(() => {
      for (const chat of chats) {
        this.delete_docs(chat.thread_id, "metadata");
        if ((chat.title || chat.thread_id).trim() || chat.last_message_preview?.trim()) {
          this.insert_doc(chat, chat.transcript_path, chat.title, "", null);
        }
      }
    });

    const deadline = performance.now() + Math.max(1, time_budget_seconds) * 1000;
    for (const chat of chats) {
      if (performance.now() >= deadline) {
        status.time_budget_exhausted = true;
        status.pending_files++;
        continue;
      }
      const path = this.catalog.locate_transcript(chat);
      if (!path) continue;
      const source = this.source(path, chat);
      if (!source) continue;
      // Codex can assign a project after the rollout was written. The legacy
      // checkpoint has no binding, but its message rows are replaced as a unit.
      const row = this.storage.get(`
        SELECT size, mtime_ns, thread_id FROM chat_search_transcripts t
        WHERE t.transcript_path = ? AND (t.message_count = 0 OR EXISTS (
          SELECT 1 FROM chat_search_docs d
          WHERE d.transcript_path = t.transcript_path AND d.thread_id = t.thread_id
            AND d.doc_type = 'message' AND d.project_id IS ? AND d.project_path IS ?
        ))`, [path, chat.project_id, chat.project_path]);
      if (row && row.thread_id === chat.thread_id && row.size === source.total_size && BigInt(row.mtime_ns) === source.max_mtime_ns) {
        status.skipped_unchanged_files++;
        continue;
      }
      if (performance.now() >= deadline) {
        status.time_budget_exhausted = true;
        continue;
      }
      this.index_transcript(chat, path, source);
      status.indexed_files++;
    }
    return status;
  }

  search(query: string, options: SearchOptions): [ParsedQuery, number, Payload[]] {
    const parsed = build_fts_query(query, options.match_mode);
    const by_thread = new Map<string, Chat>();
    // A fixed execution catalog must never surface ambient index contents.
    if (this.config.bound_projects === null) {
      for (const chat of this.catalog.chats.values()) {
        if (!options.include_archived && chat.archived) continue;
        if (options.project_id != null && chat.project_id !== options.project_id) continue;
        by_thread.set(chat.thread_id, chat);
      }
    }
    if (!by_thread.size) return [parsed, 0, []];
    const rows = this.storage.all(`
      SELECT docs.*, bm25(chat_search_fts, 3.0, 1.6, 1.0) AS fts_rank
      FROM chat_search_fts JOIN chat_search_docs docs ON docs.doc_id = chat_search_fts.rowid
      WHERE chat_search_fts MATCH ? LIMIT ?`, [parsed.fts_query, FTS_MATCH_SCAN_LIMIT]);

    const grouped = new Map<string, ChatSearchHit>();
    for (const row of rows) {
      const chat = by_thread.get(row.thread_id);
      if (!chat || row.project_id !== chat.project_id) continue;
      let hit = grouped.get(chat.thread_id);
      if (!hit) {
        hit = { chat, score: 0, match_count: 0, matched_fields: new Set(), snippets: [] };
        grouped.set(chat.thread_id, hit);
      }
      const fields = matched_fields(row, parsed);
      for (const field of fields) hit.matched_fields.add(field);
      hit.match_count++;
      hit.score += row_score(row, parsed, fields);
      if (options.include_snippets && hit.snippets.length < options.snippets_per_chat && row.doc_type === "message") {
        hit.snippets.push({
          role: row.role, created_at: row.created_at, source_line_start: row.source_line_start,
          text: truncate(row.text || "", options.snippet_max_chars),
        });
      }
    }
    const hits = [...grouped.values()].sort((a, b) => {
      const left = a.chat.updated_at || "";
      const right = b.chat.updated_at || "";
      return b.score - a.score || (left < right ? 1 : left > right ? -1 : 0);
    });
    const page = hits.slice(options.offset, options.offset + options.limit);
    return [parsed, hits.length, page.map((hit, i) => hit_to_tool(hit, options.offset + i + 1))];
  }

  private source(path: string, chat: Chat): IndexSource | null {
    if (path.startsWith(HOOK_HISTORY_PREFIX)) {
      const reader = this.catalog.hook_history;
      const id = reader.thread_id_from_uri(path) || chat.thread_id;
      return { ...reader.fingerprint(id), read: () => reader.parse_thread(id) };
    }
    let stat;
    try { stat = statSync(path, { bigint: true }); }
    catch { return null; }
    if (stat.isDirectory()) {
      const reader = this.catalog.kb_history;
      return { ...reader.fingerprint(path), read: () => reader.parse_thread_dir(path) };
    }
    return {
      total_size: Number(stat.size), max_mtime_ns: stat.mtimeNs,
      read: () => parse_transcript(path, { archived: chat.archived, include_tool_calls: false }),
    };
  }

  private index_transcript(chat: Chat, path: string, source: IndexSource): void {
    // Parse without holding the write lock, then atomically replace FTS rows and
    // the checkpoint so an interrupted refresh cannot leave a partial index.
    const parsed = source.read();
    this.storage.transaction(() => {
      this.delete_docs(chat.thread_id, "message", path);
      let count = 0;
      for (const message of parsed.messages) {
        if (!SEARCHABLE_ROLES.has(message.role) || !message.text?.trim()) continue;
        const text = Array.from(message.text.trim());
        for (let start = 0; start < text.length; start += MAX_SEARCH_CHUNK_CHARS) {
          this.insert_doc(chat, path, chat.title || parsed.title, text.slice(start, start + MAX_SEARCH_CHUNK_CHARS).join(""), message);
          count++;
        }
      }
      this.storage.run(`INSERT INTO chat_search_transcripts(
          transcript_path, thread_id, size, mtime_ns, indexed_at, message_count, parse_error_count
        ) VALUES(?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(transcript_path) DO UPDATE SET
          thread_id=excluded.thread_id, size=excluded.size, mtime_ns=excluded.mtime_ns,
          indexed_at=excluded.indexed_at, message_count=excluded.message_count, parse_error_count=excluded.parse_error_count`,
      [path, chat.thread_id, source.total_size, source.max_mtime_ns, now_iso(), count, parsed.parse_errors]);
    });
  }

  private delete_docs(thread_id: string, doc_type: "metadata" | "message", path?: string): void {
    const where = "thread_id = ? AND doc_type = ?" + (path == null ? "" : " AND transcript_path = ?");
    const params = path == null ? [thread_id, doc_type] : [thread_id, doc_type, path];
    this.storage.run(`DELETE FROM chat_search_fts WHERE rowid IN (SELECT doc_id FROM chat_search_docs WHERE ${where})`, params);
    this.storage.run(`DELETE FROM chat_search_docs WHERE ${where}`, params);
  }

  private insert_doc(chat: Chat, path: string | null, raw_title: string | null, text: string, message: TranscriptMessage | null): void {
    const title = raw_title || Array.from(chat.thread_id).slice(0, 16).join("");
    const preview = chat.last_message_preview || "";
    const result = this.storage.run(`
      INSERT INTO chat_search_docs(
        thread_id, chat_id, project_id, project_path, title, preview, text, role,
        created_at, source_line_start, doc_type, archived, updated_at, transcript_path
      ) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, [
      chat.thread_id, chat.chat_id, chat.project_id, chat.project_path, title, preview, text, message?.role ?? null,
      message ? message.created_at : chat.updated_at, message?.source_line_start ?? null, message ? "message" : "metadata",
      Number(chat.archived), chat.updated_at, path,
    ]);
    this.storage.run("INSERT INTO chat_search_fts(rowid, title, preview, text) VALUES(?, ?, ?, ?)",
      [result.lastInsertRowid, title, preview, text]);
  }
}

function fold(value: string): string {
  return value.toLowerCase().replaceAll("ß", "ss").replaceAll("ς", "σ");
}

function fts_quote(value: string): string {
  return '"' + value.replaceAll('"', '""') + '"';
}

export function build_fts_query(query: string, match_mode: string): ParsedQuery {
  const normalized = query.trim().replace(/\s+/gu, " ");
  if (!normalized) throw new Error("query is empty");
  let mode = ["auto", "all_terms", "any_term", "phrase"].includes(match_mode) ? match_mode : "auto";
  const quoted = normalized.match(/^(["'])(.*)\1$/u);
  let phrase = quoted?.[2].trim() || null;
  if (mode === "auto") mode = phrase ? "phrase" : "all_terms";
  if (mode === "phrase") phrase ||= normalized;
  const terms = fold(mode === "phrase" && phrase ? phrase : normalized).match(/[\p{L}\p{N}_]+/gu) || [];
  const fts_query = !terms.length ? fts_quote("__codex_mcp_no_terms__")
    : mode === "phrase" ? fts_quote(phrase || normalized)
    : terms.map(fts_quote).join(mode === "any_term" ? " OR " : " ");
  return { original: query, normalized, match_mode: mode, fts_query, terms, phrase: phrase || (terms.length > 1 ? normalized : null) };
}

function matched_fields(row: Payload, query: ParsedQuery): Set<string> {
  const fields = new Set<string>();
  for (const name of ["title", "preview", "text"]) {
    const value = fold(row[name] || "");
    if ((query.phrase && value.includes(fold(query.phrase))) || query.terms.some(term => value.includes(term))) {
      fields.add(name === "text" ? "message" : name);
    }
  }
  if (!fields.size) fields.add("message");
  return fields;
}

function row_score(row: Payload, query: ParsedQuery, fields: Set<string>): number {
  let score = Math.max(0, -Number(row.fts_rank || 0));
  if (fields.has("title")) score += 80;
  if (fields.has("preview")) score += 35;
  if (fields.has("message")) score += 10;
  if (query.phrase && fold([row.title, row.preview, row.text].join(" ")).includes(fold(query.phrase))) score += 45;
  const time = parse_iso(row.updated_at);
  if (time !== null) score += Math.max(0, 8 - Math.log1p(Math.max(0, Date.now() - time) / 86_400_000));
  return Number(score.toFixed(6));
}

function truncate(value: string, limit: number): string {
  const chars = Array.from(value);
  return chars.length <= limit ? value : chars.slice(0, Math.max(0, limit - 3)).join("").trimEnd() + "...";
}

function hit_to_tool(hit: ChatSearchHit, rank: number): Payload {
  const { chat, match_count, snippets } = hit;
  const { chat_id, thread_id, project_id, project_path, updated_at, archived, status, last_message_preview } = chat;
  return {
    rank, score: Number(hit.score.toFixed(6)), chat_id, thread_id, project_id, project_path,
    title: truncate(chat.title || Array.from(thread_id).slice(0, 16).join(""), 240), updated_at, archived, status,
    last_message_preview: last_message_preview ? truncate(last_message_preview, 240) : null,
    matched_fields: [...hit.matched_fields].sort(), match_count, snippets,
  };
}
