#!/usr/bin/env node

import { resolve } from "node:path";
import { AgentRunnerRunIdSchema, type AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import { CancelIntentStore, cancelIntentPath } from "../delegation/cancel-intent-store.js";
import { ControlPlaneStateStore } from "../delegation/control-plane-state-store.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { RunnerLockStore } from "../delegation/runner-lock-store.js";
import { AGENT_RUNNER_SUPERVISOR_STATE_PATH, DelegationSupervisorStore } from "../delegation/supervisor-store.js";
import { statusBindingMismatch } from "../runner/delegation-binding.js";
import { RootRegistry } from "../services/root-registry.js";
import { WritePolicy } from "../services/write-policy.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { isDirectCliEntry } from "./entrypoint.js";

const USAGE = "Usage: run-codex-cancel --config <path> --repo <repo_id> --run <run_id> [--clear-admission-block]";
const VALUE_OPTIONS: Record<string, true> = { "--config": true, "--repo": true, "--run": true };
/** Bounded, explicit operator actions that carry no value of their own. */
const FLAG_OPTIONS: Record<string, true> = { "--clear-admission-block": true };

const TERMINAL_STATUSES: Partial<Record<AgentRunnerStatus["status"], true>> = {
  completed: true,
  failed: true,
  blocked_policy: true,
  blocked_verification: true,
  timed_out: true,
  canceled: true,
  committed: true
};

type LeaseState = "live" | "none" | "stale";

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
    const repo = registry.get(options.repoId);
    const { root } = repo;
    // A unified cancellation may write only to a currently opted-in root. It
    // still needs no working upstream executable, even after a worker failure.
    const workspaceConfig = process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
    if (workspaceConfig !== undefined) {
      const runner = registry.delegationRunner;
      if (workspaceConfig !== options.configPath || !runner?.enabled || !runner.repos.includes(options.repoId)) {
        throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "This repository is not enabled for the Delegation runner.");
      }
      new WritePolicy(repo.writes).assertAllowed({
        path: options.clearAdmissionBlock ? AGENT_RUNNER_SUPERVISOR_STATE_PATH : cancelIntentPath(options.runId),
        bytes: 0,
        action: "write"
      });
    }

    // The admission-block clear is an operator reconciliation, not a stop
    // request: it reads and writes no run artifact, reads no lease, and never
    // contacts the upstream. The repository's supervisor record is the only
    // artifact it consults, and the run is "known" exactly while it is listed
    // as blocked there.
    if (options.clearAdmissionBlock) {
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

    const runStore = new DelegationRunStore(root);
    const run = await runStore.readRun(options.runId);
    const status = await runStore.readStatus(options.runId);
    if (workspaceConfig !== undefined && (run.repo_id !== options.repoId || (status && statusBindingMismatch(options, run, status)))) {
      throw new RepoReaderError("RUNNER_POLICY_BLOCKED", "The run does not match the selected repository and run ID.");
    }
    const lease = await readLeaseState(root, options.repoId, options.runId);

    if (status !== undefined && TERMINAL_STATUSES[status.status] === true) {
      stdout(JSON.stringify({
        repo_id: options.repoId,
        run_id: options.runId,
        status: status.status,
        cancel_state: "already_terminal",
        lease
      }));
      return 0;
    }

    if (status === undefined || status.status === "pending") {
      // A locally unsubmitted run has no runner turn to stop. The transition
      // that marks such a run canceled belongs to the process that owns
      // submission, so this stage writes nothing.
      stdout(JSON.stringify({
        repo_id: options.repoId,
        run_id: options.runId,
        status: status?.status ?? null,
        cancel_state: "not_submitted",
        lease
      }));
      return 0;
    }

    const binding = await new ControlPlaneStateStore(root).read(options.repoId, options.runId);
    const record = await new CancelIntentStore(root).requestCancel({
      repoId: options.repoId,
      runId: options.runId,
      reason: "cancel_requested",
      operationId: binding?.operation_id ?? null
    });
    stdout(JSON.stringify({
      repo_id: options.repoId,
      run_id: options.runId,
      status: status.status,
      cancel_state: record.state,
      reason: record.reason,
      requested_at: record.requested_at,
      lease
    }));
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

async function readLeaseState(root: string, repoId: string, runId: string): Promise<LeaseState> {
  const store = new RunnerLockStore(root);
  const lock = await store.read(repoId, runId);
  if (lock === undefined) return "none";
  return store.isStale(lock) ? "stale" : "live";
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
