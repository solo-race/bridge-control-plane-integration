import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.ts";

const executable = process.platform === "win32"
  ? "Scripts/codex-control-plane-mcp.exe"
  : "bin/codex-control-plane-mcp";
const root = await mkdtemp(join(tmpdir(), "codex-contract-"));
process.env.HOME = root;
process.env.CODEX_HOME = join(root, ".codex");
process.env.CODEX_MCP_STATE_DB = join(root, "state.sqlite3");

const adapter = new CodexControlPlaneAdapter({
  executablePath: fileURLToPath(new URL("../../control-plane/.venv/" + executable, import.meta.url)),
  runner: "codex_app_server",
  repository: { repoId: "contract-smoke", root }
});
try {
  await adapter.connect();
  // The adapter validates the contract and required tools, not worker readiness.
  const health = await adapter.health();
  process.stdout.write(`Verified MCP contract ${health.contractVersion} against ${health.serverName} ${health.serverVersion}\n`);
} finally {
  await adapter.close();
  await rm(root, { recursive: true, force: true });
}
