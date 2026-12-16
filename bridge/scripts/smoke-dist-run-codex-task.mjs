import { spawn } from "node:child_process";
import { join } from "node:path";
import process from "node:process";

const cliPath = join(process.cwd(), "dist", "cli", "run-codex-task.js");

try {
  const usage = await runCli([]);
  if (usage.code !== 2 || !usage.stderr.includes("Missing required option: --repo.") || !usage.stderr.includes("Usage: run-codex-task")) {
    throw new Error(`Built run-codex-task usage smoke failed.\nstdout: ${usage.stdout}\nstderr: ${usage.stderr}`);
  }

  const relativeControlPlane = await runCli([
    "--repo", "fixture",
    "--run", "2026-09-13T000000Z-dist-smoke",
    "--control-plane", "./relative-control-plane",
    "--config", "config.json"
  ]);
  if (relativeControlPlane.code !== 2 || !relativeControlPlane.stderr.includes("an absolute path is required")) {
    throw new Error(`Built run-codex-task argument smoke failed.\nstdout: ${relativeControlPlane.stdout}\nstderr: ${relativeControlPlane.stderr}`);
  }

  process.stdout.write("Built run-codex-task CLI passed usage and argument-validation smoke.\n");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}
