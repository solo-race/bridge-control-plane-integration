import { spawn } from "node:child_process";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const runnerCliPath = join(process.cwd(), "dist", "runner", "main.js");
const tempRoot = await mkdtemp(join(tmpdir(), "gpt-repo-runner-dist-smoke-"));

try {
  const bare = await runCli([], { cwd: tempRoot });
  if (bare.code !== 2 || !bare.stderr.includes("Usage: run-codex-runner") || bare.stdout.length > 0) {
    throw new Error(`Built run-codex-runner usage smoke failed.\nstdout: ${bare.stdout}\nstderr: ${bare.stderr}`);
  }

  const launchLogPath = join(tempRoot, "control-plane.launches");
  const relativeControlPlane = await createFakeExecutable(tempRoot, launchLogPath);
  const configPath = join(tempRoot, "config.json");
  await writeFile(configPath, `${JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: tempRoot }],
    delegation_runner: {
      enabled: true,
      repos: ["fixture"],
      control_plane: { executable: relativeControlPlane }
    }
  }, null, 2)}\n`, "utf8");

  const relative = await runCli(["--config", configPath], { cwd: tempRoot });
  const relativeLines = relative.stderr.split(/\r?\n/).filter(Boolean);
  if (relative.code !== 1 || relativeLines.length !== 1 || !relativeLines[0].startsWith("Error: ")
    || !relativeLines[0].includes("control_plane.executable")) {
    throw new Error(`Built run-codex-runner configuration smoke failed.\nstdout: ${relative.stdout}\nstderr: ${relative.stderr}`);
  }
  if (await exists(launchLogPath) || await exists(join(tempRoot, ".chatgpt"))) {
    throw new Error("Built run-codex-runner rejected configuration launched an upstream process or wrote artifacts.");
  }

  const disabledPath = join(tempRoot, "disabled.json");
  await writeFile(disabledPath, `${JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: tempRoot }],
    delegation_runner: { enabled: false }
  }, null, 2)}\n`, "utf8");
  const disabled = await runCli(["--config", disabledPath], { cwd: tempRoot });
  const disabledLines = disabled.stdout.split(/\r?\n/).filter(Boolean);
  if (disabled.code !== 0 || disabledLines.length !== 1
    || JSON.parse(disabledLines[0]).status !== "disabled") {
    throw new Error(`Built run-codex-runner disabled smoke failed.\nstdout: ${disabled.stdout}\nstderr: ${disabled.stderr}`);
  }

  process.stdout.write("Built run-codex-runner CLI passed usage, bounded-configuration, and disabled-startup smoke.\n");
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await rm(tempRoot, { recursive: true, force: true });
}

function runCli(args, options) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [runnerCliPath, ...args], {
      cwd: options.cwd,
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

async function createFakeExecutable(directory, launchLogPath) {
  if (process.platform === "win32") {
    const name = "control-plane.cmd";
    await writeFile(join(directory, name), `@echo off\r\necho launched>>"${launchLogPath}"\r\n`, "utf8");
    return `.\\${name}`;
  }
  const name = "control-plane";
  await writeFile(join(directory, name), `#!/bin/sh\necho launched >> ${JSON.stringify(launchLogPath)}\n`, "utf8");
  await chmod(join(directory, name), 0o755);
  return `./${name}`;
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}
