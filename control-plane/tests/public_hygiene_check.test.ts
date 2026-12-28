import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { check_forbidden_paths, check_public_hygiene, main, tracked_files } from "../src/scripts/public_hygiene_check.js";
import { remove_fixture } from "./service_fixture.js";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "mcp-hygiene-"));
  onTestFinished(() => { vi.restoreAllMocks(); return remove_fixture(root); });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
  git("init", "--quiet");
  const write = (path: string, value: string) => {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, value);
  };
  const add = (path: string, value: string) => { write(path, value); git("add", "-f", "--", path); };
  return { root, write, add };
}

it("checks private paths and SQLite sidecars, including Windows paths", () => {
  expect(check_forbidden_paths([
    "AGENTS.MD", "PLAN.MD", ".env", ".env.example", "demo\\.env.secret", ".codex/config.toml",
    "state/q.sqlite", "logs/server.log", "work/a", "dist/cli", "x.sqlite3", "x.sqlite-wal", "x.sqlite-shm",
    "examples/.env.example", "docs/state/clean.md", "x.sqlite.md",
  ])).toEqual([
    "forbidden tracked file: AGENTS.MD", "forbidden tracked file: PLAN.MD", "forbidden tracked file: .env",
    "private env file is tracked: demo\\.env.secret", "private generated path is tracked: .codex/config.toml",
    "private generated path is tracked: state/q.sqlite", "SQLite state file is tracked: state/q.sqlite",
    "private generated path is tracked: logs/server.log", "private generated path is tracked: work/a",
    "private generated path is tracked: dist/cli", "SQLite state file is tracked: x.sqlite3",
    "SQLite state file is tracked: x.sqlite-wal", "SQLite state file is tracked: x.sqlite-shm",
  ]);
});

it("flags sensitive content in all tracked text, never printing the matching values", () => {
  const { root, add } = fixture();
  const fake = "sk-" + "a".repeat(12);
  const file = "tests/тест файла.txt";
  add(file, [
    "C:\\Users\\shan", "D:\\CodexProjects", "D:\\Codex_TG_Bot", "yt." + "omegafuture" + ".ru",
    "Kadry" + "LO", "Trico" + "lor", fake, fake, "Bearer " + "b".repeat(12),
  ].join("\n"));
  expect(tracked_files(root)).toEqual([file]);
  expect(check_public_hygiene(root)).toEqual([
    "local Windows user path", "local Codex projects path", "local bot path", "private tracker host",
    "private project profile A", "private project profile B", "OpenAI style API key", "Bearer token",
  ].map(label => label + " found in " + file));
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(root)).toBe(1);
  expect(log.mock.calls.flat().join("\n")).not.toContain(fake);
});

it("checks defaults only in public documentation and examples", () => {
  const { root, add } = fixture();
  add("docs/notes.md", "CODEX_MCP_DEFAULT_SANDBOX=dangerous");
  add(".env.example", "CODEX_MCP_DEFAULT_APPROVAL_POLICY = never");
  add("README.ru.md", "Default: danger-full-access");
  add("README.md", "default approval: never");
  add("examples/config", "default approval: never");
  add("src/constants.ts", "default approval: never");
  expect(check_public_hygiene(root)).toEqual([
    "never approval default found in .env.example", "approval never described as default found in .env.example",
    "approval never described as default found in README.md", "danger-full-access described as default found in README.ru.md",
    "dangerous sandbox default found in docs/notes.md", "approval never described as default found in examples/config",
  ]);
});

it("ignores untracked, missing and binary content and returns a distinct exit code on Git errors", () => {
  const { root, write, add } = fixture();
  const fake = "sk-" + "b".repeat(12);
  add("binary", "\0" + fake);
  add("missing", fake);
  rmSync(join(root, "missing"));
  write(".env", fake);
  add("README.md", "Default sandbox: read-only.");
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  expect(main(root)).toBe(0);
  expect(log).toHaveBeenCalledWith("Public hygiene check passed.");
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  expect(main(join(root, "not-found"))).toBe(2);
  expect(error).toHaveBeenCalledOnce();
});
