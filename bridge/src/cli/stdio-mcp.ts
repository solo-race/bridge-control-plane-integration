#!/usr/bin/env node

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "node:util";
import { STDIO_SERVER_INSTRUCTIONS } from "../instructions.js";
import { createMcpServer } from "../register.js";
import { createRuntimeContext, resolveLocalConfigPath } from "../runtime/bootstrap.js";
import type { RuntimeContext } from "../runtime/context.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { STDIO_TOOL_PROFILE, STDIO_TOOL_PROFILE_WITH_DELEGATION } from "../tools/stdio-tool-profile.js";
import { isDirectCliEntry } from "./entrypoint.js";

export const EXIT_SUCCESS = 0;
export const EXIT_SERVER_ERROR = 1;

/**
 * Structural stand-in for `process.stdin` so callers and tests can supply any
 * end/close-capable stream instead of a concrete TTY-backed ReadStream.
 */
export type StdinSource = {
  readonly readableEnded: boolean;
  readonly destroyed: boolean;
  on(event: "end" | "close", listener: () => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
};

export type StdioServerHandle = {
  context: RuntimeContext;
  server: McpServer;
  transport: StdioServerTransport;
};

/**
 * Start the native stdio MCP adapter over the canonical tool registry.
 *
 * Configuration resolution deliberately reuses `resolveLocalConfigPath`, so the
 * stdio process honors the same environment bindings and package-root fallback
 * as the direct local interface without adding a second configuration concept.
 */
export async function startStdioServer(
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
  enableDelegation = false
): Promise<StdioServerHandle> {
  const configPath = resolveLocalConfigPath(env, moduleUrl);
  const context = await createRuntimeContext(configPath);
  const server = createMcpServer(context, {
    instructions: STDIO_SERVER_INSTRUCTIONS,
    tools: enableDelegation ? STDIO_TOOL_PROFILE_WITH_DELEGATION : STDIO_TOOL_PROFILE
  });
  const transport = new StdioServerTransport();
  const reportProtocolError = (error: Error): void => {
    // Parser messages can contain fragments of the client's input. Report
    // the error type without copying the protocol payload to diagnostics.
    const code = (error as NodeJS.ErrnoException).code;
    console.error(typeof code === "string"
      ? `gpt-repo-stdio: stdin transport error (${code})`
      : "gpt-repo-stdio: invalid JSON-RPC message on stdin");
  };
  transport.onerror = reportProtocolError;
  await server.connect(transport);
  return { context, server, transport };
}

export function waitForStdinEnd(stdin: StdinSource = process.stdin): Promise<void> {
  if (stdin.readableEnded || stdin.destroyed) {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    const settle = (): void => {
      stdin.off("end", settle);
      stdin.off("close", settle);
      resolve();
    };
    stdin.on("end", settle);
    stdin.on("close", settle);
  });
}

export async function main(
  env: NodeJS.ProcessEnv = process.env,
  moduleUrl: string = import.meta.url,
  argv = process.argv.slice(2)
): Promise<number> {
  try {
    const { values } = parseArgs({
      args: argv,
      options: { "enable-delegation": { type: "boolean" } }
    });
    const { server } = await startStdioServer(env, moduleUrl, values["enable-delegation"]);
    await waitForStdinEnd();
    await server.close();
    return EXIT_SUCCESS;
  } catch (error) {
    const diagnostic: RepoReaderError = toRepoReaderError(error);
    console.error(`gpt-repo-stdio: ${redactSensitiveText(diagnostic.message)}`);
    return EXIT_SERVER_ERROR;
  }
}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  void main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
