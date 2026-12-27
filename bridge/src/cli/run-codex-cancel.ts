#!/usr/bin/env node

import { resolve } from "node:path";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { AGENT_RUNNER_SUPERVISOR_STATE_PATH, DelegationSupervisorStore } from "../delegation/supervisor-store.js";
import { cancelCodexRun, cancellationPolicy, requestLocalCancellation } from "../runner/cancel-codex-run.js";
import { RootRegistry } from "../services/root-registry.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { isDirectCliEntry } from "./entrypoint.js";

const USAGE = "Usage: run-codex-cancel --config <path> --repo <repo_id> --run <run_id> [--clear-admission-block]";
const VALUE_OPTIONS: Record<string, true> = { "--config": true, "--repo": true, "--run": true };
/** Bounded, explicit operator actions that carry no value of their own. */
const FLAG_OPTIONS: Record<string, true> = { "--clear-admission-block": true };

export type RunCodexCancelCliIo = {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

/**
 * Record durable stop intent for one approved run. This is a local,
 * lease-oblivious action: it never acquires, refreshes, or releases a run
 * lease, never writes lifecycle status, and never contacts the upstream
 * worker. Only the lease-holding runner process acts on the recorded intent.
 *
 * The entrypoint also carries the one bounded operator action the runner's
 * admission block waits for: `--clear-admission-block` removes a run id from
 * the repository's durable supervisor record, which is what allows replacement
 * work against that repository again. It reads and writes no run artifact
 * beyond the existing identity check, touches no lease, and never contacts the
 * upstream.
 */
export async function runCodexCancelCli(
  argv: string[],
  io: RunCodexCancelCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));
  try {
    const options = parseArguments(argv, io.cwd ?? process.cwd());
    const registry = await RootRegistry.fromFile(options.configPath);
    const { root } = registry.get(options.repoId);
    // A unified cancellation may write only to a currently opted-in root. It
    // still needs no working upstream executable, even after a worker failure.
    const workspaceConfig = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
    if (workspaceConfig !== undefined && workspaceConfig !== options.configPath) {
      throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for the Delegation runner.");
    }

    // The admission-block clear is an operator reconciliation, not a stop
    // request: it reads and writes no run artifact, reads no lease, and never
    // contacts the upstream. The repository's supervisor record is the only
    // artifact it consults, and the run is "known" exactly while it is listed
    // as blocked there.
    if (options.clearAdmissionBlock) {
      if (workspaceConfig !== undefined) {
        cancellationPolicy(registry, options.repoId).assertAllowed({
          path: AGENT_RUNNER_SUPERVISOR_STATE_PATH, bytes: 0, action: "write"
        });
      }
      const cleared = await new DelegationSupervisorStore(root).clearAdmissionBlock(options.runId);
      if (cleared.state === undefined) {
        stderr("Error: No runner supervisor record exists for this repository.");
        return 1;
      }
      if (!cleared.cleared) {
        stderr("Error: The run is not blocked for this repository.");
        return 1;
      }
      stdout(JSON.stringify({
        repo_id: options.repoId,
        run_id: options.runId,
        admission_block: "cleared",
        blocked_run_ids: cleared.state.blocked_run_ids
      }));
      return 0;
    }

    const input = { repo_id: options.repoId, run_id: options.runId };
    const receipt = workspaceConfig === undefined
      ? await requestLocalCancellation(root, input)
      : await cancelCodexRun(registry, input);
    stdout(JSON.stringify(receipt));
    return 0;
  } catch (error) {
    if (error instanceof CliUsageError) {
      stderr(`Error: ${error.message}`);
      stderr(USAGE);
      return 2;
    }
    stderr(`Error: ${toRepoReaderError(error).message}`);
    return 1;
  }
}

function parseArguments(
  argv: string[],
  cwd: string
): { configPath: string; repoId: string; runId: string; clearAdmissionBlock: boolean } {
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      throw new CliUsageError(`Unexpected positional argument: ${argument}`);
    }

    const separator = argument.indexOf("=");
    const name = separator < 0 ? argument : argument.slice(0, separator);

    if (Object.hasOwn(FLAG_OPTIONS, name)) {
      if (separator >= 0) {
        throw new CliUsageError(`Option ${name} takes no value.`);
      }
      if (flags.has(name)) {
        throw new CliUsageError(`Duplicate option: ${name}`);
      }
      flags.add(name);
      continue;
    }

    if (!Object.hasOwn(VALUE_OPTIONS, name)) {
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

  const configPath = resolve(cwd, requiredValue(values, "--config"));

  const repoId = requiredValue(values, "--repo");
  if (repoId.length > 200) {
    throw new CliUsageError("Invalid value for --repo.");
  }

  const runId = requiredValue(values, "--run");
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw new CliUsageError("Invalid value for --run.");
  }

  return { configPath, repoId, runId, clearAdmissionBlock: flags.has("--clear-admission-block") };
}

function requiredValue(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) {
    throw new CliUsageError(`Missing required option: ${name}.`);
  }
  return value;
}

class CliUsageError extends Error {}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runCodexCancelCli(process.argv.slice(2));
  process.exitCode = code;
}
