import { execFileSync } from "node:child_process";
import {
  appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, renameSync,
  statSync, symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { project_id_for_path } from "../src/config.js";
import { CodexMcpError } from "../src/errors.js";
import { current_worktree, local_config } from "../src/local_workspace.js";
import { remove_fixture } from "./service_fixture.js";

let home: string;
let repo: string;
let state: string;
let remote: string;

function git(...args: string[]) {
  execFileSync("git", args, { cwd: home });
}
function commit() {
  git("-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.org",
    "commit", "--allow-empty", "-qm", "fixture");
}
function linked_worktree() {
  commit();
  const linked = join(home, "linked");
  git("-C", repo, "worktree", "add", "--detach", "-q", linked);
  return linked;
}
function at(path: string) {
  vi.spyOn(process, "cwd").mockReturnValue(path);
}

beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "plane-worktree-")));
  repo = join(home, "repo with spaces");
  state = join(home, "state");
  remote = join(home, "remote");
  mkdirSync(remote);
  for (const key of Object.keys(process.env)) {
    if (/^(GIT_|CODEX_)/.test(key)) vi.stubEnv(key, undefined);
  }
  const settings = {
    HOME: home, USERPROFILE: home, XDG_STATE_HOME: state, CODEX_HOME: join(home, ".codex"),
    CODEX_PROJECTS_ROOT: remote, CODEX_ALLOWED_ROOTS: remote, CODEX_MCP_STATE_DB: join(remote, "central.sqlite"),
    CODEX_CONTROL_PLANE_MCP_CONFIG: join(remote, "not-a-config"), CODEX_WORKSPACE_BRIDGE_CONFIG: join(remote, "bridge"),
    CODEX_MCP_PERMISSION_MODE: "inherit", CODEX_MCP_DEFAULT_SANDBOX: "danger-full-access",
    CODEX_MCP_EXECUTION_MODE: "inline",
  };
  for (const [key, value] of Object.entries(settings)) vi.stubEnv(key, value);
  git("init", "-q", repo);
  at(repo);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  return remove_fixture(home);
});

describe("isolated local workspace", () => {
  it("binds only the current Git checkout, ignoring remote config and exported Git overrides", () => {
    const nested = join(repo, "nested");
    mkdirSync(nested);
    const linked = linked_worktree();
    at(linked);
    const other = local_config();
    at(repo);
    const initial = local_config();
    vi.stubEnv("GIT_DIR", join(linked, ".git"));
    vi.stubEnv("GIT_WORK_TREE", linked);
    vi.stubEnv("GIT_CONFIG_COUNT", "invalid");
    at(nested);
    const config = local_config();
    const key = config.local_worktree?.key;
    expect(key).toMatch(/^[a-f0-9]{64}$/);
    expect(config).toMatchObject({
      projects_root: repo, allowed_roots: [repo], bound_projects: { [project_id_for_path(repo)]: repo },
      bridge_project_ids: null, deepseek_summary_enabled: false, inherit_permissions: false,
      default_sandbox_policy: { type: "readOnly" }, execution_mode: "client",
      local_worktree: { root: repo, git_dir: join(repo, ".git") },
      state_db_path: join(state, "codex-workspace", key!, "operations.sqlite3"),
    });
    expect(config.local_worktree?.is_current()).toBe(true);
    expect(config.state_db_path).toBe(initial.state_db_path);
    expect(config.state_db_path).not.toBe(other.state_db_path);
    expect(readdirSync(remote)).toEqual([]);
    expect(readdirSync(repo).sort()).toEqual([".git", "nested"]);
    if (process.platform !== "win32") expect(statSync(dirname(config.state_db_path)).mode & 0o777).toBe(0o700);
  });

  it("honors explicit local runtime paths and worker mode", () => {
    vi.stubEnv("XDG_STATE_HOME", undefined);
    vi.stubEnv("CODEX_BINARY_PATH", join(home, "codex"));
    vi.stubEnv("CODEX_MCP_PI_BINARY", join(home, "pi"));
    const config = local_config({ execution_mode: "worker" });
    expect(config).toMatchObject({
      codex_binary_path: join(home, "codex"), pi_binary_path: join(home, "pi"), execution_mode: "worker",
      sessions_dir: join(home, ".codex", "sessions"), codex_state_db: join(home, ".codex", "state_5.sqlite"),
      state_db_path: join(home, ".local", "state", "codex-workspace", config.local_worktree!.key, "operations.sqlite3"),
    });
  });

  it("retains parent segments in local Codex paths for existing worker fingerprints", () => {
    const codex_home = [home, "alias", "..", "config"].join(sep);
    vi.stubEnv("CODEX_HOME", codex_home + sep);
    const config = local_config();
    expect(config.sessions_dir).toBe(codex_home + sep + "sessions");
    expect(config.codex_state_db).toBe(codex_home + sep + "state_5.sqlite");
  });

  it("refuses non-checkouts without creating state", () => {
    at(remote);
    expect(() => local_config()).toThrow(CodexMcpError);
    expect(existsSync(state)).toBe(false);
  });

  it.each(["XDG_STATE_HOME", "CODEX_HOME", "CODEX_BINARY_PATH", "CODEX_MCP_PI_BINARY"])(
    "rejects relative %s rather than resolving it in the checkout", name => {
      vi.stubEnv(name, "./relative");
      expect(() => local_config()).toThrow(`${name} must be an absolute path.`);
    },
  );

  it("refuses state inside the checkout, including a nonexistent leaf below a symlink", () => {
    const alias = join(home, "alias");
    symlinkSync(repo, alias, "junction");
    for (const path of [repo, join(alias, "missing")]) {
      vi.stubEnv("XDG_STATE_HOME", path);
      expect(() => local_config()).toThrow(/outside the worktree/);
    }
    expect(readdirSync(repo)).toEqual([".git"]);
  });

  it("keeps the same queue on commit and branch change, not on Git directory replacement", () => {
    const first = local_config();
    commit();
    git("-C", repo, "checkout", "-q", "-b", "new-branch");
    expect(local_config().state_db_path).toBe(first.state_db_path);
    expect(first.local_worktree?.is_current()).toBe(true);
    renameSync(join(repo, ".git"), join(home, "previous-git"));
    expect(first.local_worktree?.is_current()).toBe(false);
    git("init", "-q", repo);
    expect(first.local_worktree?.is_current()).toBe(false);
    expect(local_config().state_db_path).not.toBe(first.state_db_path);
  });

  it("invalidates a linked worktree if its redirection changes or it is replaced", () => {
    const linked = linked_worktree();
    at(linked);
    const initial = current_worktree();
    expect(initial.is_current()).toBe(true);
    appendFileSync(join(linked, ".git"), "\n");
    expect(initial.is_current()).toBe(false);
    renameSync(linked, join(home, "old-linked"));
    git("init", "-q", linked);
    expect(current_worktree().key).not.toBe(initial.key);
    expect(initial.is_current()).toBe(false);
  });
});
