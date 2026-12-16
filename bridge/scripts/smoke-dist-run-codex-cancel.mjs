import { spawn } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const cliPath = join(process.cwd(), "dist", "cli", "run-codex-cancel.js");
const tempRoot = await mkdtemp(join(tmpdir(), "gpt-repo-cancel-dist-smoke-"));

try {
  const usage = await runCli([]);
  if (usage.code !== 2 || !usage.stderr.includes("Missing required option: --config.") || !usage.stderr.includes("Usage: run-codex-cancel")) {
    throw new Error(`Built run-codex-cancel usage smoke failed.\nstdout: ${usage.stdout}\nstderr: ${usage.stderr}`);
  }

  const invalidRun = await runCli([
    "--config", join(tempRoot, "config.json"),
    "--repo", "fixture",
    "--run", "not-a-run-id"
  ]);
  if (invalidRun.code !== 2 || !invalidRun.stderr.includes("Invalid value for --run.") || invalidRun.stdout.length > 0) {
    throw new Error(`Built run-codex-cancel argument smoke failed.\nstdout: ${invalidRun.stdout}\nstderr: ${invalidRun.stderr}`);
  }

  const repoRoot = join(tempRoot, "approved repo");
  await mkdir(repoRoot, { recursive: true });
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }]
  }, null, 2)}\n`, "utf8");

  const missingRun = await runCli([
    "--config", configPath,
    "--repo", "fixture",
    "--run", "2026-09-13T000000Z-dist-smoke-missing"
  ]);
  const errorLines = missingRun.stderr.split(/\r?\n/).filter(Boolean);
  if (missingRun.code !== 1 || errorLines.length !== 1 || !errorLines[0].startsWith("Error: ") || missingRun.stdout.length > 0) {
    throw new Error(`Built run-codex-cancel bounded-failure smoke failed.\nstdout: ${missingRun.stdout}\nstderr: ${missingRun.stderr}`);
  }
  if (await exists(join(repoRoot, ".chatgpt"))) {
    throw new Error("Built run-codex-cancel wrote artifacts for a run that does not exist.");
  }

  process.stdout.write("Built run-codex-cancel CLI passed usage, argument-validation, and bounded-failure smoke.\n");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

function runCli(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: tempRoot,
      env: sanitizedEnv(),
      stdio: ["ignore", "pipe", "pipe"]
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
    child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout, stderr }));
  });
}

function sanitizedEnv() {
  const env = { ...process.env };
  delete env.GPT_REPO_CONFIG;
  delete env.REPO_READER_CONFIG;
  return env;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
