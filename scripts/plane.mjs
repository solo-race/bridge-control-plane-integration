#!/usr/bin/env node

import { spawnSync } from "node:child_process";
import { accessSync, constants, existsSync, mkdirSync, readFileSync, readlinkSync, lstatSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const workerUnit = "gpt-repo-plane-worker.service";
const runnerUnit = "gpt-repo-plane-runner.service";
const units = [workerUnit, runnerUnit];
const usage = "Usage: plane install <shared-systemd-env-file> | start | stop | status | logs | enable | disable";

function run(command, args) {
  const result = spawnSync(command, args, { stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status === null) throw new Error(command + " terminated by " + result.signal);
  return result.status;
}

function systemctl(...args) {
  return run("systemctl", ["--user", ...args]);
}

function requireSuccess(code) {
  if (code !== 0) throw new Error("systemctl failed (exit " + code + ")");
}

// Quote unit directives, not shell commands. Escape systemd specifier and
// ExecStart variable expansion for the fixed executable/argument paths.
function quote(value, exec = false) {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid newline in service configuration.");
  const escaped = value.replaceAll("%", "%%").replaceAll("\\", "\\\\").replaceAll('"', '\\"');
  return '"' + (exec ? escaped.replaceAll("$", "$$") : escaped) + '"';
}

// These two directives consume one path, not an ExecStart-style argument
// vector. Surrounding quotes would be treated as part of the path.
function unitPath(value) {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid newline in service configuration.");
  if (!isAbsolute(value) || value !== value.trimEnd() || value.endsWith("\\")) {
    throw new Error("Invalid absolute service path.");
  }
  return value.replaceAll("%", "%%");
}

export function renderPlaneUnits({ root, node, worker, config, envFile, path }) {
  const header = "[Unit]\n";
  const common = [
    "[Service]",
    "Type=exec",
    "WorkingDirectory=" + unitPath(root),
    "Environment=" + quote("PATH=" + path),
    "EnvironmentFile=" + unitPath(envFile),
    "ExecStartPre=" + [node, join(root, "scripts/plane.mjs"), "check-runtime"].map(x => quote(x, true)).join(" "),
    "Restart=on-failure",
    "RestartSec=5",
    "TimeoutStopSec=30",
    "KillMode=mixed"
  ].join("\n");
  const limits = "\nStartLimitIntervalSec=60\nStartLimitBurst=3\n";
  const install = "\n\n[Install]\nWantedBy=default.target\n";
  return {
    [workerUnit]: header + "Description=Codex control-plane worker" + limits + "\n" + common + "\nExecStart="
      + ["/usr/bin/env", "CODEX_MCP_EXECUTION_MODE=worker", worker].map(x => quote(x, true)).join(" ") + install,
    [runnerUnit]: header + "Description=GPT Repo delegation runner\nAfter=" + workerUnit + limits + "\n" + common
      + "\nExecStart=" + [node, join(root, "dist/runner/main.js"), "--config", config].map(x => quote(x, true)).join(" ") + install
  };
}

function locateWorker() {
  const explicit = process.env.GPT_REPO_PLANE_WORKER;
  if (explicit) {
    if (!isAbsolute(explicit)) throw new Error("GPT_REPO_PLANE_WORKER must be an absolute executable path.");
    accessSync(explicit, constants.X_OK);
    return explicit;
  }
  for (const part of (process.env.PATH || "").split(delimiter)) {
    if (!isAbsolute(part)) continue;
    const candidate = join(part, "codex-control-plane-mcp-worker");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue looking on the operator's PATH.
    }
  }
  throw new Error("codex-control-plane-mcp-worker not found; set GPT_REPO_PLANE_WORKER to its installed absolute path.");
}

function install(envPath) {
  if (!envPath) throw new Error("Supply the existing shared runtime environment file (see docs/SETUP.md).");
  const envFile = resolve(envPath);
  const config = process.env.GPT_REPO_CONFIG || process.env.REPO_READER_CONFIG || join(root, "config.local.json");
  const configPath = resolve(config);
  const parsed = JSON.parse(readFileSync(configPath, "utf8"));
  const runner = parsed.delegation_runner;
  if (runner?.enabled !== true || runner.provider !== "codex_app_server" || !runner.repos?.length) {
    throw new Error("Enable delegation_runner with approved repositories before installing services.");
  }
  const executable = runner.control_plane?.executable;
  if (typeof executable !== "string" || !isAbsolute(executable)) {
    throw new Error("Configure delegation_runner.control_plane.executable with an absolute executable path.");
  }
  accessSync(executable, constants.X_OK);
  accessSync(envFile, constants.R_OK);
  accessSync(join(root, "dist/runner/main.js"), constants.R_OK);
  const worker = locateWorker();
  const rendered = renderPlaneUnits({ root, node: process.execPath, worker, config: configPath, envFile, path: process.env.PATH || "" });
  const unitDir = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "systemd", "user");
  const cli = join(homedir(), ".local", "bin", "plane");
  const source = fileURLToPath(import.meta.url);

  // Refuse to replace a different command. Identical installations can be
  // refreshed; moving the checkout/env file is an explicit operator action.
  try {
    const info = lstatSync(cli);
    if (!info.isSymbolicLink() || resolve(dirname(cli), readlinkSync(cli)) !== source) {
      throw new Error("The existing plane command is not owned by this checkout.");
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  for (const [name, content] of Object.entries(rendered)) {
    const target = join(unitDir, name);
    if (existsSync(target) && readFileSync(target, "utf8") !== content) {
      throw new Error("Existing unit differs: " + target + ". Inspect and remove/update it explicitly.");
    }
  }
  mkdirSync(unitDir, { recursive: true });
  mkdirSync(dirname(cli), { recursive: true });
  for (const [name, content] of Object.entries(rendered)) {
    const target = join(unitDir, name);
    if (!existsSync(target)) writeFileSync(target, content, { flag: "wx" });
  }
  try {
    symlinkSync(source, cli);
  } catch (error) {
    if (error.code !== "EEXIST") throw error;
  }
  requireSuccess(systemctl("daemon-reload"));
  process.stdout.write("Installed independent user services. Use plane start; installation does not start or enable them.\n");
  return 0;
}

function checkRuntime() {
  for (const name of ["CODEX_HOME", "CODEX_MCP_STATE_DB"]) {
    const value = process.env[name];
    if (!value || !isAbsolute(value)) {
      throw new Error(name + " must be set to its existing absolute runtime path in the shared environment file.");
    }
  }
  return 0;
}

export function planeMain(args) {
  if (process.platform !== "linux") throw new Error("plane uses Linux systemd user services.");
  if (args[0] === "check-runtime" && args.length === 1) return checkRuntime();
  if (args[0] === "install" && args.length === 2) return install(args[1]);
  if (args.length !== 1) throw new Error(usage);
  switch (args[0]) {
    case "start":
      requireSuccess(systemctl("start", workerUnit));
      return systemctl("start", runnerUnit);
    case "stop":
      requireSuccess(systemctl("stop", runnerUnit));
      return systemctl("stop", workerUnit);
    case "status":
      return systemctl("status", "--no-pager", ...units);
    case "logs":
      return run("journalctl", ["--user", "-u", workerUnit, "-u", runnerUnit, "-n", "100", "--no-pager"]);
    case "enable":
    case "disable":
      return systemctl(args[0], ...units);
    default:
      throw new Error(usage);
  }
}

if (process.argv[1] && (() => {
  const entry = resolve(process.argv[1]);
  return entry === fileURLToPath(import.meta.url)
    || (existsSync(entry) && lstatSync(entry).isSymbolicLink()
      && resolve(dirname(entry), readlinkSync(entry)) === fileURLToPath(import.meta.url));
})()) {
  try {
    process.exitCode = planeMain(process.argv.slice(2));
  } catch (error) {
    process.stderr.write("plane: " + error.message + "\n");
    process.exitCode = 1;
  }
}
