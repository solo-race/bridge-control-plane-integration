import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

type PlaneBinary = "codex-control-plane-mcp" | "codex-control-plane-mcp-local"
  | "codex-control-plane-mcp-worker" | "codex-control-plane-mcp-admin" | "codex-control-plane-mcp-hooks";

/** Resolve from the CLI installation, never the task checkout or its configuration. */
export function planeBinary(name: PlaneBinary, env: NodeJS.ProcessEnv): string {
  const windows = process.platform === "win32";
  const directory = env.CODEX_WORKSPACE_PLANE_BIN
    ?? fileURLToPath(new URL(`../../../control-plane/.venv/${windows ? "Scripts" : "bin"}/`, import.meta.url));
  if (!isAbsolute(directory)) {
    throw new Error("CODEX_WORKSPACE_PLANE_BIN must be an absolute directory.");
  }
  return join(directory, windows ? `${name}.exe` : name);
}
