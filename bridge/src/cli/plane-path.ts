import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isAbsoluteHostPath } from "../runtime/fs-helpers.js";

const planeScripts = {
  "codex-control-plane-mcp": "server.js",
  "codex-control-plane-mcp-local": "local_cli.js",
  "codex-control-plane-mcp-worker": "worker.js",
  "codex-control-plane-mcp-admin": "admin.js",
  "codex-control-plane-mcp-hooks": "hook_installer.js"
};

/** Resolve from the CLI installation, never the task checkout or its configuration. */
export function planeBinary(name: keyof typeof planeScripts, env: NodeJS.ProcessEnv): string {
  const directory = env.CODEX_WORKSPACE_PLANE_BIN;
  if (directory === undefined) {
    return fileURLToPath(new URL(`../../../control-plane/dist/${planeScripts[name]}`, import.meta.url));
  }
  if (!isAbsoluteHostPath(directory)) {
    throw new Error("CODEX_WORKSPACE_PLANE_BIN must be an absolute directory.");
  }
  return join(directory, process.platform === "win32" ? `${name}.exe` : name);
}

/** The config names one entrypoint, never a command line or caller-supplied Node flags. */
export function planeCommand(path: string, args: string[] = []): { executable: string; args: string[] } {
  return /\.[cm]?js$/i.test(path)
    ? { executable: process.execPath, args: [path, ...args] }
    : { executable: path, args };
}
