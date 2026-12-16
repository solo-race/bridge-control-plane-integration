#!/usr/bin/env node

import { isAbsolute, resolve } from "node:path";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { resolveRunnerStartup } from "../runner/runner-config.js";
import { runSingleDelegation } from "../runner/single-run-entrypoint.js";
import { isDirectCliEntry } from "./entrypoint.js";

const MAX_CALL_TIMEOUT_MS = 300_000;
const USAGE = "Usage: run-codex-task --repo <repo_id> --run <run_id> --control-plane <absolute-path> --config <path> [--call-timeout-ms <1..300000>]";

export type RunCodexTaskCliIo = {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

export async function runCodexTaskCli(
  argv: string[],
  io: RunCodexTaskCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const options = parseArguments(argv, io.cwd ?? process.cwd());
    // Unified execution uses the same validated, opt-in snapshot as the daemon.
    // The standalone compatibility command still requires an explicit executable.
    const startup = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG === undefined ? undefined : await resolveRunnerStartup({
      configPath: options.configPath,
      controlPlaneExecutablePath: options.executablePath
    });
    if (startup && (!startup.enabled || !startup.settings.repoIds.includes(options.repoId))) {
      throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for the Delegation runner.");
    }
    const executablePath = startup?.settings.controlPlane.executablePath ?? options.executablePath;
    if (!executablePath) throw new CliUsageError("Missing required option: --control-plane.");
    const result = await runSingleDelegation({
      ...options,
      executablePath,
      callTimeoutMs: options.callTimeoutMs ?? startup?.settings.controlPlane.callTimeoutMs
    }, startup?.registry);
    stdout(JSON.stringify(result));
    if (result.stopReason === "completed_observed") {
      return result.status === "completed" ? 0 : 1;
    }
    if (result.stopReason === "terminal") {
      return result.status === "completed" || result.status === "committed" ? 0 : 1;
    }
    return result.stopReason === "failed" || result.stopReason === "canceled" ? 1 : 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr(`Error: ${error.message}`);
      stderr(USAGE);
      return 2;
    }
    const normalized = toRepoReaderError(error);
    stderr(`Error: ${normalized.message}`);
    return 1;
  }
}

function parseArguments(argv: string[], cwd: string) {
  const values = new Map<string, string>();
  const valueOptions = new Set(["--repo", "--run", "--control-plane", "--config", "--call-timeout-ms"]);

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      throw new CliUsageError(`Unexpected positional argument: ${argument}`);
    }

    const separator = argument.indexOf("=");
    const name = separator < 0 ? argument : argument.slice(0, separator);
    if (!valueOptions.has(name)) {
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
    if (!value || /[\0\r\n]/.test(value)) {
      throw new CliUsageError(`Invalid value for ${name}.`);
    }
    values.set(name, value);
  }

  const repoId = requiredValue(values, "--repo");
  if (repoId.length > 200) {
    throw new CliUsageError("Invalid value for --repo.");
  }

  const runId = requiredValue(values, "--run");
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw new CliUsageError("Invalid value for --run.");
  }

  const executablePath = values.get("--control-plane");
  if (executablePath !== undefined && !isAbsolute(executablePath)) {
    throw new CliUsageError("Invalid value for --control-plane; an absolute path is required.");
  }

  const configPath = resolve(cwd, requiredValue(values, "--config"));
  const timeoutText = values.get("--call-timeout-ms");
  const callTimeoutMs = timeoutText === undefined ? undefined : parseCallTimeout(timeoutText);

  return {
    configPath,
    repoId,
    runId,
    executablePath,
    ...(callTimeoutMs === undefined ? {} : { callTimeoutMs })
  };
}

function requiredValue(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) {
    throw new CliUsageError(`Missing required option: ${name}.`);
  }
  return value;
}

function parseCallTimeout(value: string): number {
  if (!/^\d+$/.test(value)) {
    throw new CliUsageError("Invalid value for --call-timeout-ms; use an integer from 1 to 300000.");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > MAX_CALL_TIMEOUT_MS) {
    throw new CliUsageError("Invalid value for --call-timeout-ms; use an integer from 1 to 300000.");
  }
  return parsed;
}

class CliUsageError extends Error {}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runCodexTaskCli(process.argv.slice(2));
  process.exitCode = code;
}
