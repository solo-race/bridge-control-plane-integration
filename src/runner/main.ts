#!/usr/bin/env node

import { access } from "node:fs/promises";
import { isAbsolute } from "node:path";
import { isDirectCliEntry } from "../cli/entrypoint.js";
import { resolveConfigPath } from "../config/store.js";
import { hasControlCharacters } from "../config/schema.js";
import { toRepoReaderError } from "../runtime/errors.js";
import { DelegationRunnerDaemon } from "./runner-daemon.js";
import { resolveRunnerStartup } from "./runner-config.js";

const USAGE = "Usage: run-codex-runner [--config <path>] [--control-plane <absolute-path>]";
const VALUE_OPTIONS = ["--config", "--control-plane"];

export type RunnerMainIo = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

/**
 * Start the Delegation runner daemon from the bounded CLI surface.
 *
 * Only a configuration path and an absolute control-plane executable are
 * accepted. Roots, shell commands, command arrays, and environment dictionaries
 * stay in the reviewed configuration document; missing configuration resolves to
 * a disabled startup that creates no artifacts and starts no upstream process.
 */
export async function runRunnerMain(argv: string[], io: RunnerMainIo = {}): Promise<number> {
  const directEntry = isDirectCliEntry(import.meta.url, process.argv[1]);
  const cwd = io.cwd ?? process.cwd();
  const env = io.env ?? process.env;
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  try {
    const values = parseArguments(argv);
    if (!await hasConfigurationSource(values, env, cwd)) {
      throw new CliUsageError("Missing required option: --config.");
    }

    const controlPlaneExecutablePath = values.get("--control-plane");
    const startup = await resolveRunnerStartup({
      configPath: resolveConfigPath({ cliConfigPath: values.get("--config"), env, cwd }),
      ...(controlPlaneExecutablePath === undefined ? {} : { controlPlaneExecutablePath })
    });
    if (!startup.enabled) {
      stdout(JSON.stringify({ status: "disabled", reason: startup.reason }));
      return 0;
    }

    const daemon = new DelegationRunnerDaemon({ startup });
    const releaseSignalHandlers = directEntry ? registerStopHandlers(daemon) : undefined;
    try {
      const result = await daemon.run();
      stdout(JSON.stringify({ status: "stopped", stop_reason: result.stopReason, passes: result.passes }));
      return 0;
    } finally {
      releaseSignalHandlers?.();
    }
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr(`Error: ${error.message}`);
      stderr(USAGE);
      return 2;
    }
    // Bounded failure: the normalized message already carries only the reason
    // and the bounded field name of the rejected configuration.
    stderr(`Error: ${toRepoReaderError(error).message}`);
    return 1;
  }
}

function parseArguments(argv: string[]): Map<string, string> {
  const values = new Map<string, string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      throw new CliUsageError(`Unexpected positional argument: ${argument}`);
    }

    const separator = argument.indexOf("=");
    const name = separator < 0 ? argument : argument.slice(0, separator);
    if (!VALUE_OPTIONS.includes(name)) {
      throw new CliUsageError(`Unknown option: ${name}`);
    }
    if (values.has(name)) {
      throw new CliUsageError(`Duplicate option: ${name}`);
    }

    let value: string;
    if (separator >= 0) {
      value = argument.slice(separator + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`Missing value for ${name}.`);
      }
      value = next;
      index += 1;
    }
    if (!value || hasControlCharacters(value)) {
      throw new CliUsageError(`Invalid value for ${name}.`);
    }
    values.set(name, value);
  }

  const controlPlaneExecutablePath = values.get("--control-plane");
  if (controlPlaneExecutablePath !== undefined && !isAbsolute(controlPlaneExecutablePath)) {
    throw new CliUsageError("Invalid value for --control-plane; an absolute path is required.");
  }
  return values;
}

/**
 * A bare invocation without `--config`, without an environment binding, and
 * without a repository-local default has no configuration source at all, so it
 * reports the missing option instead of starting against an implicit file. An
 * explicitly resolved path that is absent still resolves to a disabled startup.
 */
async function hasConfigurationSource(
  values: Map<string, string>,
  env: NodeJS.ProcessEnv,
  cwd: string
): Promise<boolean> {
  if (values.has("--config") || env.GPT_REPO_CONFIG || env.REPO_READER_CONFIG) {
    return true;
  }
  try {
    await access(resolveConfigPath({ env, cwd }));
    return true;
  } catch {
    return false;
  }
}

/** Stop the daemon on operator signals; only the direct entry owns process signals. */
function registerStopHandlers(daemon: DelegationRunnerDaemon): () => void {
  const stopOnSignal = (): void => {
    daemon.requestStop("signal");
  };
  process.on("SIGINT", stopOnSignal);
  process.on("SIGTERM", stopOnSignal);
  return () => {
    process.off("SIGINT", stopOnSignal);
    process.off("SIGTERM", stopOnSignal);
  };
}

class CliUsageError extends Error {}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runRunnerMain(process.argv.slice(2));
  process.exitCode = code;
}
