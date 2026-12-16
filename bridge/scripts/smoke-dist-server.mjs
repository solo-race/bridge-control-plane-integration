import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const START_TIMEOUT_MS = 5_000;
const POLL_INTERVAL_MS = 100;

const tempRoot = await mkdtemp(join(tmpdir(), "gpt-repo-dist-smoke-"));
const configPath = join(tempRoot, "config.json");
const token = "dist-smoke-fixture";
let child;

try {
  await writeFile(configPath, JSON.stringify({ repos: [], limits: {} }), "utf8");
  child = spawn(process.execPath, ["dist/server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GPT_REPO_CONFIG: configPath,
      GPT_REPO_HOST: "127.0.0.1",
      GPT_REPO_HTTP_MODE: "stateful",
      GPT_REPO_PUBLIC_PATH_TOKEN: token,
      PORT: "0"
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  let output = "";
  child.stdout.on("data", (chunk) => {
    output = appendBounded(output, chunk.toString());
  });
  child.stderr.on("data", (chunk) => {
    output = appendBounded(output, chunk.toString());
  });

  const origin = await waitForHealth(child, () => output);
  const client = new Client({ name: "dist-server-smoke", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new globalThis.URL(`${origin}/t/${token}/mcp`));
  try {
    await client.connect(transport, { timeout: START_TIMEOUT_MS });
    const result = await client.callTool({ name: "repo_list_roots", arguments: {} }, undefined, {
      timeout: START_TIMEOUT_MS
    });
    if (result.isError || !Array.isArray(result.structuredContent?.repos)) {
      throw new Error("Built HTTP MCP repo_list_roots call failed.");
    }
    await transport.terminateSession();
  } finally {
    await client.close();
  }
  process.stdout.write("Built server passed loopback /health and token-path MCP initialize, tools/call and session termination.\n");
} finally {
  await stopChild(child);
  await rm(tempRoot, { recursive: true, force: true });
}

async function waitForHealth(childProcess, readOutput) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (childProcess.exitCode !== null || childProcess.signalCode !== null) {
      throw new Error(`Built server exited before becoming healthy.\n${readOutput()}`.trim());
    }
    try {
      const origin = readOutput().match(/gpt-repo-mcp listening on (http:\/\/127\.0\.0\.1:\d+)\//)?.[1];
      if (origin) {
        const response = await globalThis.fetch(`${origin}/health`, {
          signal: globalThis.AbortSignal.timeout(500)
        });
        if (response.ok) {
          const body = await response.json();
          if (body?.ok === true && body?.name === "gpt-repo-mcp") {
            return origin;
          }
        }
      }
    } catch {
      // The process may still be starting.
    }
    await new Promise((resolve) => globalThis.setTimeout(resolve, POLL_INTERVAL_MS));
  }
  throw new Error(`Built server did not become healthy within ${START_TIMEOUT_MS}ms.\n${readOutput()}`.trim());
}

async function stopChild(childProcess) {
  if (!childProcess || childProcess.exitCode !== null || childProcess.signalCode !== null) {
    return;
  }
  childProcess.kill("SIGTERM");
  const stopped = await Promise.race([
    once(childProcess, "exit").then(() => true),
    new Promise((resolve) => globalThis.setTimeout(() => resolve(false), 1_500))
  ]);
  if (!stopped && childProcess.exitCode === null && childProcess.signalCode === null) {
    childProcess.kill("SIGKILL");
    await once(childProcess, "exit");
  }
}

function appendBounded(current, chunk) {
  const combined = current + chunk;
  return combined.length > 8_000 ? combined.slice(-8_000) : combined;
}
