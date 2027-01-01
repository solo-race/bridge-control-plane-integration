#!/usr/bin/env node
import { print_version } from "./build.js";
import { copyFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { canonical_json, isObject, now_iso, sha256, VERSION, type Payload } from "./common.js";
import { clean_windows_path, DEFAULT_CODEX_HOME, path_key, ServerConfig } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { McpStorage } from "./storage.js";

export const HOOK_EVENTS = ["UserPromptSubmit", "Stop", "SessionStart", "PreCompact", "PostCompact"];
export const HOOK_MARKER = "codex-control-plane-mcp-journal";
const LEGACY_MARKER = "codex_control_plane_mcp.hooks.codex_sqlite_journal";
const DEFAULT_CONFIG_NAME = "codex-control-plane-mcp-hooks.json";
const DEFAULT_MAX_TEXT_CHARS = 20_000;

interface HookPaths {
  codex_home?: string | null;
  hooks_json?: string | null;
  config_path?: string | null;
}

export function absolute_path(value: string): string {
  const path = resolve(value.replace(/^~(?=$|[/\\])/, () => homedir()));
  let ancestor = path;
  while (!existsSync(ancestor) && ancestor !== dirname(ancestor)) ancestor = dirname(ancestor);
  return join(realpathSync.native(ancestor), relative(ancestor, path));
}

function paths(options: HookPaths) {
  const home = absolute_path(options.codex_home || process.env.CODEX_HOME || DEFAULT_CODEX_HOME);
  return {
    hooksJson: absolute_path(options.hooks_json || join(home, "hooks.json")),
    configPath: absolute_path(options.config_path || join(home, DEFAULT_CONFIG_NAME)),
  };
}

function read_json(path?: string, editing = false): Payload {
  if (!path || !existsSync(path)) return {};
  try {
    const payload: unknown = JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, ""));
    if (isObject(payload)) return payload;
    if (editing) throw new Error("Expected a JSON object in " + path);
  } catch (error) {
    // Status and journal tolerate missing/broken config, but an install or
    // uninstall must not discard a user's unreadable hooks file.
    if (editing) throw error;
  }
  return {};
}

function write_json(path: string, data: Payload): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 2) + "\n", { mode: 0o600 });
}

function backup_file(path: string): string | null {
  if (!existsSync(path)) return null;
  const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");
  const prefix = path + ".codex-control-plane-backup-" + stamp;
  let backup = prefix;
  for (let i = 1; existsSync(backup); i++) backup = prefix + "-" + i;
  copyFileSync(path, backup);
  return backup;
}

function is_our_handler(handler: unknown): boolean {
  return isObject(handler) && [handler.command, handler.commandWindows].some(command =>
    typeof command === "string" && (command.includes(HOOK_MARKER) || command.includes(LEGACY_MARKER)));
}

function hook_handler(config: string): Payload {
  // Always use the installed module and this Node runtime. A hook may run
  // from an unrelated worktree without our package bin directory on PATH.
  const args = [process.execPath, import.meta.filename, HOOK_MARKER, "--config", config];
  const posix = (arg: string) => "'" + arg.replaceAll("'", "'\"'\"'") + "'";
  const powershell = (arg: string) => "'" + arg.replaceAll("'", "''") + "'";
  return {
    type: "command", command: args.map(posix).join(" "), commandWindows: "& " + args.map(powershell).join(" "),
    timeout: 30, statusMessage: "Recording Codex Control Plane MCP history",
  };
}

function event_handlers(groups: unknown): Payload[] {
  if (!Array.isArray(groups)) return [];
  return groups.flatMap(group => Array.isArray(group?.hooks) ? group.hooks.filter(is_our_handler) : []);
}

export function install_hooks(options: HookPaths & { state_db?: string | null; max_text_chars?: number } = {}): Payload {
  const { hooksJson, configPath } = paths(options);
  const stateDb = absolute_path(options.state_db || ServerConfig.load().state_db_path);
  const payload = read_json(hooksJson, true);
  const hooks = payload.hooks ??= {};
  if (!isObject(hooks)) throw new Error("Expected an object under hooks.");
  const changedEvents: string[] = [];
  const handler = hook_handler(configPath);
  for (const event of HOOK_EVENTS) {
    const groups = hooks[event] ??= [];
    if (!Array.isArray(groups)) throw new Error("Expected a list of hook groups for " + event);
    const installed = event_handlers(groups);
    if (installed.length) {
      // Upgrade legacy journal commands in place, retaining user matchers.
      if (installed.every(item => item.command === handler.command && item.commandWindows === handler.commandWindows)) continue;
      for (const item of installed) Object.assign(item, handler);
    } else {
      const group: Payload = { hooks: [handler] };
      if (event === "SessionStart") group.matcher = "startup|resume|clear|compact";
      if (event === "PreCompact" || event === "PostCompact") group.matcher = "manual|auto";
      groups.push(group);
    }
    changedEvents.push(event);
  }
  const changed = changedEvents.length > 0;
  const backupPath = changed ? backup_file(hooksJson) : null;
  write_json(configPath, {
    stateDb, maxTextChars: Math.max(1000, Math.trunc(options.max_text_chars ?? DEFAULT_MAX_TEXT_CHARS)),
    installedBy: "codex-control-plane-mcp", version: VERSION, installedAt: now_iso(),
  });
  if (changed) write_json(hooksJson, payload);
  return { ok: true, installed: true, changed, changedEvents, hooksJson, configPath, stateDb, backupPath };
}

export function uninstall_hooks(options: HookPaths = {}): Payload {
  const { hooksJson, configPath } = paths(options);
  const payload = read_json(hooksJson, true);
  const hooks = payload.hooks ??= {};
  if (!isObject(hooks)) throw new Error("Expected an object under hooks.");
  let removedHandlers = 0;
  for (const [event, groups] of Object.entries(hooks)) {
    if (!Array.isArray(groups)) continue;
    hooks[event] = groups.filter(group => {
      if (!Array.isArray(group?.hooks)) return true;
      const kept = group.hooks.filter((handler: unknown) => !is_our_handler(handler));
      if (kept.length === group.hooks.length) return true;
      removedHandlers += group.hooks.length - kept.length;
      group.hooks = kept;
      return kept.length > 0;
    });
    if (!hooks[event].length) delete hooks[event];
  }
  const backupPath = removedHandlers ? backup_file(hooksJson) : null;
  if (removedHandlers) write_json(hooksJson, payload);
  return { ok: true, installed: false, removedHandlers, hooksJson, configPath, backupPath };
}

export function hook_status(options: HookPaths = {}): Payload {
  const { hooksJson, configPath } = paths(options);
  const { hooks } = read_json(hooksJson);
  const events = Object.fromEntries(HOOK_EVENTS.map(event => [event, event_handlers(hooks?.[event]).length > 0]));
  const config = read_json(configPath);
  const stateDb = config.stateDb ? String(config.stateDb) : null;
  return {
    ok: true, installed: Object.values(events).every(Boolean), events, hooksJson, hooksJsonExists: existsSync(hooksJson),
    configPath, configExists: existsSync(configPath), stateDb, stateDbExists: !!stateDb && existsSync(stateDb),
  };
}

export function doctor_hooks(options: HookPaths & { state_db?: string | null } = {}): Payload {
  const status = hook_status(options);
  const state = options.state_db || status.stateDb;
  let dbWritable = false;
  let dbError = null;
  if (state) {
    try {
      const storage = new McpStorage(state);
      storage.connect();
      storage.close();
      dbWritable = true;
    } catch (error) { dbError = String(error); }
  }
  return { ...status, doctor: { dbWritable, dbError, allEventsInstalled: status.installed } };
}

function string(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function text_value(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(item => isObject(item) ? item.text || item.content : item)
    .filter(item => typeof item === "string" && item).join("\n");
}

function text_item(payload: Payload, event: string, limit: number) {
  let role = "assistant";
  let text_kind = "visible_agent_text";
  let keys = ["assistant_message", "agent_message", "message", "summary", "text"];
  if (event === "UserPromptSubmit") {
    role = "user";
    text_kind = "prompt";
    keys = ["prompt"];
  } else if (event === "Stop") {
    text_kind = "final_answer";
    keys = ["last_assistant_message"];
  } else if (event === "PreCompact" || event === "PostCompact") {
    role = "system";
    text_kind = "compact_summary";
    keys = ["summary", "message", "text"];
  }
  let text = "";
  for (const key of keys) {
    text = text_value(payload[key]);
    if (text) break;
  }
  if (!text || (event === "Stop" && !text.trim())) return null;
  text = redact_text(text, { embedded_keys: true });
  const chars = Array.from(text);
  if (chars.length > limit) {
    const marker = "\n[truncated by codex-control-plane-mcp hook history]";
    text = chars.slice(0, Math.max(0, limit - marker.length)).join("").trimEnd() + marker;
  }
  return { role, text_kind, text };
}

export function record_payload(payload: Payload, { state_db, max_text_chars = DEFAULT_MAX_TEXT_CHARS }: {
  state_db: string; max_text_chars?: number;
}): Payload {
  const event = string(payload.hook_event_name) || "unknown";
  if (!HOOK_EVENTS.includes(event)) {
    return { recorded: false, message: "Codex Control Plane hook history ignored event " + event + "." };
  }
  const session_id = string(payload.session_id);
  const thread_id = string(payload.thread_id) || session_id;
  if (!thread_id) return { recorded: false, message: "Codex Control Plane hook history skipped event without thread id." };
  const turn_id = string(payload.turn_id);
  const project_path = clean_windows_path(string(payload.cwd));
  const timestamp = [payload.timestamp, payload.created_at, payload.createdAt]
    .find(value => typeof value === "string" && value)?.replaceAll("Z", "+00:00") ?? now_iso();
  const item = text_item(payload, event, max_text_chars);
  const title = redact_text(string(payload.title), { embedded_keys: true }) || (item?.role === "user" ? item.text.trim().split(/[\r\n]/)[0] : "");
  const status = event === "Stop" ? (payload.error ? "failed" : "completed") : event === "SessionStart" ? "unknown" : "running";
  const storage = new McpStorage(state_db);
  try {
    return storage.transaction(() => {
      if (turn_id && !storage.upsert_hook_turn({
        turn_id, thread_id, project_path, status, started_at: timestamp, updated_at: timestamp,
        completed_at: event === "Stop" ? timestamp : null, model: string(payload.model),
        permission_mode: string(payload.permission_mode), last_error: redact_text(string(payload.error), { embedded_keys: true }),
        last_assistant_message: item?.role === "assistant" ? item.text : null,
      })) return { recorded: false, message: "Hook event did not match the recorded turn binding." };
      storage.upsert_hook_thread({
        thread_id, session_id, project_path, project_path_key: project_path ? path_key(project_path) : null,
        title: title ? Array.from(title).slice(0, 160).join("") : null, created_at: timestamp, updated_at: timestamp,
        transcript_path: string(payload.transcript_path).replace(/^\\\\\?\\/, ""), source: "hook_history",
      });
      let inserted = false;
      if (item) {
        const message_id = "hook_" + sha256([thread_id, turn_id, event, item.role, item.text_kind].join(":"));
        const event_hash = sha256(canonical_json({ thread_id, turn_id, event, ...item }));
        inserted = storage.record_hook_message({
          message_id, event_hash, thread_id, turn_id, project_path, ...item, created_at: timestamp, sequence: 1, hook_event_name: event,
        });
      }
      return { recorded: true, threadId: thread_id, turnId: turn_id, event, insertedMessages: Number(inserted) };
    });
  } finally { storage.close(); }
}

// Journal failures are informational only: they must never block the Codex turn.
function journal(args: string[]): number {
  let message;
  try {
    const { values } = parseArgs({ args, options: { config: { type: "string" }, "state-db": { type: "string" } } });
    const config = read_json(values.config || process.env.CODEX_CONTROL_PLANE_MCP_HOOK_CONFIG);
    const state_db = values["state-db"] || process.env.CODEX_MCP_STATE_DB || config.stateDb;
    if (!state_db) message = "Codex Control Plane hook history skipped: state DB is not configured.";
    else {
      const raw = readFileSync(0, "utf8").replace(/^\uFEFF/, "");
      const data: unknown = raw.trim() ? JSON.parse(raw) : {};
      const limit = Number(config.maxTextChars);
      const result = record_payload(isObject(data) ? data : {}, {
        state_db, max_text_chars: Number.isSafeInteger(limit) && limit > 0 ? limit : DEFAULT_MAX_TEXT_CHARS,
      });
      if (!result.recorded) message = result.message;
    }
  } catch (error) {
    message = "Codex Control Plane hook history failed: " + (error instanceof Error ? error.name : "Error");
  }
  if (message) console.log(JSON.stringify({ systemMessage: message }));
  return 0;
}

const usage = "Usage: codex-control-plane-mcp-hooks <install|uninstall|status|doctor> "
  + "[--codex-home DIR] [--hooks-json FILE] [--config FILE] [--state-db FILE] [--max-text-chars N]";

export function main(args = process.argv.slice(2)): number {
  if (args[0] === HOOK_MARKER) return journal(args.slice(1));
  if (args.includes("-h") || args.includes("--help")) { console.log(usage); return 0; }
  let options: HookPaths & { state_db?: string; max_text_chars: number };
  try {
    if (!["install", "uninstall", "status", "doctor"].includes(args[0])) throw new Error("Expected a hook command.");
    const { values } = parseArgs({ args: args.slice(1), options: {
      "codex-home": { type: "string" }, "hooks-json": { type: "string" }, config: { type: "string" },
      "state-db": { type: "string" }, "max-text-chars": { type: "string" },
    } });
    const max_text_chars = Number(values["max-text-chars"] ?? DEFAULT_MAX_TEXT_CHARS);
    if (!Number.isSafeInteger(max_text_chars)) throw new Error("Expected an integer for --max-text-chars.");
    options = {
      codex_home: values["codex-home"], hooks_json: values["hooks-json"], config_path: values.config,
      state_db: values["state-db"], max_text_chars,
    };
  } catch (error) {
    console.error(usage + "\n" + String(error));
    return 2;
  }
  let result;
  try {
    switch (args[0]) {
      case "install": result = install_hooks(options); break;
      case "uninstall": result = uninstall_hooks(options); break;
      case "doctor": result = doctor_hooks(options); break;
      default: result = hook_status(options);
    }
  } catch (error) {
    result = { ok: false, error: { type: error instanceof Error ? error.name : "Error", message: String(error) } };
  }
  console.log(JSON.stringify(result, null, 2));
  return result.ok ? 0 : 1;
}

if (import.meta.main && !print_version()) process.exitCode = main();
