import { readFile } from "node:fs/promises";
import process from "node:process";
import { createConnectorRuntime, ensureReadableConfig } from "./connector-runtime.mjs";
import { resolvePnpmDevCommand } from "./platform-command.mjs";

const DEFAULT_CONFIG_PATH = "./config.local.json";
const DEFAULT_PORT = "8787";
const DEFAULT_PROFILE = "gpt-repo-local";
const runtime = createConnectorRuntime();

async function loadDotEnv(path) {
  let raw;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isNotFoundError(error)) {
      return;
    }
    throw error;
  }

  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#") || !trimmed.includes("=")) {
      continue;
    }
    const [key, ...valueParts] = trimmed.split("=");
    if (!key || process.env[key] !== undefined) {
      continue;
    }
    process.env[key] = unquoteEnvValue(valueParts.join("="));
  }
}

function unquoteEnvValue(value) {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith("\"") && trimmed.endsWith("\"")) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function ensureRequiredEnv(name) {
  if (!process.env[name]) {
    globalThis.console.error(`Missing ${name}. Add it to .env or export it before running pnpm run connect:secure.`);
    process.exit(1);
  }
}

function envValue(primaryName, legacyName, fallback) {
  const primary = process.env[primaryName];
  if (primary && primary.trim() !== "") {
    return primary;
  }
  const legacy = legacyName ? process.env[legacyName] : undefined;
  if (legacy && legacy.trim() !== "") {
    return legacy;
  }
  return fallback;
}

function startProcesses() {
  const tunnelClientBin = envValue("TUNNEL_CLIENT_BIN", undefined, "tunnel-client");
  const tunnelClientProfile = envValue("TUNNEL_CLIENT_PROFILE", undefined, DEFAULT_PROFILE);
  const configPath = envValue("GPT_REPO_CONFIG", "REPO_READER_CONFIG", DEFAULT_CONFIG_PATH);
  const port = envValue("PORT", undefined, DEFAULT_PORT);
  const logFormat = envValue("GPT_REPO_LOG_FORMAT", "REPO_READER_LOG_FORMAT", "pretty");

  globalThis.console.log("Starting GPT Repo MCP and OpenAI Secure MCP Tunnel.");
  globalThis.console.log(`Running: tunnel-client run --profile ${tunnelClientProfile}`);
  globalThis.console.log("Open ChatGPT connector settings, choose Tunnel, and select the configured tunnel while this process is running.");
  globalThis.console.log(`Tunnel profile: ${tunnelClientProfile}`);
  globalThis.console.log(`Local MCP URL: http://127.0.0.1:${port}/mcp`);

  const mcpCommand = resolvePnpmDevCommand();
  runtime.start(mcpCommand.command, mcpCommand.args, "mcp", {
    env: {
      ...process.env,
      GPT_REPO_CONFIG: configPath,
      REPO_READER_CONFIG: configPath,
      PORT: port,
      GPT_REPO_LOG_FORMAT: logFormat,
      REPO_READER_LOG_FORMAT: logFormat
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  runtime.start(tunnelClientBin, ["run", "--profile", tunnelClientProfile], "tunnel", {
    env: process.env,
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function handleShutdown(signal) {
  runtime.shutdown(signal, "Shutting down MCP server and secure tunnel.");
}

function isNotFoundError(error) {
  return Boolean(
    error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === "ENOENT"
  );
}

process.on("SIGINT", () => handleShutdown("SIGINT"));
process.on("SIGTERM", () => handleShutdown("SIGTERM"));

await loadDotEnv(".env");
await ensureReadableConfig(envValue("GPT_REPO_CONFIG", "REPO_READER_CONFIG", DEFAULT_CONFIG_PATH));
ensureRequiredEnv("CONTROL_PLANE_API_KEY");
startProcesses();
