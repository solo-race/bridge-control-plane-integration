#!/usr/bin/env node
import { BUILD } from "../runtime/build.js";

import { isDirectCliEntry } from "../cli/entrypoint.js";
import { resolveConfigPath } from "../config/store.js";
import { CliUsageError, controlPlaneOption, parseRunOptions } from "../cli/run-options.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { redactDiagnostic } from "../runtime/diagnostics.js";
import { toRepoReaderError } from "../runtime/errors.js";
import { DelegationRunnerDaemon } from "./runner-daemon.js";
import { resolveRunnerStartup } from "./runner-config.js";

const USAGE = "Usage: run-codex-runner [--config <path>] [--control-plane <absolute-path>]";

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
  if (argv.length === 1 && argv[0] === "--version") {
    stdout(JSON.stringify(BUILD));
    return 0;
  }
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  try {
    const { values } = parseRunOptions(argv, { valueOptions: ["--config", "--control-plane"] });
    const controlPlaneExecutablePath = controlPlaneOption(values);
    const startup = await resolveRunnerStartup({
      configPath: resolveConfigPath({ cliConfigPath: values.get("--config"), env, cwd }),
      ...(controlPlaneExecutablePath === undefined ? {} : { controlPlaneExecutablePath })
    });
    if (!startup.enabled) {
      if (startup.reason === "missing_configuration"
        && !values.has("--config") && !env.GPT_REPO_CONFIG && !env.REPO_READER_CONFIG) {
        throw new CliUsageError("Missing required option: --config.");
      }
      stdout(JSON.stringify({ status: "disabled", reason: startup.reason }));
      return 0;
    }

    const daemon = new DelegationRunnerDaemon({ startup, io: { stderr } });
    const releaseSignalHandlers = directEntry ? registerStopHandlers(daemon) : undefined;
    try {
      const result = await daemon.run();
      if (directEntry) serviceEvent("runner_exit", { exit_code: 0, reason: result.stopReason });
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
    if (directEntry && toRepoReaderError(error).code === "INTERNAL_ERROR") serviceEvent("runner_failed", {}, error);
    stderr(`Error: ${redactDiagnostic(toRepoReaderError(error).message).slice(0, 512)}`);
    return 1;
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

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runRunnerMain(process.argv.slice(2));
  process.exitCode = code;
}
