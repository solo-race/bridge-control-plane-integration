import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:net";
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { URL } from "node:url";

const PROTOCOL_VERSION = "2025-06-18";
const RESPONSE_TIMEOUT_MS = 10_000;
const SHUTDOWN_TIMEOUT_MS = 10_000;

const tempRoot = await mkdtemp(join(tmpdir(), "gpt-repo-stdio-dist-smoke-"));
const configDirectory = join(tempRoot, "config dir with spaces");
const repoRoot = join(tempRoot, "repo with spaces");
const configPath = join(configDirectory, "config.json");
let occupiedServer;
let child;

try {
  await mkdir(configDirectory, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
  await writeFile(configPath, JSON.stringify({
    repos: [{ repo_id: "fixture", display_name: "Fixture", root: repoRoot }],
    limits: {}
  }), "utf8");
  await writeFile(join(repoRoot, "index.md"), "# Fixture repository\n", "utf8");
  await copyFile(new URL("../tests/fixtures/document-review/report.pdf", import.meta.url), join(repoRoot, "report.pdf"));

  const stdioCliPath = join(process.cwd(), "dist", "cli", "stdio-mcp.js");
  const stdioCliSource = await readFile(stdioCliPath, "utf8");
  for (const [forbiddenImport, pattern] of [
    ["StreamableHTTPServerTransport", /StreamableHTTPServerTransport/],
    ["express import", /(?:from|require\()\s*["']express["']/],
    ["server listener", /app\.listen\(/]
  ]) {
    if (pattern.test(stdioCliSource)) {
      throw new Error(`Built stdio MCP server unexpectedly includes HTTP server code: ${forbiddenImport}`);
    }
  }

  occupiedServer = await occupyPort();
  child = spawn(process.execPath, [stdioCliPath], {
    cwd: process.cwd(),
    env: { ...process.env, GPT_REPO_CONFIG: configPath, PORT: String(occupiedServer.port) },
    stdio: ["pipe", "pipe", "pipe"]
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk.toString(); });

  const client = createStdioClient(child);
  const fail = (message) => {
    throw new Error(`${message}\nstderr: ${stderr}`);
  };

  client.send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "gpt-repo-stdio-dist-smoke", version: "1.0.0" }
    }
  });
  const initialize = await client.awaitMessage((message) => message.id === 1, "initialize response");
  if (initialize.error) {
    fail(`Built stdio MCP initialize failed: ${JSON.stringify(initialize.error)}`);
  }
  if (initialize.result?.serverInfo?.name !== "gpt-repo-mcp") {
    fail(`Built stdio MCP server identified as ${JSON.stringify(initialize.result?.serverInfo)}.`);
  }
  if (initialize.result?.protocolVersion !== PROTOCOL_VERSION) {
    fail(`Built stdio MCP server negotiated protocol version ${JSON.stringify(initialize.result?.protocolVersion)}.`);
  }

  client.send({ jsonrpc: "2.0", method: "notifications/initialized" });
  client.send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  const toolsList = await client.awaitMessage((message) => message.id === 2, "tools/list response");
  const toolNames = (toolsList.result?.tools ?? []).map((tool) => tool.name);
  if (toolsList.error) fail(`Built stdio MCP tools/list failed: ${JSON.stringify(toolsList.error)}`);
  const catalog = JSON.parse(execFileSync(process.execPath, ["dist/cli/local-tool.js", "catalog"], {
    encoding: "utf8", timeout: RESPONSE_TIMEOUT_MS
  }));
  assert.deepEqual(toolNames, catalog.tools.filter(tool => tool.tier === "default").map(tool => tool.name));
  if (!toolNames.includes("repo_list_roots")) {
    fail("Built stdio MCP tools/list is missing repo_list_roots.");
  }
  if (toolNames.includes("repo_prepare_patchset")) {
    fail("Built stdio MCP tools/list leaked the specialist repo_prepare_patchset tool.");
  }

  client.send({
    jsonrpc: "2.0",
    id: 3,
    method: "tools/call",
    params: { name: "repo_list_roots", arguments: {} }
  });
  const call = await client.awaitMessage((message) => message.id === 3, "tools/call response");
  const repos = call.result?.structuredContent?.repos;
  if (call.error || !Array.isArray(repos) || repos[0]?.repo_id !== "fixture") {
    fail(`Built stdio MCP repo_list_roots call failed: ${JSON.stringify(call.result ?? call.error)}`);
  }
  client.send({
    jsonrpc: "2.0",
    id: 4,
    method: "tools/call",
    params: { name: "repo_review_document", arguments: { repo_id: "fixture", path: "report.pdf", limit: 1 } }
  });
  const review = await client.awaitMessage((message) => message.id === 4, "PDF review");
  const document = review.result?.structuredContent;
  if (review.error || document?.items?.[0]?.text !== "First page" || document.next_start !== 2) {
    fail(`Built stdio MCP PDF review failed: ${JSON.stringify(review.result ?? review.error)}`);
  }
  client.assertProtocolOnlyStdout();

  child.stdin.end();
  const exitCode = await awaitExit(child, SHUTDOWN_TIMEOUT_MS);
  if (exitCode !== 0) {
    fail(`Built stdio MCP server exited with code ${exitCode} after stdin end.`);
  }
  client.assertProtocolOnlyStdout();

  process.stdout.write("Built stdio MCP server passed handshake, tool listing, repository listing, PDF review, and stdin-termination exit smoke with an occupied HTTP port.\n");
} finally {
  if (child && child.exitCode === null && child.signalCode === null) {
    child.kill();
  }
  if (occupiedServer) {
    await occupiedServer.close();
  }
  await rm(tempRoot, { recursive: true, force: true });
}

function createStdioClient(target) {
  const messages = [];
  const waiters = [];
  const rawLines = [];
  let buffer = "";
  let failure = null;

  const fail = (error) => {
    if (!failure) {
      failure = error;
    }
    for (const waiter of waiters.splice(0)) {
      globalThis.clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };

  const acceptLine = (line) => {
    rawLines.push(line);
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      return;
    }
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch {
      fail(new Error(`Built stdio MCP server wrote non-protocol stdout: ${line}`));
      return;
    }
    for (let index = 0; index < waiters.length; index += 1) {
      const waiter = waiters[index];
      if (waiter.predicate(message)) {
        waiters.splice(index, 1);
        globalThis.clearTimeout(waiter.timer);
        waiter.resolve(message);
        return;
      }
    }
    messages.push(message);
  };

  target.stdout.on("data", (chunk) => {
    buffer += chunk.toString();
    let newlineIndex;
    while ((newlineIndex = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      acceptLine(line);
    }
  });
  target.stdin.on("error", (error) => fail(error));

  return {
    send(message) {
      target.stdin.write(`${JSON.stringify(message)}\n`);
    },
    awaitMessage(predicate, description) {
      if (failure) {
        return Promise.reject(failure);
      }
      for (let index = 0; index < messages.length; index += 1) {
        if (predicate(messages[index])) {
          return Promise.resolve(messages.splice(index, 1)[0]);
        }
      }
      return new Promise((resolve, reject) => {
        const waiter = { predicate, resolve, reject, timer: null };
        waiter.timer = globalThis.setTimeout(() => {
          const index = waiters.indexOf(waiter);
          if (index >= 0) {
            waiters.splice(index, 1);
          }
          reject(new Error(`Timed out waiting for ${description}.`));
        }, RESPONSE_TIMEOUT_MS);
        waiters.push(waiter);
      });
    },
    assertProtocolOnlyStdout() {
      if (failure) {
        throw failure;
      }
      for (const line of rawLines) {
        const trimmed = line.trim();
        if (trimmed.length === 0) {
          continue;
        }
        try {
          JSON.parse(trimmed);
        } catch {
          throw new Error(`Built stdio MCP server wrote non-protocol stdout: ${line}`);
        }
      }
    }
  };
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
    throw new Error("Could not reserve an HTTP port for stdio MCP smoke.");
  }
  return { port: address.port, close: () => closeServer(server) };
}

function closeServer(server) {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
}

function awaitExit(target, timeoutMs) {
  return new Promise((resolve, reject) => {
    const timer = globalThis.setTimeout(() => {
      reject(new Error(`Built stdio MCP server did not exit within ${timeoutMs}ms after stdin end.`));
    }, timeoutMs);
    target.once("error", (error) => {
      globalThis.clearTimeout(timer);
      reject(error);
    });
    target.once("exit", (exitCode) => {
      globalThis.clearTimeout(timer);
      resolve(exitCode);
    });
  });
}
