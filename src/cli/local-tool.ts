#!/usr/bin/env node

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../../package.json" with { type: "json" };
import { createRuntimeContext, resolveLocalConfigPath } from "../runtime/bootstrap.js";
import { redactSensitiveText, createErrorEnvelope } from "../runtime/result-envelope.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { invokeTool } from "../runtime/direct-invoker.js";
import { toolRegistry } from "../tools/registry.js";

export const LOCAL_PROTOCOL_VERSION = 1 as const;
export const LOCAL_STDIN_MAX_BYTES = 2 * 1024 * 1024;
export const EXIT_SUCCESS = 0;
export const EXIT_TOOL_ERROR = 1;
export const EXIT_CLI_ERROR = 2;

type JsonObject = Record<string, unknown>;
type Output = {
  write(chunk: string): unknown;
  on?: (event: "error", listener: (error: unknown) => void) => unknown;
};

export type LocalCatalog = {
  protocol_version: typeof LOCAL_PROTOCOL_VERSION;
  package_version: string;
  tools: Array<{
    name: string;
    title: string;
    package: string;
    tier: string;
    annotations: Record<string, boolean>;
    required_capabilities: string[];
  }>;
};

export async function main(
  argv = process.argv.slice(2),
  env = process.env,
  input: AsyncIterable<Uint8Array | string> = process.stdin,
  stdout: Output = process.stdout,
  stderr: Output = process.stderr
): Promise<number> {
  const command = argv[0];

  try {
    if (command === "--version" && argv.length === 1) {
      stdout.write(`${packageJson.version}\n`);
      return EXIT_SUCCESS;
    }

    if (command === "catalog" && argv.length === 1) {
      writeJson(stdout, buildCatalog());
      return EXIT_SUCCESS;
    }

    if (command === "invoke" && argv.length === 2) {
      const toolName = argv[1];
      if (!toolName) {
        throw new RepoReaderError("VALIDATION_ERROR", "A tool name is required.");
      }
      const toolInput = await readBoundedJsonObject(input);
      const configPath = resolveLocalConfigPath(env, import.meta.url);
      const context = await createRuntimeContext(configPath);
      const result = await invokeTool(toolName, toolInput, context);
      writeJson(stdout, result);
      return result.isError ? EXIT_TOOL_ERROR : EXIT_SUCCESS;
    }

    throw new RepoReaderError(
      "VALIDATION_ERROR",
      "Usage: gpt-repo-local catalog | invoke <tool-name> | --version"
    );
  } catch (error) {
    const normalized = toRepoReaderError(error);
    writeBestEffort(stderr, `${redactSensitiveText(normalized.message)}\n`);
    if (command === "catalog" || command === "invoke") {
      writeBestEffort(stdout, `${JSON.stringify(createErrorEnvelope(normalized))}\n`);
    }
    return EXIT_CLI_ERROR;
  }
}

export function buildCatalog(): LocalCatalog {
  return {
    protocol_version: LOCAL_PROTOCOL_VERSION,
    package_version: packageJson.version,
    tools: toolRegistry.map((tool) => ({
      name: tool.name,
      title: tool.title,
      package: tool.package,
      tier: tool.tier,
      annotations: { ...tool.annotations },
      required_capabilities: [...tool.requiredCapabilities]
    }))
  };
}

export async function readBoundedJsonObject(
  input: AsyncIterable<Uint8Array | string>,
  maxBytes = LOCAL_STDIN_MAX_BYTES
): Promise<JsonObject> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of input) {
    const buffer = Buffer.from(chunk);
    totalBytes += buffer.byteLength;
    if (totalBytes > maxBytes) {
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Input exceeds the ${maxBytes}-byte limit.`);
    }
    chunks.push(buffer);
  }

  const raw = Buffer.concat(chunks).toString("utf8");
  if (raw.trim().length === 0) {
    throw new RepoReaderError("VALIDATION_ERROR", "stdin must contain one JSON object.");
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RepoReaderError("VALIDATION_ERROR", "stdin must contain exactly one valid JSON document.");
  }
  if (!isJsonObject(parsed)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Tool input must be a JSON object.");
  }
  return parsed;
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function writeJson(output: Output, value: unknown): void {
  output.write(`${JSON.stringify(value)}\n`);
}

function writeBestEffort(output: Output, value: string): void {
  try {
    output.write(value);
  } catch {
    // The consumer may have closed the pipe; the exit code remains authoritative.
  }
}

const entryPath = process.argv[1];
if (entryPath && fileURLToPath(import.meta.url) === resolve(entryPath)) {
  let outputClosed = false;
  if (typeof process.stdout.on === "function") {
    process.stdout.on("error", (error) => {
      handleStdoutError(error, () => {
        outputClosed = true;
        process.exitCode = EXIT_CLI_ERROR;
      });
    });
  }
  void main().then((exitCode) => {
    if (!outputClosed) {
      process.exitCode = exitCode;
    }
  });
}

export function handleStdoutError(error: unknown, onClosed: () => void): void {
  if (isClosedOutputError(error)) {
    onClosed();
    return;
  }
  throw error;
}

function isClosedOutputError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "EPIPE" || code === "ERR_STREAM_DESTROYED";
}
