import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { constants } from "node:os";
import { isAbsolute } from "node:path";
import { fileURLToPath } from "node:url";
import { planeBinary, planeCommand } from "./plane-path.js";

type Environment = NodeJS.ProcessEnv;
type Command = { executable: string; args: string[]; env: Environment };

export const delegateActions = ["run", "submit", "list", "status", "wait", "pending", "reply", "steer", "cancel", "worker"];

// Do not parse --config out of prompts or the hooks installer's own argument list.
export function directPlaneAction([group, action, ...args]: string[], env: Environment): Command | undefined {
  if (group === "delegate") {
    if (!delegateActions.includes(action)) throw new Error(`Usage: gpt-repo delegate ${delegateActions.join("|")} [options]`);
    const local = { ...env };
    for (const key of ["GPT_REPO_CONFIG", "REPO_READER_CONFIG", "CODEX_WORKSPACE_BRIDGE_CONFIG", "CODEX_MCP_STATE_DB",
      "CODEX_ALLOWED_ROOTS", "CODEX_PROJECTS_ROOT", "CODEX_PROJECTS_REGISTRY"]) {
      delete local[key];
    }
    return { ...planeCommand(planeBinary("codex-control-plane-mcp-local", env), [action, ...args]), env: local };
  }
  if (group === "plane" && action === "--version" && args.length === 0) {
    return { ...planeCommand(planeBinary("codex-control-plane-mcp", env), [action]), env };
  }
  if (group === "plane" && action === "hooks") {
    return { ...planeCommand(planeBinary("codex-control-plane-mcp-hooks", env), args), env };
  }
}

// Keep the independently packaged entrypoints separate: importing them into
// one tsup bundle would run their direct-entry guards in the same process.
function bridgeAction(
  entry: "server" | "cli/stdio-mcp" | "cli/local-tool" | "runner/main" | "cli/run-codex-task" | "cli/run-codex-cancel",
  args: string[],
  env: Environment
): Command {
  const source = import.meta.url.endsWith(".ts");
  const script = fileURLToPath(new URL(`../${entry}.${source ? "ts" : "js"}`, import.meta.url));
  const loader = source ? ["--import", import.meta.resolve("tsx")] : [];
  return { executable: process.execPath, args: [...loader, script, ...args], env };
}

export function configuredAction([group, action, ...args]: string[], configPath: string, environment: Environment): Command | undefined {
  const env: Environment = { ...environment, GPT_REPO_CONFIG: configPath, CODEX_WORKSPACE_BRIDGE_CONFIG: configPath };
  if (group === "mcp") {
    if (action === "http") {
      if (args.length) throw new Error("Usage: gpt-repo mcp http [--config <path>]");
      return bridgeAction("server", [], env);
    }
    if (action === "stdio") return bridgeAction("cli/stdio-mcp", args, env);
  }
  if (group === "tools" && (action === "catalog" || action === "invoke")) {
    return bridgeAction("cli/local-tool", [action, ...args], env);
  }
  if (group === "runner") {
    const options = [...args, "--config", configPath];
    if (action === "start") return bridgeAction("runner/main", options, env);
    if (action === "run") return bridgeAction("cli/run-codex-task", options, env);
    if (action === "cancel") return bridgeAction("cli/run-codex-cancel", options, env);
  }
  if (group === "plane") {
    if (action === "worker" || action === "admin") {
      return { ...planeCommand(planeBinary(`codex-control-plane-mcp-${action}`, env), args), env };
    }
    if (action === "service") {
      const script = fileURLToPath(new URL("../../scripts/plane.mjs", import.meta.url));
      if (args[0] === "install") env.GPT_REPO_PLANE_WORKER ??= planeBinary("codex-control-plane-mcp-worker", env);
      return { executable: process.execPath, args: [script, ...args], env };
    }
  }
}

/** No shell and no stdout decoration: stdio may itself carry MCP frames. */
export async function runAction(command: Command, cwd: string): Promise<number> {
  const script = command.args[0];
  if (command.executable === process.execPath && script && isAbsolute(script) && !existsSync(script)) {
    throw new Error(`Missing ${script}. Run corepack pnpm -r run build from the repository root.`);
  }
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, { cwd, env: command.env, stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => { child.kill(signal); };
    const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
    for (const signal of signals) process.on(signal, forward);
    child.once("error", (error) => {
      if ("code" in error && error.code === "ENOENT" && command.executable !== process.execPath) {
        reject(new Error(`Missing ${command.executable}. Check CODEX_WORKSPACE_PLANE_BIN or unset it to use the bundled control plane.`));
      } else {
        reject(error);
      }
    });
    child.once("close", (code, signal) => {
      for (const name of signals) process.off(name, forward);
      resolve(signal ? 128 + constants.signals[signal] : code ?? 1);
    });
  });
}
