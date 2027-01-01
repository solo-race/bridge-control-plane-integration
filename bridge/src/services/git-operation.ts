import { lstat, readFile, realpath, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import {
  GitOperationResultSchema, type GitOperationInput, type GitOperationResult, type GitStartInput
} from "../contracts/git-remote.contract.js";
import { hasShipOperations } from "../policies/operations-defaults.js";
import { redactDiagnostic } from "../runtime/diagnostics.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, directoryId, isAlreadyExistsError, isNotFoundError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { GitRemoteService } from "./git-remote-service.js";
import { OperationsPolicy } from "./operations-policy.js";
import { parseReceiptJson, ReceiptError, receiptDirectory, receiptExists, receiptIssue } from "./receipt-storage.js";
import type { RepositoryBinding, RootRegistry } from "./root-registry.js";

const UNCONFIRMED = "Check local and remote state before any new action. Do not retry blindly.";
const RESERVED = "Git operation ID already reserved. Use repo_git_operation; no new action started.";
type ReceiptDestination = { directory: string; identity: string; result: string };

function receiptPaths(directory: string, root: string, { repo_id, operation_id }: GitOperationInput) {
  const base = join(directory, sha256(JSON.stringify([root, repo_id, operation_id])));
  return { claim: base + ".json", result: base + ".result.json" };
}

function confirmsRequest({ request, result }: GitOperationResult) {
  if (!result || result.remote !== (request.remote ?? "origin")) return false;
  if (request.branch !== undefined && result.branch !== request.branch) return false;
  if (request.action === "push") return "source_sha" in result;
  if (request.action === "pull") return "local_branch" in result;
  return !("source_sha" in result) && !("local_branch" in result)
    && result.branch === request.branch && Boolean(result.fetched_sha) === Boolean(request.branch);
}

function receiptFailure(error: unknown, reservation: boolean) {
  const issue = receiptIssue(error);
  const message = issue === "PATH_REJECTED"
    ? "Git receipts must be regular files outside all registered repositories."
    : issue === "INVALID" ? "Git receipt is damaged or does not match this operation."
      : issue === "UNAVAILABLE" ? "Git receipt storage is unavailable." : "Internal Git receipt failure.";
  if (issue === "INTERNAL_ERROR") serviceEvent("git_receipt_internal_error", {}, error);
  return new RepoReaderError(issue === "INTERNAL_ERROR" ? "INTERNAL_ERROR" : "GIT_ERROR",
    message + (reservation ? " No action started." : " " + UNCONFIRMED),
    { diagnostics: { reason: `GIT_RECEIPT_${issue}` } });
}

export async function startGitOperation(registry: RootRegistry, input: GitStartInput): Promise<GitOperationResult> {
  const { repo_id, operation_id, request, timeout_ms = 900_000 } = input;
  const binding = registry.bind(repo_id);
  binding.assertCurrent();
  const { root, operations } = binding.repo;
  if (!hasShipOperations(operations)) {
    throw new RepoReaderError("OPERATIONS_DISABLED", "Git remote actions require ship mode.");
  }
  if (request.action === "push") new OperationsPolicy(operations).assertPushAllowed(request.force);
  let destination: ReceiptDestination;
  let receipt: GitOperationResult;
  try {
    const directory = (await receiptDirectory(registry, "git", true))!;
    const identity = directoryId(await lstat(directory, { bigint: true }));
    if (!identity) throw new ReceiptError("PATH_REJECTED");
    const { claim, result } = receiptPaths(directory, root, input);
    if (await receiptExists(result) || await receiptExists(claim)) throw new RepoReaderError("GIT_ERROR", RESERVED);
    const started = Date.now();
    receipt = {
      repo_id, operation_id, request, status: "running",
      started_at: new Date(started).toISOString(), deadline_at: new Date(started + timeout_ms).toISOString()
    };
    // Exclusive creation is the claim, including across independent Bridge processes.
    // Never delete or overwrite an existing claim to recover from an ambiguous write.
    await writeFile(claim, JSON.stringify(receipt), { mode: 0o600, flag: "wx", flush: true }).catch(error => {
      if (isAlreadyExistsError(error)) throw new RepoReaderError("GIT_ERROR", RESERVED);
      throw error;
    });
    destination = { directory, identity, result };
  } catch (error) {
    if (error instanceof RepoReaderError) throw error;
    throw receiptFailure(error, true);
  }
  // This opt-in operation outlives the initiating MCP request, not the Bridge.
  void execute(binding, destination, receipt).catch(error =>
    serviceEvent("git_receipt_write_failed", { repo_id, operation_id, reason: receiptIssue(error) }, error));
  return receipt;
}

async function execute(
  binding: RepositoryBinding, { directory, identity, result }: ReceiptDestination,
  receipt: GitOperationResult
): Promise<void> {
  const { repo_id, request } = receipt;
  const remaining = Date.parse(receipt.deadline_at) - Date.now();
  const signal = AbortSignal.timeout(Math.max(0, remaining));
  const finished = { ...receipt };
  try {
    if (remaining <= 0) throw new RepoReaderError("GIT_ERROR", "Git deadline expired before launch.");
    const git = new GitRemoteService(binding, signal, remaining);
    switch (request.action) {
      case "fetch": finished.result = await git.fetch({ ...request, repo_id }); break;
      case "pull": finished.result = await git.pull({ ...request, repo_id }); break;
      case "push": finished.result = await git.push({ ...request, repo_id }); break;
    }
    finished.status = "succeeded";
  } catch (error) {
    const failure = error instanceof RepoReaderError ? error : undefined;
    if (!failure) serviceEvent("git_operation_internal_error", { repo_id, operation_id: receipt.operation_id }, error);
    const timedOut = signal.aborted || remaining <= 0 || failure?.diagnostics.timed_out;
    finished.status = !failure || timedOut || failure.diagnostics.outcome_unknown ? "unknown" : "failed";
    finished.error = {
      code: timedOut ? "GIT_TIMEOUT" : failure?.code ?? "INTERNAL_ERROR", retryable: false,
      message: timedOut ? "Git timed out. " + UNCONFIRMED : failure ? redactDiagnostic(failure.message) : UNCONFIRMED
    };
  }
  finished.completed_at = new Date().toISOString();
  // Publish once to a new name: Windows can refuse to replace the claim
  // while a concurrent status query holds it open.
  // A long-running action must not publish through a replaced parent or recreate
  // a vanished claim directory. The Git action is never rerun on receipt loss.
  if (relative(directory, await realpath(directory)) || directoryId(await lstat(directory, { bigint: true })) !== identity) {
    throw new ReceiptError("PATH_REJECTED");
  }
  await receiptExists(result);
  await atomicWriteFile(result, JSON.stringify(finished), 0o600, { createParents: false });
}

export async function readGitOperation(registry: RootRegistry, input: GitOperationInput): Promise<GitOperationResult> {
  const { root } = registry.get(input.repo_id);
  async function read(path: string) {
    try {
      if (await receiptExists(path)) return await readFile(path, "utf8");
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
    }
  }
  let receipt: GitOperationResult | undefined;
  try {
    const directory = await receiptDirectory(registry, "git");
    if (directory) {
      const { claim, result } = receiptPaths(directory, root, input);
      const terminal = await read(result);
      const raw = terminal ?? await read(claim);
      if (raw !== undefined) {
        const parsed = GitOperationResultSchema.safeParse(parseReceiptJson(raw));
        if (!parsed.success || parsed.data.repo_id !== input.repo_id || parsed.data.operation_id !== input.operation_id) {
          throw new ReceiptError("INVALID");
        }
        receipt = parsed.data;
        // The claim is only a reservation, not outcome evidence. A terminal
        // record must include evidence for the status it claims.
        const { status, completed_at, result: outcome, error } = receipt;
        if (terminal === undefined
          ? status !== "running" || completed_at || outcome || error
          : status === "running" || !completed_at || (status === "succeeded"
            ? error || !confirmsRequest(receipt)
            : outcome || !error || !/^[A-Z][A-Z0-9_]{0,79}$/.test(error.code))) {
          throw new ReceiptError("INVALID");
        }
      }
    }
  } catch (error) {
    throw receiptFailure(error, false);
  }
  if (!receipt) throw new RepoReaderError("GIT_ERROR",
    "No verifiable Git receipt for this repository and operation ID. " + UNCONFIRMED,
    { diagnostics: { reason: "GIT_RECEIPT_MISSING" } });
  if (receipt.error) receipt.error.message = redactDiagnostic(receipt.error.message);
  // A crash or failed terminal write does not tell us whether the remote changed.
  if (receipt.status === "running" && Date.now() >= Date.parse(receipt.deadline_at)) {
    return { ...receipt, status: "unknown", error: { code: "GIT_RECEIPT_MISSING", message: UNCONFIRMED, retryable: false } };
  }
  return receipt;
}
