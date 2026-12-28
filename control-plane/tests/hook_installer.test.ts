import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
  doctor_hooks, HOOK_EVENTS, HOOK_MARKER, hook_status, install_hooks, main, record_payload, uninstall_hooks,
} from "../src/hook_installer.js";
import { McpStorage } from "../src/storage.js";

let root: string, codex_home: string, state_db: string;
const read = (path: string) => JSON.parse(readFileSync(path, "utf8"));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "plane-hooks-"));
  codex_home = join(root, "user's $Codex home");
  state_db = join(root, "state", "mcp.sqlite");
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

test("installer preserves other handlers, migrates old commands, and stores absolute paths", () => {
  mkdirSync(codex_home);
  const hooks_json = join(codex_home, "hooks.json");
  const user = { type: "command", command: "custom-hook", timeout: 20 };
  const legacy = { type: "command", commandWindows: "python -m codex_control_plane_mcp.hooks.codex_sqlite_journal" };
  const original = { hooks: {
    UserPromptSubmit: [{ hooks: [user] }], Stop: [{ matcher: ".*", hooks: [legacy, user] }], Other: [{ hooks: [user] }],
  }, extra: "other config" };
  writeFileSync(hooks_json, "\uFEFF" + JSON.stringify(original));
  const options = { codex_home, state_db: relative(process.cwd(), state_db), max_text_chars: 10 };
  expect(hook_status(options).installed).toBe(false);
  const result = install_hooks(options);
  expect(result).toMatchObject({ stateDb: state_db, installed: true, changed: true, changedEvents: HOOK_EVENTS });
  expect(readFileSync(result.backupPath, "utf8")).toBe("\uFEFF" + JSON.stringify(original));
  expect(read(result.configPath)).toMatchObject({ stateDb: state_db, maxTextChars: 1000, installedBy: "codex-control-plane-mcp" });
  const installed = read(hooks_json).hooks;
  expect(installed.Stop).toHaveLength(1);
  const handler = installed.Stop[0].hooks[0];
  expect(handler.command).toContain(HOOK_MARKER);
  expect(handler.commandWindows).toContain("user''s $Codex home");
  expect(handler.commandWindows).not.toContain("python");
  expect(installed.SessionStart[0].matcher).toBe("startup|resume|clear|compact");
  expect(installed.PostCompact[0].matcher).toBe("manual|auto");
  const formatted = JSON.stringify(read(hooks_json));
  writeFileSync(hooks_json, formatted);
  expect(install_hooks({ ...options, max_text_chars: 2000 })).toMatchObject({
    changed: false, changedEvents: [], backupPath: null,
  });
  expect(readFileSync(hooks_json, "utf8")).toBe(formatted);
  expect(read(result.configPath).maxTextChars).toBe(2000);
  expect(hook_status(options)).toMatchObject({ installed: true, configExists: true, stateDb: state_db, stateDbExists: false });
  expect(doctor_hooks({ codex_home }).doctor).toEqual({ dbWritable: true, dbError: null, allEventsInstalled: true });
  expect(hook_status(options).stateDbExists).toBe(true);
  expect(uninstall_hooks(options)).toMatchObject({ installed: false, removedHandlers: 5 });
  original.hooks.Stop[0].hooks.shift();
  expect(read(hooks_json)).toEqual(original);
  writeFileSync(hooks_json, JSON.stringify(original));
  expect(uninstall_hooks(options)).toMatchObject({ removedHandlers: 0, backupPath: null });
  expect(readFileSync(hooks_json, "utf8")).toBe(JSON.stringify(original));
});

test("a malformed hooks file cannot be silently overwritten by install or uninstall", () => {
  const hooks_json = join(root, "hooks.json");
  writeFileSync(hooks_json, "{");
  expect(() => install_hooks({ hooks_json, state_db })).toThrow();
  expect(() => uninstall_hooks({ hooks_json })).toThrow();
  expect(readFileSync(hooks_json, "utf8")).toBe("{");
  expect(hook_status({ hooks_json }).installed).toBe(false);
});

test("journal idempotency, stable legacy IDs, redaction, turn metadata and correction", () => {
  const options = { state_db };
  const user = {
    hook_event_name: "UserPromptSubmit", session_id: "hook-thread", turn_id: "hook-turn", cwd: root,
    prompt: "Find hook needle with api_key='two words'", model: "gpt-5.5", permission_mode: "never",
    timestamp: "2026-01-01T00:00:00Z",
  };
  expect(record_payload(user, options)).toMatchObject({ recorded: true, insertedMessages: 1 });
  expect(record_payload(user, options).insertedMessages).toBe(0);
  const stop = {
    ...user, hook_event_name: "Stop", last_assistant_message: "draft", error: "error token='test'",
    timestamp: "2026-01-01T00:00:01Z",
  };
  expect(record_payload(stop, options).insertedMessages).toBe(1);
  const storage = new McpStorage(state_db);
  try {
    expect(storage.get_hook_turn("hook-turn")).toMatchObject({ status: "failed", last_error: "error token=[redacted]" });
    expect(record_payload({
      ...stop, error: null, last_assistant_message: [{ text: "Final" }, { content: "Bearer " + "abcdefghijklmnop" }],
    }, options).insertedMessages).toBe(0);
    expect(storage.hook_history_status()).toMatchObject({ threadCount: 1, turnCount: 1, messageCount: 2 });
    const messages = storage.list_hook_messages({ thread_id: "hook-thread" });
    expect(messages[0]).toMatchObject({
      message_id: "hook_a601c5366ec169f9d1e0d2b99780599d488adcf3b9b1c257564a38035e4a3a50",
      event_hash: "2b80005622e0fe26326d459004d91e8227bf1fcbb0c4d01683fd8e299543d008",
      text: "Find hook needle with api_key=[redacted]",
    });
    expect(messages[1].text).toBe("Final\nBearer [redacted]");
    expect(storage.get_hook_thread("hook-thread")).toMatchObject({ title: messages[0].text, project_path: root });
    expect(storage.get_hook_turn("hook-turn")).toMatchObject({
      status: "completed", last_assistant_message: messages[1].text, completed_at: "2026-01-01T00:00:01+00:00",
    });
  } finally { storage.close(); }
});

test("journal skips unknown/anonymous events, accepts context without turns and truncates by codepoint", () => {
  expect(record_payload({}, { state_db }).recorded).toBe(false);
  expect(record_payload({ hook_event_name: "Stop" }, { state_db }).recorded).toBe(false);
  expect(existsSync(state_db)).toBe(false);
  for (const event of ["SessionStart", "PreCompact", "PostCompact"]) {
    expect(record_payload({
      hook_event_name: event, thread_id: "t", message: "😃".repeat(200), agent_message: "Visible",
    }, { state_db, max_text_chars: 100 }).insertedMessages).toBe(1);
  }
  const storage = new McpStorage(state_db);
  try {
    expect(storage.list_hook_turns("t")).toEqual([]);
    const [start, ...compact] = storage.list_hook_messages({ thread_id: "t" });
    expect(start).toMatchObject({ role: "assistant", text_kind: "visible_agent_text", text: "Visible" });
    for (const item of compact) {
      expect(item).toMatchObject({ role: "system", text_kind: "compact_summary" });
      expect(Array.from(item.text)).toHaveLength(100);
      expect(item.text).toContain("[truncated by codex-control-plane-mcp hook history]");
    }
  } finally { storage.close(); }
});

test("hook commands emit JSON; failed journaling emits only a system message and exits successfully", () => {
  const stdout = vi.spyOn(console, "log").mockImplementation(() => {});
  const stderr = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(["install", "--codex-home", codex_home, "--state-db", state_db])).toBe(0);
  expect(JSON.parse(stdout.mock.calls[0][0])).toMatchObject({ installed: true });
  expect(main(["status", "--codex-home", codex_home])).toBe(0);
  expect(main(["uninstall", "--codex-home", codex_home])).toBe(0);
  expect(main(["install", "--bad-flag"])).toBe(2);
  expect(stderr).toHaveBeenCalledOnce();
  vi.stubEnv("CODEX_MCP_STATE_DB", undefined);
  vi.stubEnv("CODEX_CONTROL_PLANE_MCP_HOOK_CONFIG", undefined);
  expect(main([HOOK_MARKER])).toBe(0);
  expect(JSON.parse(stdout.mock.calls.at(-1)![0]).systemMessage).toContain("not configured");
  expect(main([HOOK_MARKER, "--bad-flag"])).toBe(0);
  expect(JSON.parse(stdout.mock.calls.at(-1)![0]).systemMessage).toContain("failed");
});
