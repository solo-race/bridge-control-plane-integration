import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

const tempRoot = await mkdtemp(join(tmpdir(), "gpt-repo-local-dist-smoke-"));
const configDirectory = join(tempRoot, "config dir with spaces");
const repoRoot = join(tempRoot, "repo with spaces");
const configPath = join(configDirectory, "config.json");
let occupiedServer;

try {
  await mkdir(configDirectory, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
  await writeFile(configPath, JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }],
    limits: {}
  }), "utf8");

  const localCliPath = join(process.cwd(), "dist", "cli", "local-tool.js");
  const localCliSource = await readFile(localCliPath, "utf8");
  for (const [forbiddenImport, pattern] of [
    ["StreamableHTTPServerTransport", /StreamableHTTPServerTransport/],
    ["express import", /(?:from|require\()\s*["']express["']/],
    ["server listener", /app\.listen\(/]
  ]) {
    if (pattern.test(localCliSource)) {
      throw new Error(`Built local CLI unexpectedly includes server transport code: ${forbiddenImport}`);
    }
  }

  const catalog = await runLocalCli(["catalog"], "", {});
  const catalogJson = parseSingleJson(catalog.stdout, "catalog stdout");
  if (catalog.exitCode !== 0 || catalogJson?.protocol_version !== 1 || !Array.isArray(catalogJson?.tools)) {
    throw new Error(`Built local catalog smoke failed.\nstdout: ${catalog.stdout}\nstderr: ${catalog.stderr}`);
  }
  const version = await runLocalCli(["--version"], "", {});
  if (version.exitCode !== 0 || version.stdout.trim().length === 0) {
    throw new Error(`Built local version smoke failed.\nstdout: ${version.stdout}\nstderr: ${version.stderr}`);
  }

  const linkedPackageDirectory = join(tempRoot, "linked package");
  const linkedLocalCliPath = join(linkedPackageDirectory, "dist", "cli", "local-tool.js");
  await symlink(process.cwd(), linkedPackageDirectory, process.platform === "win32" ? "junction" : "dir");
  const linkedCatalog = await runLocalCli(["catalog"], "", {}, linkedLocalCliPath);
  const linkedCatalogJson = parseSingleJson(linkedCatalog.stdout, "linked catalog stdout");
  if (linkedCatalog.exitCode !== 0 || linkedCatalogJson?.protocol_version !== 1 || !Array.isArray(linkedCatalogJson?.tools)) {
    throw new Error(`Linked-path catalog smoke failed.\nstdout: ${linkedCatalog.stdout}\nstderr: ${linkedCatalog.stderr}`);
  }
  const linkedVersion = await runLocalCli(["--version"], "", {}, linkedLocalCliPath);
  if (linkedVersion.exitCode !== 0 || linkedVersion.stdout.trim() !== version.stdout.trim()) {
    throw new Error(`Linked-path version smoke failed.\nstdout: ${linkedVersion.stdout}\nstderr: ${linkedVersion.stderr}`);
  }

  occupiedServer = await occupyPort();
  const invocation = await runLocalCli(
    ["invoke", "repo_list_roots"],
    "{}\n",
    { GPT_REPO_CONFIG: configPath, PORT: String(occupiedServer.port) }
  );
  const invocationJson = parseSingleJson(invocation.stdout, "invoke stdout");
  if (invocation.exitCode !== 0 || invocationJson?.structuredContent?.repos?.[0]?.repo_id !== "fixture") {
    throw new Error(`Built local invocation smoke failed.\nstdout: ${invocation.stdout}\nstderr: ${invocation.stderr}`);
  }

  const unified = join(linkedPackageDirectory, "dist", "cli", "connect-gpt.js");
  const routed = await runLocalCli(
    ["tools", "invoke", "repo_list_roots", "--config", configPath], "{}\n", {}, unified, repoRoot
  );
  if (routed.exitCode !== 0 || parseSingleJson(routed.stdout, "unified invocation").structuredContent.repos[0]?.repo_id !== "fixture") {
    throw new Error("Failed to invoke configured tools via the unified linked CLI: " + routed.stderr);
  }
  const runner = await runLocalCli(["runner", "start", "--config", configPath], "", {}, unified, repoRoot);
  if (runner.exitCode !== 0 || parseSingleJson(runner.stdout, "unified runner").status !== "disabled") {
    throw new Error("Exposure unexpectedly enabled the unified runner: " + runner.stderr);
  }
  process.stdout.write("Built local and unified CLI passed catalog, linked-path, invocation, and disabled-runner smoke.\n");
} finally {
  if (occupiedServer) {
    await occupiedServer.close();
  }
  await rm(tempRoot, { recursive: true, force: true });
}

async function runLocalCli(args, input, env, cliPath = "dist/cli/local-tool.js", cwd = process.cwd()) {
  const child = spawn(process.execPath, [cliPath, ...args], {
    cwd,
    env: { ...process.env, ...env },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk.toString(); });
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });
  child.stdin.end(input);
  const [exitCode] = await once(child, "exit");
  return { exitCode, stdout, stderr };
}

async function occupyPort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    await closeServer(server);
    throw new Error("Could not reserve an HTTP port for local CLI smoke.");
  }
  return { port: address.port, close: () => closeServer(server) };
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function parseSingleJson(text, label) {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    throw new Error(`${label} was empty.`);
  }
  try {
    return JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`${label} was not one JSON document: ${error.message}`);
  }
}

function once(emitter, event) {
  return new Promise((resolve, reject) => {
    emitter.once(event, (...args) => resolve(args));
    emitter.once("error", reject);
  });
}
