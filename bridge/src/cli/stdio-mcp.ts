#!/usr/bin/env node
import { BUILD } from "../runtime/build.js";

import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { parseArgs } from "node:util";
import { STDIO_SERVER_INSTRUCTIONS } from "../instructions.js";
import { createMcpServer } from "../register.js";
import { createRuntimeContext, resolveLocalConfigPath } from "../runtime/bootstrap.js";
import { toRepoReaderError } from "../runtime/errors.js";
import { redactSensitiveText } from "../runtime/result-envelope.js";
import { STDIO_TOOL_PROFILE, STDIO_TOOL_PROFILE_WITH_DELEGATION } from "../tools/stdio-tool-profile.js";
import { isDirectCliEntry } from "./entrypoint.js";

/**
 * Start the native stdio MCP adapter over the canonical tool registry.
 *
 * Configuration resolution deliberately reuses `resolveLocalConfigPath`, so the
 * stdio process honors the same environment bindings and package-root fallback
 * as the direct local interface without adding a second configuration concept.
 */
async function startStdioServer(enableDelegation: boolean) {
  const configPath = resolveLocalConfigPath(process.env, import.meta.url);
  const context = await createRuntimeContext(configPath);
  const server = createMcpServer(context, {
    instructions: STDIO_SERVER_INSTRUCTIONS,
    tools: enableDelegation ? STDIO_TOOL_PROFILE_WITH_DELEGATION : STDIO_TOOL_PROFILE
  });
  const transport = new StdioServerTransport();
  transport.onerror = (error) => {
    // Parser messages can contain fragments of the client's input. Report
    // the error type without copying the protocol payload to diagnostics.
    const code = (error as NodeJS.ErrnoException).code;
    console.error(typeof code === "string"
      ? `gpt-repo-stdio: stdin transport error (${code})`
      : "gpt-repo-stdio: invalid JSON-RPC message on stdin");
  };
  await server.connect(transport);
  return server;
}

function waitForStdinEnd(): Promise<void> {
  const { stdin } = process;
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

async function main(): Promise<number> {
  if (process.argv.length === 3 && process.argv[2] === "--version") {
    console.log(JSON.stringify(BUILD));
    return 0;
  }
  try {
    const { values } = parseArgs({
      options: { "enable-delegation": { type: "boolean", default: false } }
    });
    const server = await startStdioServer(values["enable-delegation"]);
    await waitForStdinEnd();
    await server.close();
    return 0;
  } catch (error) {
    const diagnostic = toRepoReaderError(error);
    console.error(`gpt-repo-stdio: ${redactSensitiveText(diagnostic.message)}`);
    return 1;
  }
}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  void main().then((exitCode) => {
    process.exitCode = exitCode;
  });
}
