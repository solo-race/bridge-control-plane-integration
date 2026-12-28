import type { Payload } from "./common.js";

type Fields<T, Required extends keyof T> = Pick<T, Required> & Partial<Omit<T, "to_tool">>;

const CHAT_SOURCES = new Set(["app_server", "transcript_index", "hook_history", "kb_history", "mixed"]);
const PROJECT_SOURCES = new Set([...CHAT_SOURCES, "sqlite", "registry", "disk_scan"]);

export class Project {
  project_id!: string;
  name!: string;
  path!: string;
  created_at: string | null = null;
  last_activity_at: string | null = null;
  source = "mixed";
  normalized_path_key = "";

  constructor(fields: Fields<Project, "project_id" | "name" | "path">) {
    Object.assign(this, fields);
  }

  to_tool(): Payload {
    const { project_id, name, path, last_activity_at, source } = this;
    return { project_id, name, path, last_activity_at, source: PROJECT_SOURCES.has(source) ? source : "mixed" };
  }
}

export class Chat {
  chat_id!: string;
  thread_id!: string;
  project_id!: string | null;
  project_path!: string | null;
  title: string | null = null;
  created_at: string | null = null;
  updated_at: string | null = null;
  transcript_path: string | null = null;
  archived = false;
  last_message_preview: string | null = null;
  status = "unknown";
  status_confidence = "low";
  source = "mixed";

  constructor(fields: Fields<Chat, "chat_id" | "thread_id" | "project_id" | "project_path">) {
    Object.assign(this, fields);
  }

  to_tool(): Payload {
    const { chat_id, thread_id, project_id, project_path, created_at, updated_at, last_message_preview, status, source } = this;
    return {
      chat_id, thread_id, title: this.title || Array.from(thread_id).slice(0, 16).join(""),
      project_id, project_path, created_at, updated_at, last_message_preview, status,
      source: CHAT_SOURCES.has(source) ? source : "mixed",
    };
  }
}

export class TranscriptMessage {
  message_id!: string | null;
  thread_id!: string;
  turn_id!: string | null;
  role!: string;
  created_at!: string | null;
  text!: string | null;
  items: Payload[] = [];
  metadata: Payload = {};
  source_line_start: number | null = null;
  source_line_end: number | null = null;

  constructor(fields: Fields<TranscriptMessage, "message_id" | "thread_id" | "turn_id" | "role" | "created_at" | "text">) {
    Object.assign(this, fields);
  }

  to_tool(include_metadata: boolean): Payload {
    const { message_id, turn_id, role, created_at, text, items, metadata } = this;
    return { message_id, turn_id, role, created_at, text, items, metadata: include_metadata ? metadata : {} };
  }
}

export class TranscriptTurn {
  turn_id!: string;
  thread_id!: string;
  started_at: string | null = null;
  completed_at: string | null = null;
  status = "unknown";
  model: string | null = null;
  approval_policy: string | null = null;
  sandbox_policy: Payload | null = null;
  source_line_start: number | null = null;
  source_line_end: number | null = null;
  result_source: string | null = null;

  constructor(fields: Fields<TranscriptTurn, "turn_id" | "thread_id">) {
    Object.assign(this, fields);
  }
}

export class TranscriptSummary {
  thread_id!: string | null;
  title!: string | null;
  project_path!: string | null;
  created_at!: string | null;
  updated_at!: string | null;
  transcript_path!: string;
  messages!: TranscriptMessage[];
  turns!: Record<string, TranscriptTurn>;
  parse_errors = 0;
  archived = false;

  constructor(fields: Omit<TranscriptSummary, "parse_errors" | "archived"> & { parse_errors?: number; archived?: boolean }) {
    Object.assign(this, fields);
  }
}
