import { createHash } from "node:crypto";
import {
  accessSync, constants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, normalize, parse, relative, sep, win32 } from "node:path";
import { isObject, sha256, type Payload } from "./common.js";
import type { LocalWorktree } from "./local_workspace.js";

// Durable worker identities use the spelling produced by pathlib.Path, not
// realpath or path.normalize: a symlink followed by ".." must stay distinct.
// Only append fixed names here; never use this to match incoming grants.
export function config_path(value: string, ...names: string[]): string {
  const windows = process.platform === "win32";
  const separator = windows ? "\\" : "/";
  let text = windows ? value.replaceAll("/", "\\") : value;
  if (names.length) {
    if (text && !text.endsWith(separator) && !(windows && /^[a-z]:$/i.test(text))) text += separator;
    text += names.join(separator);
  }
  let root: string;
  if (windows && text.startsWith("\\\\")) {
    // The server and share (including the extended UNC prefix) form a
    // single anchor. Even a bare share root has a trailing separator.
    const parts = text.split("\\");
    const count = text.slice(0, 8).toUpperCase() === "\\\\?\\UNC\\" ? 6 : 4;
    root = parts.slice(0, count).join("\\");
    const share = count === 6 || (parts[2] !== "?" && parts[2] !== ".");
    if (parts.length > count || (parts.length === count && parts.at(-1) && share)) root += "\\";
  } else if (windows) {
    root = win32.parse(text).root;
  } else {
    root = /^\/\/(?!\/)/.test(text) ? "//" : text.startsWith("/") ? "/" : "";
  }
  const parts = text.slice(root.length).split(separator).filter(part => part && part !== ".");
  // Don't turn a relative ".\C:\..." component into a drive-qualified path.
  if (windows && !root && parts[0]?.[1] === ":") parts.unshift(".");
  return root + parts.join(separator) || ".";
}

export const DEFAULT_CODEX_HOME = process.env.CODEX_HOME || join(homedir(), ".codex");
export const SANDBOX_MODES = ["read-only", "workspace-write", "danger-full-access"];
export const APPROVAL_POLICIES = ["never", "on-request", "on-failure", "untrusted"];
const DEFAULT_PROJECTS_ROOT = process.env.CODEX_PROJECTS_ROOT || process.cwd();
const DEFAULT_PROJECTS_REGISTRY = join(DEFAULT_PROJECTS_ROOT, "projects.json");
const DEFAULT_KB_HISTORY_PROJECTS_ROOT = join(DEFAULT_PROJECTS_ROOT, "_kb_history", "projects");
const DEFAULT_DEEPSEEK_ENV = process.env.DEEPSEEK_ENV_PATH || join(process.cwd(), ".env");
const DEFAULT_LOCAL_CODEX_BIN = join(
  process.env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "OpenAI", "Codex", "bin",
);
const DEFAULT_REAL_CODEX = join(DEFAULT_LOCAL_CODEX_BIN, "codex.exe");
const DEFAULT_SANDBOX_CODEX = join(DEFAULT_CODEX_HOME, ".sandbox-bin", "codex.exe");

type ServerOptions = Partial<Omit<ServerConfig,
  "bind_projects" | "bound_projects" | "bound_project_root" | "local_worktree" | "bridge_project_ids">>;

export class ServerConfig {
  codex_home = DEFAULT_CODEX_HOME;
  sessions_dir = config_path(DEFAULT_CODEX_HOME, "sessions");
  archived_sessions_dir = config_path(DEFAULT_CODEX_HOME, "archived_sessions");
  codex_state_db = config_path(DEFAULT_CODEX_HOME, "state_5.sqlite");
  codex_logs_db = config_path(DEFAULT_CODEX_HOME, "logs_2.sqlite");
  projects_root = DEFAULT_PROJECTS_ROOT;
  projects_registry_path = DEFAULT_PROJECTS_REGISTRY;
  kb_history_projects_root = DEFAULT_KB_HISTORY_PROJECTS_ROOT;
  codex_binary_path = DEFAULT_REAL_CODEX;
  state_db_path = join("state", "codex-mcp-state.sqlite3");
  allowed_roots = [DEFAULT_PROJECTS_ROOT];
  inherit_permissions = true;
  allowed_sandboxes: string[] | null = null;
  allowed_approval_policies: string[] | null = null;
  default_approval_policy = "on-request";
  default_sandbox_policy: Payload = { type: "readOnly" };
  default_model = "gpt-5.5";
  default_effort = "xhigh";
  default_summary = "auto";
  approval_response_timeout_seconds = 900;
  deepseek_env_path = DEFAULT_DEEPSEEK_ENV;
  deepseek_summary_enabled = true;
  deepseek_max_input_chars_per_chunk = 60_000;
  deepseek_recent_messages_limit = 60;
  deepseek_small_history_message_limit = 5;
  deepseek_small_history_chars = 4_000;
  deepseek_max_summary_tokens = 2_000;
  deepseek_temperature = 0.1;
  deepseek_summary_timeout_cap_seconds = 45;
  deepseek_summary_max_retries_cap = 1;
  rolling_summary_enabled = true;
  default_tail_max_messages = 80;
  default_tail_max_chars = 30_000;
  hook_history_enabled = true;
  hook_history_max_text_chars = 20_000;
  max_image_input_items = 10;
  max_image_input_bytes = 20_000_000;
  turn_stall_timeout_seconds = 900;
  stalled_turn_action = "diagnose_only"; // v1 diagnostic echo, never execution authority
  execution_mode = "inline";
  max_active_turns_global = 4;
  max_active_turns_per_project = 3;
  max_active_turns_per_agent = 3;
  max_active_turns_per_thread = 1;
  max_active_write_turns_per_project = 1;
  max_app_server_pending_requests = 8;
  pi_binary_path: string | null = null;
  bound_projects: Record<string, string> | null = null;
  private bound_root_ids = new Map<string, string>();
  local_worktree: LocalWorktree | null = null;
  bridge_project_ids: Record<string, string> | null = null;

  constructor(options: ServerOptions = {}) {
    Object.assign(this, options);
  }

  // Replace discovery, even for an empty map. Never partially install grants.
  bind_projects(projects: Record<string, string> | Map<string, string>): void {
    const bound: Record<string, string> = Object.create(null);
    const identities = new Map<string, string>();
    const seen = new Set<string>();
    const allowed: string[] = [];
    for (const [id, root] of projects instanceof Map ? projects : Object.entries(projects)) {
      if (!id || id !== id.trim()) throw new Error("Project IDs must be nonempty without surrounding whitespace.");
      const identity = is_absolute_path(root) && directory_id(root, true);
      if (!identity) {
        throw new Error(`Expected an absolute existing directory for ${id}.`);
      }
      const canonical = canonical_existing_path(root);
      if (directory_id(canonical) !== identity || seen.has(normcase(canonical))) {
        throw new Error(`Invalid or duplicate project root for ${id}.`);
      }
      if (is_absolute_path(id) && !matches_project_root(id, canonical)) {
        throw new Error("An absolute project reference must identify its own root.");
      }
      seen.add(normcase(canonical));
      bound[id] = canonical;
      identities.set(id, identity);
      allowed.push(canonical);
    }
    this.bound_projects = bound;
    this.bound_root_ids = identities;
    this.allowed_roots = allowed;
  }

  // Revalidate both the route to the root and the directory granted at bind
  // time. A replacement at the very same path is not the original grant.
  bound_project_root(id: string): string | null {
    const root = this.bound_projects?.[id];
    const identity = this.bound_root_ids.get(id);
    if (!root || !identity || directory_id(root) !== identity
      || (is_absolute_path(id) && !matches_project_root(id, root))
      || !matches_project_root(root, canonical_existing_path(root))) return null;
    return root;
  }

  static load(base_dir = process.cwd()): ServerConfig {
    const env = process.env;
    const bridge = env.CODEX_WORKSPACE_BRIDGE_CONFIG;
    const file = env.CODEX_CONTROL_PLANE_MCP_CONFIG;
    if (bridge !== undefined) {
      for (const key of ["CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_STATE_DB", "CODEX_HOME"]) {
        const value = env[key];
        if (value !== undefined && !is_absolute_path(value)) throw new Error(key + " must be absolute when using Bridge.");
      }
    }
    let payload: Payload = {};
    if (file) {
      const data: unknown = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
      if (!isObject(data)) throw new Error("Expected a control-plane configuration object.");
      payload = data;
    }

    const home = env.CODEX_HOME || payload.codex_home || DEFAULT_CODEX_HOME;
    const root = env.CODEX_PROJECTS_ROOT || payload.projects_root || base_dir;
    const state = env.CODEX_MCP_STATE_DB || payload.state_db_path;
    if (bridge !== undefined && state !== undefined && (typeof state !== "string" || !is_absolute_path(state))) {
      throw new Error("Bridge requires an absolute control-plane state database path.");
    }
    const allowed = env.CODEX_ALLOWED_ROOTS || payload.allowed_roots;
    const sandbox = env.CODEX_MCP_DEFAULT_SANDBOX || env.CODEX_MCP_DEFAULT_SANDBOX_POLICY || payload.default_sandbox_policy;
    const approval = env.CODEX_MCP_DEFAULT_APPROVAL_POLICY || payload.default_approval_policy;
    // Keep explicitly configured installations on their existing defaults.
    const mode = choice(env.CODEX_MCP_PERMISSION_MODE ?? (sandbox || approval ? "configured" : "inherit"),
      ["inherit", "configured"], "permission mode");
    const config = new ServerConfig({
      codex_home: home,
      sessions_dir: payload.sessions_dir || config_path(home, "sessions"),
      archived_sessions_dir: payload.archived_sessions_dir || config_path(home, "archived_sessions"),
      codex_state_db: payload.codex_state_db || config_path(home, "state_5.sqlite"),
      codex_logs_db: payload.codex_logs_db || config_path(home, "logs_2.sqlite"),
      projects_root: root,
      projects_registry_path: env.CODEX_PROJECTS_REGISTRY || payload.projects_registry_path || join(root, "projects.json"),
      kb_history_projects_root: env.CODEX_KB_HISTORY_PROJECTS_ROOT || payload.kb_history_projects_root
        || join(root, "_kb_history", "projects"),
      codex_binary_path: discover_codex_binary(payload),
      pi_binary_path: env.CODEX_MCP_PI_BINARY || payload.pi_binary_path || null,
      state_db_path: state ? config_path(state) : config_path(base_dir, "state", "codex-mcp-state.sqlite3"),
      allowed_roots: typeof allowed === "string" ? allowed.split(";").filter(item => item.trim())
        : Array.isArray(allowed) ? allowed.map(String) : [root],
      inherit_permissions: mode === "inherit",
      default_sandbox_policy: sandbox_policy(sandbox),
      allowed_sandboxes: permission_list(env.CODEX_MCP_ALLOWED_SANDBOXES, payload.allowed_sandboxes, SANDBOX_MODES, "sandbox"),
      allowed_approval_policies: permission_list(env.CODEX_MCP_ALLOWED_APPROVAL_POLICIES,
        payload.allowed_approval_policies, APPROVAL_POLICIES, "approval policy"),
      deepseek_env_path: env.DEEPSEEK_ENV_PATH || payload.deepseek_env_path || DEFAULT_DEEPSEEK_ENV,
    });
    config.default_approval_policy = choice(approval || config.default_approval_policy, APPROVAL_POLICIES, "default approval policy");
    config.default_model = String(env.CODEX_MCP_DEFAULT_MODEL || payload.default_model || config.default_model);
    config.default_effort = String(env.CODEX_MCP_DEFAULT_EFFORT || payload.default_effort || config.default_effort);
    config.default_summary = String(payload.default_summary || config.default_summary);
    config.stalled_turn_action = choice(
      env.CODEX_MCP_STALLED_TURN_ACTION || payload.stalled_turn_action || config.stalled_turn_action,
      ["diagnose_only", "interrupt"], "stalled turn action",
    );
    if (config.stalled_turn_action === "interrupt") {
      process.emitWarning("Stalled turns are diagnose_only. Remove the legacy interrupt setting; no automatic interrupt will be sent.");
    }
    config.execution_mode = choice(
      String(env.CODEX_MCP_EXECUTION_MODE || payload.execution_mode || config.execution_mode).toLowerCase(),
      ["inline", "client", "worker", "observe"], "execution mode",
    );
    for (const key of [
      "approval_response_timeout_seconds", "deepseek_max_input_chars_per_chunk", "deepseek_recent_messages_limit",
      "deepseek_small_history_message_limit", "deepseek_small_history_chars", "deepseek_max_summary_tokens",
      "deepseek_summary_timeout_cap_seconds", "deepseek_summary_max_retries_cap", "default_tail_max_messages",
      "default_tail_max_chars", "hook_history_max_text_chars", "max_image_input_items", "max_image_input_bytes",
      "turn_stall_timeout_seconds", "max_active_turns_global", "max_active_turns_per_project",
      "max_active_turns_per_agent", "max_active_turns_per_thread", "max_active_write_turns_per_project",
      "max_app_server_pending_requests",
    ] as const) {
      const text = String(env[env_key(key)] || payload[key]).trim();
      if (/^[+]?\d(?:_?\d)*$/.test(text)) {
        const n = Number(text.replaceAll("_", ""));
        if (Number.isSafeInteger(n) && n > 0) config[key] = n;
      }
    }
    for (const key of [
      "deepseek_summary_enabled", "rolling_summary_enabled", "hook_history_enabled",
    ] as const) {
      const value = env[env_key(key)] ?? (Object.hasOwn(payload, key) ? payload[key] : config[key]);
      config[key] = ["1", "true", "yes", "on"].includes(String(value).trim().toLowerCase());
    }
    const temperature = String(env.DEEPSEEK_TEMPERATURE || payload.deepseek_temperature).trim();
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(temperature)) {
      const n = Number(temperature);
      if (Number.isFinite(n) && n >= 0) config.deepseek_temperature = n;
    }
    if (bridge !== undefined) config.bind_bridge(bridge, state);
    return config;
  }

  private bind_bridge(path: string, state: string | undefined): void {
    if (!is_absolute_path(path)) throw new Error("CODEX_WORKSPACE_BRIDGE_CONFIG must be absolute.");
    for (const location of [this.codex_home, this.sessions_dir, this.archived_sessions_dir, this.codex_state_db, this.codex_logs_db]) {
      if (!is_absolute_path(location)) throw new Error("Bridge requires absolute Codex home and state paths.");
    }
    const { projects, ids } = bridge_grants(JSON.parse(readFileSync(path, "utf8")), path);
    this.bind_projects(projects);
    this.bridge_project_ids = ids;

    // The worker and its stdio clients may start in different directories.
    if (state === undefined) {
      const id = sha256(normcase(realpathSync.native(path)));
      const dir = join(homedir(), ".local", "state", "codex-workspace", "bridge", id);
      mkdirSync(dir, { mode: 0o700, recursive: true });
      this.state_db_path = join(dir, "operations.sqlite3");
    }
    this.projects_root = dirname(this.state_db_path);
    this.projects_registry_path = join(this.projects_root, "projects.json");
    this.kb_history_projects_root = join(this.projects_root, "history");
  }
}

// Bridge owns the full schema. Only runner membership and write-enabled roots
// confer authority; neither the ambient registry nor an unrelated repo does.
function bridge_grants(document: unknown, path: string) {
  if (!isObject(document) || !Array.isArray(document.repos)) throw new Error("Bridge config requires a repos array.");
  const runner = document.delegation_runner;
  if (!isObject(runner) || runner.enabled !== true) throw new Error("Enable delegation_runner in the Bridge config first.");
  if (runner.provider !== undefined && !["codex_app_server", "pi_rpc"].includes(runner.provider)) {
    throw new Error("Unsupported Bridge runner provider.");
  }
  const members = runner.repos;
  if (!Array.isArray(members) || !members.length
    || !members.every(id => typeof id === "string" && id && Array.from(id).length <= 200)
    || new Set(members).size !== members.length) {
    throw new Error("Bridge runner requires a nonempty list of unique repository IDs.");
  }

  const repos = new Map<string, Payload>();
  const roots = new Set<string>();
  // Bridge replaces the selected directory entry during updates, so check
  // both the config target and its containing directory, including symlinks.
  const locations = [path, realpathSync.native(path), realpathSync.native(dirname(path))];
  for (const repo of document.repos) {
    if (!isObject(repo) || typeof repo.root !== "string") throw new Error("Each Bridge repository requires an absolute root.");
    const id = repo.repo_id;
    if (typeof id !== "string" || !id || id !== id.trim() || /[\0\r\n]/.test(id) || repos.has(id)) {
      throw new Error("Bridge repository IDs must be nonempty and unique.");
    }
    if (!is_absolute_path(repo.root) || !is_directory(repo.root)) throw new Error("Bridge roots must be absolute directories.");
    const canonical = normcase(realpathSync.native(repo.root));
    if (locations.some(location => within(normcase(location), canonical))) {
      throw new Error("The Bridge config must be outside all exposed repositories.");
    }
    if (roots.has(canonical)) throw new Error("Bridge repository roots must be unique.");
    roots.add(canonical);
    repos.set(id, repo);
  }

  const ids: Record<string, string> = Object.create(null);
  const projects = new Map<string, string>();
  // UTF-8 byte order matches the original code-point sort, including non-BMP
  // IDs. The ordered roots are part of the persisted worker fingerprint.
  for (const id of members.toSorted((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))) {
    const repo = repos.get(id);
    if (!repo || !isObject(repo.writes) || repo.writes.enabled !== true) {
      throw new Error("Every Bridge runner repository must be registered with writes enabled.");
    }
    const value = Object.hasOwn(repo, "pi_project_id") ? repo.pi_project_id : id;
    if (typeof value !== "string" || /[\0\r\n]/.test(value)) throw new Error("Invalid Bridge project ID.");
    const project = value.trim();
    if (!project || Array.from(project).length > 1024 || projects.has(project)) {
      throw new Error("Bridge runner project IDs must be nonempty and unique.");
    }
    ids[id] = project;
    projects.set(project, repo.root);
  }
  return { ids, projects };
}

function env_key(key: string): string {
  return /^(deepseek|rolling)_/.test(key) ? key.toUpperCase() : "CODEX_MCP_" + key.replace(/^default_/, "").toUpperCase();
}

function choice(value: unknown, allowed: string[], label: string): string {
  const selected = String(value).trim();
  if (!allowed.includes(selected)) throw new Error(`Unsupported ${label}: ${selected}`);
  return selected;
}

function permission_list(env: string | undefined, configured: unknown, allowed: string[], label: string): string[] | null {
  const values = env === undefined ? configured : env.split(",");
  if (values === undefined) return null; // Defer to native Codex policy.
  if (!Array.isArray(values) || !values.length || !values.every(value => typeof value === "string")) {
    throw new Error(`Expected a nonempty ${label} allowlist.`);
  }
  return [...new Set(values.map(value => choice(value, allowed, label)))].sort();
}

function sandbox_policy(value: unknown): { type: string } {
  if (value == null || value === "") return { type: "readOnly" };
  if (!isObject(value)) {
    const text = String(value).trim();
    if (text.startsWith("{")) {
      try {
        value = JSON.parse(text);
      } catch {
        throw new Error(`Unsupported default sandbox policy JSON: ${text}`);
      }
    } else {
      value = { type: text };
    }
  }
  const type = isObject(value) ? String(value.type || "").trim() : "";
  for (const policy of ["readOnly", "workspaceWrite", "dangerFullAccess"]) {
    const compact = type.replace(/[-_]/g, "");
    if (compact === policy || compact === policy.toLowerCase()) return { type: policy };
  }
  throw new Error(`Unsupported default sandbox policy: ${type}`);
}

export function clean_windows_path(value: string | null | undefined): string {
  const text = value?.trim() ?? "";
  if (text.startsWith("\\\\?\\UNC\\")) return "\\\\" + text.slice(8);
  return text.startsWith("\\\\?\\") ? text.slice(4) : text;
}

export function normcase(path: string): string {
  return process.platform === "win32" ? path.replaceAll("/", "\\").toLowerCase() : path;
}

export function is_absolute_path(path: string): boolean {
  // A rooted Windows path without a drive still depends on the caller's cwd.
  return isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);
}

export function is_directory(path: string): boolean {
  return statSync(path, { throwIfNoEntry: false })?.isDirectory() === true;
}

function directory_id(path: string, follow = false): string | undefined {
  try {
    const info = (follow ? statSync : lstatSync)(path, { bigint: true });
    if (info.isDirectory()) return `${info.dev}:${info.ino}:${info.birthtimeNs}`;
  } catch { /* Missing or inaccessible directories cannot confer authority. */ }
}

// Windows 8.3 names are alternate spellings of the same directory.
// Compare differing components without following links: realpath alone would
// also admit junctions (including a junction in a parent) and child/.. paths.
export function matches_project_root(path: string, root: string): boolean {
  if (path === root) return true;
  if (process.platform !== "win32" || !is_absolute_path(path)) return false;
  const candidate = path.replaceAll("/", "\\");
  root = root.replaceAll("/", "\\");
  const anchor = parse(candidate).root;
  const base = parse(root).root;
  if (normcase(anchor) !== normcase(base)) return false;
  const parts = candidate.slice(anchor.length).split(sep);
  const expected = root.slice(base.length).split(sep);
  if (parts.length !== expected.length) return false;
  for (const [index, part] of parts.entries()) {
    if (part === expected[index]) continue;
    if (!part || /[. ]$/.test(part)) return false;
    const id = directory_id(anchor + parts.slice(0, index + 1).join(sep));
    if (!id || id !== directory_id(base + expected.slice(0, index + 1).join(sep))) return false;
  }
  return true;
}

// A new queue or project may not exist yet. Only append genuinely missing
// components: a dangling link is an existing entry, not a missing directory.
function resolve_path(text: string): string {
  try {
    return realpathSync.native(text);
  } catch (error) {
    if (!isObject(error) || error.code !== "ENOENT" || !is_absolute_path(text)) throw error;
  }
  let ancestor = config_path(text);
  const missing: string[] = [];
  while (!lstatSync(ancestor, { throwIfNoEntry: false })) {
    const parent = dirname(ancestor);
    const name = basename(ancestor);
    if (parent === ancestor || name === "..") return "";
    missing.push(name);
    ancestor = parent;
  }
  // Windows can report a missing path rather than ENOTDIR below a file.
  return is_directory(ancestor) ? join(realpathSync.native(ancestor), ...missing.reverse()) : "";
}

export function canonical_existing_path(value: string | null | undefined): string {
  const text = clean_windows_path(value);
  if (!text || text.includes("\0")) return "";
  try {
    return resolve_path(text);
  } catch (error) {
    if (isObject(error) && error.syscall) return "";
    throw error;
  }
}

export function path_key(value: string | null | undefined): string {
  let path = canonical_existing_path(value);
  // Relative resource names also have durable keys, but are never grants.
  if (!path) {
    path = clean_windows_path(value);
    if (!path || isAbsolute(path)) return "";
  }
  const key = normcase(normalize(path));
  return key.endsWith(sep) && key !== parse(key).root ? key.slice(0, -1) : key;
}

function within(path: string, root: string): boolean {
  if (!is_absolute_path(path) || !is_absolute_path(root)) return false;
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function is_path_under(path: string, root: string): boolean {
  return within(path_key(path), path_key(root));
}

export function is_allowed_path(path: string, allowed_roots: string[]): boolean {
  const key = path_key(path);
  return allowed_roots.some(root => within(key, path_key(root)));
}

// UUIDv5 in the original namespace so existing catalogs and local queues keep
// their project identities. This is a stable identifier, not a credential.
const PROJECT_NAMESPACE = Buffer.from("1bd703e586a25ccabb66d1d4fadd72f0", "hex");
export function project_id_for_path(path: string): string {
  const bytes = createHash("sha1").update(PROJECT_NAMESPACE).update(path_key(path)).digest();
  bytes[6] = (bytes[6] & 0x0f) | 0x50;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = bytes.toString("hex", 0, 16);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-");
}

function desktop_codex_candidates(): string[] {
  try {
    const files = readdirSync(DEFAULT_LOCAL_CODEX_BIN)
      .map(dir => join(DEFAULT_LOCAL_CODEX_BIN, dir, "codex.exe"))
      .filter(file => existsSync(file))
      .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
    if (existsSync(DEFAULT_REAL_CODEX)) files.push(DEFAULT_REAL_CODEX);
    return files;
  } catch {
    return [];
  }
}

function which(name: string): string | undefined {
  // npm installs a POSIX shell script alongside the Windows .cmd and .ps1
  // launchers. X_OK alone cannot tell which one spawn() can execute.
  const extensions = process.platform === "win32" && !name.endsWith(".exe")
    ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(ext => /^\.(com|exe|bat|cmd)$/i.test(ext))
    : [""];
  for (const dir of (process.env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const file = join(dir, name + ext);
      try {
        accessSync(file, constants.X_OK);
        if (statSync(file).isFile()) return file;
      } catch { /* Continue searching PATH. */ }
    }
  }
}

export function discover_codex_binary(payload: Payload = {}): string {
  const configured = process.env.CODEX_BINARY_PATH || payload.codex_binary_path;
  if (configured && existsSync(configured)) return configured;
  const desktop = desktop_codex_candidates()[0];
  if (desktop) return desktop;
  const from_path = which("codex.exe") || which("codex");
  if (from_path) return from_path;
  // The executable itself can be accessible even when the bin directory cannot be listed.
  if (existsSync(DEFAULT_REAL_CODEX)) return DEFAULT_REAL_CODEX;
  if (existsSync(DEFAULT_SANDBOX_CODEX)) return DEFAULT_SANDBOX_CODEX;
  return configured || DEFAULT_REAL_CODEX;
}
