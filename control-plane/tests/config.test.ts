import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { sha256, type Payload } from "../src/common.js";
import {
  ServerConfig, canonical_existing_path, clean_windows_path, discover_codex_binary, is_allowed_path, is_path_under,
  normcase, path_key, project_id_for_path,
} from "../src/config.js";

let home: string;
beforeEach(() => {
  home = realpathSync.native(mkdtempSync(join(tmpdir(), "plane-config-")));
  for (const key of Object.keys(process.env)) {
    if (/^(CODEX_|DEEPSEEK_|ROLLING_SUMMARY_)/.test(key)) vi.stubEnv(key, undefined);
  }
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CODEX_HOME", join(home, ".codex"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

function runtime(payload: Payload) {
  const path = join(home, "runtime.json");
  writeFileSync(path, "\uFEFF" + JSON.stringify(payload));
  vi.stubEnv("CODEX_CONTROL_PLANE_MCP_CONFIG", path);
}

describe("configuration", () => {
  it("scopes defaults to the base directory without inheriting permissions", () => {
    expect(ServerConfig.load(home)).toMatchObject({
      projects_root: home, projects_registry_path: join(home, "projects.json"),
      kb_history_projects_root: join(home, "_kb_history", "projects"), allowed_roots: [home],
      state_db_path: join(home, "state", "codex-mcp-state.sqlite3"), sessions_dir: join(home, ".codex", "sessions"),
      default_approval_policy: "on-request", default_sandbox_policy: { type: "readOnly" }, inherit_permissions: false,
      default_model: "gpt-5.5", default_effort: "xhigh", default_summary: "auto", execution_mode: "inline",
      bound_projects: null, bridge_project_ids: null, pi_binary_path: null, local_worktree: null,
    });
    const a = new ServerConfig();
    const b = new ServerConfig();
    a.default_sandbox_policy.type = "dangerFullAccess";
    a.allowed_roots.length = 0;
    expect(b.default_sandbox_policy.type).toBe("readOnly");
    expect(b.allowed_roots).toHaveLength(1);
  });

  it("applies env precedence, parses runtime options, and ignores unauthorized config fields", () => {
    runtime({
      projects_root: join(home, "public"), allowed_roots: ["ignored"],
      default_model: "configured", default_summary: "detailed", default_effort: "low",
      default_sandbox_policy: { type: "dangerFullAccess" }, default_approval_policy: "never",
      inherit_permissions: true, bound_projects: { other: home },
      deepseek_summary_enabled: true, deepseek_summary_required: true, deepseek_temperature: 0,
      hook_history_max_text_chars: 0, deepseek_max_summary_tokens: 800, max_image_input_items: 1,
      max_active_turns_per_project: 7, start_app_server_for_read_tools: true,
    });
    const env = {
      CODEX_ALLOWED_ROOTS: "one; ;two;", CODEX_MCP_DEFAULT_MODEL: "override", CODEX_MCP_DEFAULT_APPROVAL_POLICY: "untrusted",
      CODEX_MCP_DEFAULT_SANDBOX: "workspace-write", CODEX_MCP_DEFAULT_SANDBOX_POLICY: "readOnly",
      CODEX_MCP_EXECUTION_MODE: " WORKER ", CODEX_MCP_STALLED_TURN_ACTION: "interrupt",
      CODEX_MCP_MAX_IMAGE_INPUT_ITEMS: "6", CODEX_MCP_TAIL_MAX_MESSAGES: "12",
      DEEPSEEK_SUMMARY_ENABLED: "", DEEPSEEK_MAX_SUMMARY_TOKENS: "-10", CODEX_MCP_TURN_STALL_TIMEOUT_SECONDS: "NaN",
      CODEX_MCP_HOOK_HISTORY_ENABLED: "0", ROLLING_SUMMARY_ENABLED: " YES ", CODEX_MCP_MAX_ACTIVE_TURNS_GLOBAL: "2.5",
      CODEX_MCP_PI_BINARY: join(home, "pi"),
    };
    for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
    expect(ServerConfig.load(home)).toMatchObject({
      projects_root: join(home, "public"), allowed_roots: ["one", "two"], default_model: "override",
      default_summary: "detailed", default_effort: "low", default_sandbox_policy: { type: "workspaceWrite" },
      default_approval_policy: "untrusted", inherit_permissions: false, bound_projects: null,
      deepseek_summary_enabled: false, deepseek_summary_required: true, deepseek_temperature: 0,
      deepseek_max_summary_tokens: 2000, hook_history_enabled: false, hook_history_max_text_chars: 20_000,
      max_image_input_items: 6, max_active_turns_per_project: 7, max_active_turns_global: 4, default_tail_max_messages: 12,
      rolling_summary_enabled: true, start_app_server_for_read_tools: true, execution_mode: "worker",
      stalled_turn_action: "interrupt", turn_stall_timeout_seconds: 900, pi_binary_path: join(home, "pi"),
    });
    vi.stubEnv("CODEX_MCP_PERMISSION_MODE", "inherit");
    expect(ServerConfig.load().inherit_permissions).toBe(true);
  });

  it.each([
    ["read_only", "readOnly"], ["workspaceWrite", "workspaceWrite"], ["danger-full-access", "dangerFullAccess"],
    ['{"type":"read-only","writableRoots":["other"]}', "readOnly"],
  ])("normalizes the default sandbox %s without copying extra fields", (raw, type) => {
    vi.stubEnv("CODEX_MCP_DEFAULT_SANDBOX_POLICY", raw);
    expect(ServerConfig.load().default_sandbox_policy).toEqual({ type });
  });

  it.each([
    ["CODEX_MCP_DEFAULT_SANDBOX", "unknown"], ["CODEX_MCP_DEFAULT_SANDBOX_POLICY", "{bad"],
    ["CODEX_MCP_DEFAULT_APPROVAL_POLICY", "auto"], ["CODEX_MCP_EXECUTION_MODE", "standalone"],
    ["CODEX_MCP_STALLED_TURN_ACTION", "restart"],
  ])("rejects unsupported %s", (key, value) => {
    vi.stubEnv(key, value);
    expect(() => ServerConfig.load()).toThrow(/Unsupported/);
  });

  it("prefers an existing configured binary and discovers executable alternatives", () => {
    const configured = join(home, "explicit");
    const path = join(home, "codex.exe");
    writeFileSync(configured, "");
    writeFileSync(path, "");
    chmodSync(path, 0o700);
    vi.stubEnv("PATH", home);
    expect(discover_codex_binary({ codex_binary_path: configured })).toBe(configured);
    vi.stubEnv("CODEX_BINARY_PATH", path);
    expect(discover_codex_binary({ codex_binary_path: configured })).toBe(path);
    if (process.platform !== "win32") {
      vi.stubEnv("CODEX_BINARY_PATH", join(home, "missing"));
      expect(discover_codex_binary()).toBe(path);
    }
  });

  it("chooses the Windows npm command shim, not its POSIX or PowerShell sibling", () => {
    for (const suffix of ["", ".ps1", ".cmd"]) {
      writeFileSync(join(home, "codex" + suffix), "", { mode: 0o700 });
    }
    vi.stubEnv("PATH", home);
    vi.stubEnv("PATHEXT", ".ps1;.exe;.cmd");
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    try {
      expect(discover_codex_binary()).toBe(join(home, "codex.cmd"));
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("canonical project identity", () => {
  it("preserves persisted UUIDv5 IDs and path component boundaries", () => {
    expect(project_id_for_path("example-test")).toBe("f45771f5-648e-541a-b455-b629a18adff1");
    expect(project_id_for_path("кириллица")).toBe("73d2401b-2b93-5555-801d-98e40dfe4da1");
    expect(clean_windows_path(null)).toBe("");
    expect(clean_windows_path(String.raw` \\?\C:\repo `)).toBe(String.raw`C:\repo`);
    expect(clean_windows_path(String.raw`\\?\UNC\server\share`)).toBe(String.raw`\\server\share`);
    expect(is_path_under(home, home)).toBe(true);
    expect(is_allowed_path(join(home, "missing"), [home])).toBe(true);
    expect(is_path_under(home + "-other", home)).toBe(false);
    expect(is_path_under("missing", home)).toBe(false);
    expect(path_key(join(home, "future") + sep)).toBe(normcase(join(home, "future")));
    expect(path_key("")).toBe("");
  });

  it("rejects invalid bindings atomically and treats an empty map as deny-all", () => {
    const config = new ServerConfig();
    config.bind_projects({ primary: home });
    const invalid: Record<string, string>[] = [
      { a: "." }, { a: join(home, "missing") }, { a: home, b: home }, { [join(home, "other")]: home },
      { "": home }, { " a": home }, { "a ": home },
    ];
    for (const projects of invalid) {
      expect(() => config.bind_projects(projects)).toThrow();
      expect(config.bound_projects).toEqual({ primary: home });
    }
    config.bind_projects({});
    expect(config.bound_projects).toEqual({});
    expect(config.allowed_roots).toEqual([]);
    expect(config.bound_projects?.constructor).toBeUndefined();
  });

  it("resolves symbolic links before matching or deduplicating grants", () => {
    const alias = join(home, "alias");
    const actual = join(home, "actual");
    mkdirSync(actual);
    symlinkSync(actual, alias, "junction");
    expect(canonical_existing_path(alias)).toBe(actual);
    expect(path_key(alias)).toBe(path_key(actual));
    expect(project_id_for_path(alias)).toBe(project_id_for_path(actual));
    const config = new ServerConfig();
    config.bind_projects({ repo: alias });
    expect(config.bound_projects).toEqual({ repo: actual });
    expect(() => config.bind_projects({ first: alias, second: actual })).toThrow(/duplicate/);
  });
});

describe("Bridge configuration", () => {
  let path: string;
  let repos: Payload[];
  let runner: Payload;
  let document: Payload;
  function write_config(file = path) {
    writeFileSync(file, JSON.stringify(document));
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", file);
  }
  beforeEach(() => {
    path = join(home, "bridge config.json");
    repos = ["alpha", "beta", "other"].map(repo_id => {
      const root = join(home, repo_id);
      mkdirSync(root);
      return { repo_id, root, writes: { enabled: true } };
    });
    repos[1].pi_project_id = " pi-beta ";
    runner = { enabled: true, repos: ["beta", "alpha"] };
    document = { repos, delegation_runner: runner };
    vi.stubEnv("CODEX_PROJECTS_ROOT", home);
    vi.stubEnv("CODEX_ALLOWED_ROOTS", home);
    vi.stubEnv("CODEX_PROJECTS_REGISTRY", join(home, "ambient.json"));
    write_config();
  });

  it.each(["codex_app_server", "pi_rpc"])("binds only runner members for %s in stable order", provider => {
    runner.provider = provider;
    write_config();
    const first = ServerConfig.load(repos[0].root);
    const expected = { alpha: repos[0].root, "pi-beta": repos[1].root };
    expect(first.bound_projects).toEqual(expected);
    expect(first.bridge_project_ids).toEqual({ alpha: "alpha", beta: "pi-beta" });
    expect(first.allowed_roots).toEqual(Object.values(expected));
    const id = sha256(normcase(path));
    const dir = join(home, ".local", "state", "codex-workspace", "bridge", id);
    expect(first.state_db_path).toBe(join(dir, "operations.sqlite3"));
    expect(first.projects_root).toBe(dir);
    expect(first.projects_registry_path).toBe(join(dir, "projects.json"));
    expect(first.kb_history_projects_root).toBe(join(dir, "history"));
    if (process.platform !== "win32") expect(statSync(dir).mode & 0o777).toBe(0o700);
    document.repos = repos.toReversed();
    runner.repos.reverse();
    write_config();
    const second = ServerConfig.load(repos[1].root);
    expect(second.state_db_path).toBe(first.state_db_path);
    expect(second.allowed_roots).toEqual(first.allowed_roots);
    write_config(join(home, "second.json"));
    expect(ServerConfig.load().state_db_path).not.toBe(first.state_db_path);
  });

  it("handles numeric and object-property IDs without aliases or reordering roots", () => {
    repos[0].repo_id = "__proto__";
    repos[0].pi_project_id = "2";
    repos[1].pi_project_id = "1";
    runner.repos = ["__proto__", "beta"];
    write_config();
    const config = ServerConfig.load();
    expect(config.bridge_project_ids?.["__proto__"]).toBe("2");
    expect(config.bridge_project_ids?.toString).toBeUndefined();
    expect(config.allowed_roots).toEqual([repos[0].root, repos[1].root]);
  });

  it("retains runtime and explicit state overrides, not ambient grants", () => {
    const db = join(home, "custom.sqlite");
    runtime({ state_db_path: db, default_model: "custom", allowed_roots: [repos[2].root] });
    const config = ServerConfig.load();
    expect(config.state_db_path).toBe(db);
    expect(config.default_model).toBe("custom");
    expect(config.allowed_roots).not.toContain(repos[2].root);
    vi.stubEnv("CODEX_MCP_STATE_DB", join(home, "new.sqlite"));
    expect(ServerConfig.load().projects_root).toBe(dirname(db));
    expect(ServerConfig.load().state_db_path).toBe(join(home, "new.sqlite"));
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it("rejects config files in any exposed repo, including nonmembers", () => {
    for (const repo of repos) {
      write_config(join(repo.root, "operator.json"));
      expect(() => ServerConfig.load()).toThrow(/outside all exposed repositories/);
    }
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it.skipIf(process.platform === "win32")("checks the config path, symlink target and symlink parent", () => {
    const alias = join(home, "alias");
    const root = repos[2].root;
    symlinkSync(root, alias);
    repos[2].root = alias;
    write_config(join(root, "inside.json"));
    symlinkSync(join(root, "inside.json"), join(home, "in.json"));
    symlinkSync(path, join(root, "out.json"));
    for (const file of [join(alias, "inside.json"), join(home, "in.json"), join(alias, "out.json")]) {
      vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", file);
      expect(() => ServerConfig.load()).toThrow(/outside all exposed repositories/);
    }
  });

  it.each([
    ["CODEX_WORKSPACE_BRIDGE_CONFIG", ""], ["CODEX_WORKSPACE_BRIDGE_CONFIG", "bridge.json"],
    ["CODEX_CONTROL_PLANE_MCP_CONFIG", "runtime.json"], ["CODEX_MCP_STATE_DB", "central.sqlite"],
  ])("never falls back to discovery with a relative or empty %s", (key, value) => {
    vi.stubEnv(key, value);
    expect(() => ServerConfig.load()).toThrow(/absolute/);
    expect(existsSync(join(home, ".local"))).toBe(false);
  });

  it("rejects missing files and invalid or ambiguous grants before creating state", () => {
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", join(home, "missing.json"));
    expect(() => ServerConfig.load()).toThrow();
    const changes: [Payload, string, unknown[]][] = [
      [document, "delegation_runner", [null, {}]], [document, "repos", [null, {}, [], [null]]],
      [runner, "enabled", [false, 1, "true"]], [runner, "provider", ["unknown", null]],
      [runner, "repos", [[], "alpha", [false], ["missing"], ["alpha", "alpha"], ["x".repeat(201)]]],
      [repos[0], "writes", [null, {}, { enabled: false }, { enabled: 1 }]],
      [repos[1], "pi_project_id", [null, " ", "x\ny", "alpha", repos[0].root, "x".repeat(1025)]],
      [repos[2], "repo_id", ["", "alpha", 1, " other", "x\0y"]],
      [repos[2], "root", [null, "other", join(home, "missing"), repos[0].root]],
    ];
    for (const [obj, key, values] of changes) {
      const saved = obj[key];
      for (const value of values) {
        obj[key] = value;
        write_config();
        expect(() => ServerConfig.load()).toThrow();
      }
      obj[key] = saved;
    }
    expect(existsSync(join(home, ".local"))).toBe(false);
  });
});
