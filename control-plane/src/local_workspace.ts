// Worktree-scoped local execution, independent of all remote MCP registries.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  ServerConfig, config_path, discover_codex_binary, is_absolute_path, is_path_under, normcase, project_id_for_path,
} from "./config.js";
import { invalid_argument } from "./errors.js";

function checkout_key(root: string, git_dir: string): string {
  // Preserve the existing queue key: HEAD, branch, index and mtimes can
  // change, but replacing the checkout or private Git dir revokes the grant.
  const digest = createHash("sha256").update(normcase(root));
  const marker = join(root, ".git");
  if (statSync(marker).isFile()) digest.update(readFileSync(marker));
  else git_dir = marker;
  for (const path of [root, git_dir]) {
    const info = statSync(path, { bigint: true });
    let birth = "";
    // The original stat tuple only included st_birthtime on these platforms.
    if (["darwin", "win32", "freebsd"].includes(process.platform)) {
      const seconds = Number(info.birthtimeNs / 1_000_000_000n) + Number(info.birthtimeNs % 1_000_000_000n) / 1e9;
      birth = Number.isInteger(seconds) ? seconds.toFixed(1) : String(seconds);
    }
    digest.update(`\0${info.dev}:${info.ino}:${birth}`);
  }
  return digest.digest("hex");
}

export class LocalWorktree {
  constructor(readonly root: string, readonly git_dir: string, readonly key: string) {}

  is_current(): boolean {
    try {
      return this.key === checkout_key(this.root, this.git_dir);
    } catch {
      return false;
    }
  }
}

export function current_worktree(): LocalWorktree {
  const cwd = realpathSync.native(process.cwd());
  // A parent Git process may have exported GIT_DIR, GIT_WORK_TREE or config
  // overrides. Never turn a command in one checkout into a grant for another.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)));
  const result = spawnSync("git", ["rev-parse", "--show-toplevel", "--absolute-git-dir"], {
    cwd, env, encoding: "utf8", timeout: 10_000, windowsHide: true,
  });
  const paths = result.stdout?.replace(/\r?\n$/, "").split(/\r?\n/);
  if (result.status !== 0 || paths?.length !== 2 || !paths.every(is_absolute_path)) {
    throw invalid_argument("Run local delegation inside a Git worktree.");
  }
  const [root, git_dir] = paths.map(path => realpathSync.native(path));
  if (!is_path_under(cwd, root) || !existsSync(join(root, ".git"))) {
    throw invalid_argument("Git did not identify the current workspace.");
  }
  return new LocalWorktree(root, git_dir, checkout_key(root, git_dir));
}

function absolute_env(name: string): string | null {
  const value = process.env[name];
  if (!value) return null;
  if (!is_absolute_path(value)) throw invalid_argument(`${name} must be an absolute path.`);
  return value;
}

function private_state_dir(checkout: LocalWorktree): string {
  const home = absolute_env("XDG_STATE_HOME") || join(homedir(), ".local", "state");
  let ancestor = join(home, "codex-workspace", checkout.key);
  // The queue may not exist yet. Resolve the deepest existing ancestor so
  // a symlink to the checkout cannot place private state under its root.
  const missing: string[] = [];
  while (!lstatSync(ancestor, { throwIfNoEntry: false }) && dirname(ancestor) !== ancestor) {
    missing.unshift(basename(ancestor));
    ancestor = dirname(ancestor);
  }
  const dir = join(realpathSync.native(ancestor), ...missing);
  if (is_path_under(dir, checkout.root)) {
    throw invalid_argument("Set XDG_STATE_HOME to an absolute directory outside the worktree.");
  }
  mkdirSync(dir, { mode: 0o700, recursive: true });
  return dir;
}

export function local_config({ execution_mode = "client" } = {}): ServerConfig {
  const checkout = current_worktree();
  const root = checkout.root;
  const state = private_state_dir(checkout);
  const home = absolute_env("CODEX_HOME") || join(homedir(), ".codex");
  // Deliberately skip ServerConfig.load: the remote config, permissions,
  // project roots and central worker database do not apply here.
  const config = new ServerConfig({
    projects_root: root,
    projects_registry_path: join(state, "projects.json"),
    kb_history_projects_root: join(state, "history"),
    codex_home: home,
    sessions_dir: config_path(home, "sessions"),
    archived_sessions_dir: config_path(home, "archived_sessions"),
    codex_state_db: config_path(home, "state_5.sqlite"),
    codex_logs_db: config_path(home, "logs_2.sqlite"),
    state_db_path: join(state, "operations.sqlite3"),
    codex_binary_path: absolute_env("CODEX_BINARY_PATH") || discover_codex_binary(),
    pi_binary_path: absolute_env("CODEX_MCP_PI_BINARY"),
    deepseek_summary_enabled: false,
    execution_mode,
  });
  config.bind_projects({ [project_id_for_path(root)]: root });
  config.local_worktree = checkout;
  return config;
}
