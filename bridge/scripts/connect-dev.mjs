import { resolveConfigPath } from "../src/config/path.mjs";
import { randomBytes } from "node:crypto";
import process from "node:process";
import { createConnectorRuntime, ensureReadableConfig } from "./connector-runtime.mjs";
import {
  resolveNgrokTunnelCommand,
  resolvePnpmDevCommand
} from "./platform-command.mjs";

const PORT = "8787";
const NGROK_API_URL = "http://127.0.0.1:4040/api/tunnels";
const publicPathToken = randomBytes(16).toString("hex");
const runtime = createConnectorRuntime();

function sleep(ms) {
  return new Promise((resolve) => {
    globalThis.setTimeout(resolve, ms);
  });
}

function printChatGptUrl(publicUrl) {
  const normalized = publicUrl.replace(/\/$/, "");
  globalThis.console.log(`ChatGPT MCP URL: ${normalized}/t/${publicPathToken}/mcp`);
  globalThis.console.log(
    "This is guess-resistance only, not authentication. Anyone with the full URL can reach the endpoint while the tunnel is running. Stop with Ctrl+C when done."
  );
}

async function readNgrokHttpsUrl() {
  const response = await globalThis.fetch(NGROK_API_URL, { signal: globalThis.AbortSignal.timeout(500) });
  if (!response.ok) {
    return undefined;
  }
  const payload = await response.json();
  const tunnels = Array.isArray(payload?.tunnels) ? payload.tunnels : [];
  const httpsTunnel = tunnels.find((tunnel) => typeof tunnel?.public_url === "string" && tunnel.public_url.startsWith("https://"));
  return httpsTunnel?.public_url;
}

async function announceNgrokUrl() {
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const publicUrl = await readNgrokHttpsUrl();
      if (publicUrl) {
        printChatGptUrl(publicUrl);
        return;
      }
    } catch {
      // Retry while ngrok initializes its local API.
    }
    await sleep(500);
  }

  globalThis.console.log(
    `Could not auto-detect ngrok URL. Open http://127.0.0.1:4040 or look for the HTTPS forwarding URL in [tunnel] output and append /t/${publicPathToken}/mcp.`
  );
}

async function startProcesses() {
  globalThis.console.log("Use the HTTPS ngrok URL with the printed /t/<token>/mcp path in ChatGPT Developer Mode.");

  const mcpCommand = resolvePnpmDevCommand();
  runtime.start(mcpCommand.command, mcpCommand.args, "mcp", {
    env: {
      ...process.env,
      GPT_REPO_CONFIG: configFile,
      REPO_READER_CONFIG: configFile,
      PORT,
      GPT_REPO_PUBLIC_PATH_TOKEN: publicPathToken,
      REPO_READER_PUBLIC_PATH_TOKEN: publicPathToken
    },
    stdio: ["ignore", "pipe", "pipe"]
  });

  try {
    const existingTunnel = await readNgrokHttpsUrl();
    if (existingTunnel) {
      globalThis.console.log("Reusing existing ngrok tunnel.");
      printChatGptUrl(existingTunnel);
      return;
    }
  } catch {
    // No reusable tunnel detected yet.
  }

  const tunnelCommand = resolveNgrokTunnelCommand(PORT);
  const tunnel = runtime.start(tunnelCommand.command, tunnelCommand.args, "tunnel", {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });

  if (tunnel) void announceNgrokUrl();
}

function handleShutdown(signal) {
  runtime.shutdown(signal, "Shutting down MCP server and tunnel.");
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));

const configFile = resolveConfigPath({ env: process.env, cwd: process.cwd() });
await ensureReadableConfig(configFile);
await startProcesses();
