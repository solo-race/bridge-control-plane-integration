#!/usr/bin/env node
import { BUILD } from "../runtime/build.js";

import { resolve } from "node:path";
import { AGENT_RUNNER_SUPERVISOR_STATE_PATH, DelegationSupervisorStore } from "../delegation/supervisor-store.js";
import { cancelCodexRun, cancellationPolicy, requestLocalCancellation } from "../runner/cancel-codex-run.js";
import { RootRegistry } from "../services/root-registry.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { isDirectCliEntry } from "./entrypoint.js";
import { CliUsageError, parseRunOptions, requiredValue, runIdentity, type RunCodexCliIo } from "./run-options.js";

const USAGE = "Usage: run-codex-cancel --config <path> --repo <repo_id> --run <run_id> [--clear-admission-block]";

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
  io: RunCodexCliIo = {}
): Promise<number> {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  if (argv.length === 1 && argv[0] === "--version") {
    stdout(JSON.stringify(BUILD));
    return 0;
  }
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

function parseArguments(argv: string[], cwd: string) {
  const { values, flags } = parseRunOptions(argv, {
    valueOptions: ["--config", "--repo", "--run"],
    flagOptions: ["--clear-admission-block"]
  });
  const configPath = resolve(cwd, requiredValue(values, "--config"));
  return { configPath, ...runIdentity(values), clearAdmissionBlock: flags.has("--clear-admission-block") };
}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runCodexCancelCli(process.argv.slice(2));
  process.exitCode = code;
}
