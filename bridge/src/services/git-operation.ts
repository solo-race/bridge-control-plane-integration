import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { configExposureIssue } from "../config/store.js";
import {
  GitOperationResultSchema, type GitOperationInput, type GitOperationResult, type GitStartInput
} from "../contracts/git-remote.contract.js";
import { hasShipOperations } from "../policies/operations-defaults.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, isAlreadyExistsError, isNotFoundError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { GitRemoteService } from "./git-remote-service.js";
import { OperationsPolicy } from "./operations-policy.js";
import type { RootRegistry } from "./root-registry.js";

const UNCONFIRMED = "Check local and remote state before any new action. Do not retry blindly.";
const RESERVED = "Git operation ID already reserved. Use repo_git_operation; no new action started.";

function ignoreMissing(error: unknown) {
  if (!isNotFoundError(error)) throw error;
}

async function receiptPaths(registry: RootRegistry, { repo_id, operation_id }: GitOperationInput) {
  // Never put receipts inside the checkout: a pull must not replace its own evidence.
  const key = sha256(JSON.stringify([registry.get(repo_id).root, repo_id, operation_id]));
  const base = join(homedir(), ".local", "state", "codex-workspace", "git", key);
  const claim = base + ".json";
  const result = base + ".result.json";
  const roots = registry.list().map(repo => repo.root);
  if (await configExposureIssue(claim, roots) || await configExposureIssue(result, roots)) {
    throw new RepoReaderError("GIT_ERROR", "Git receipts must be outside all registered repositories.");
  }
  return { claim, result };
}

export async function startGitOperation(registry: RootRegistry, input: GitStartInput): Promise<GitOperationResult> {
  const { repo_id, operation_id, request, timeout_ms = 900_000 } = input;
  const { operations } = registry.get(repo_id);
  if (!hasShipOperations(operations)) {
    throw new RepoReaderError("OPERATIONS_DISABLED", "Git remote actions require ship mode.");
  }
  if (request.action === "push") new OperationsPolicy(operations).assertPushAllowed(request.force);
  const { claim, result } = await receiptPaths(registry, input);
  if (await lstat(result).catch(ignoreMissing)) throw new RepoReaderError("GIT_ERROR", RESERVED);
  await mkdir(dirname(claim), { recursive: true, mode: 0o700 });
  const started = Date.now();
  const receipt: GitOperationResult = {
    repo_id, operation_id, request, status: "running",
    started_at: new Date(started).toISOString(), deadline_at: new Date(started + timeout_ms).toISOString()
  };
  // Exclusive creation is the claim, including across independent Bridge processes.
  // Never delete or overwrite an existing claim to recover from an ambiguous write.
  try {
    await writeFile(claim, JSON.stringify(receipt), { mode: 0o600, flag: "wx", flush: true });
  } catch (error) {
    if (isAlreadyExistsError(error)) throw new RepoReaderError("GIT_ERROR", RESERVED);
    throw new RepoReaderError("GIT_ERROR", "Could not reserve a Git operation ID. No action started.");
  }
  // This opt-in operation outlives the initiating MCP request, not the Bridge.
  void execute(registry, result, receipt).catch(error =>
    serviceEvent("git_receipt_write_failed", { repo_id, operation_id }, error));
  return receipt;
}

async function execute(registry: RootRegistry, result: string, receipt: GitOperationResult): Promise<void> {
  const { repo_id, request } = receipt;
  const remaining = Date.parse(receipt.deadline_at) - Date.now();
  const signal = AbortSignal.timeout(Math.max(0, remaining));
  const finished = { ...receipt };
  try {
    const repo = registry.get(repo_id);
    const git = new GitRemoteService(() => registry.get(repo_id).root, new OperationsPolicy(repo.operations), signal, remaining);
    if (remaining <= 0) throw new RepoReaderError("GIT_ERROR", "Git deadline expired before launch.");
    switch (request.action) {
      case "fetch": finished.result = await git.fetch({ ...request, repo_id }); break;
      case "pull": finished.result = await git.pull({ ...request, repo_id }); break;
      case "push": finished.result = await git.push({ ...request, repo_id }); break;
    }
    finished.status = "succeeded";
  } catch (error) {
    const failure = error instanceof RepoReaderError ? error : undefined;
    const timedOut = signal.aborted || remaining <= 0 || failure?.diagnostics.timed_out;
    finished.status = !failure || timedOut || failure.diagnostics.outcome_unknown ? "unknown" : "failed";
    finished.error = {
      code: timedOut ? "GIT_TIMEOUT" : failure?.code ?? "GIT_ERROR", retryable: false,
      message: timedOut ? "Git timed out. " + UNCONFIRMED : failure?.message ?? UNCONFIRMED
    };
  }
  finished.completed_at = new Date().toISOString();
  // Publish once to a new name: Windows can refuse to replace the claim
  // while a concurrent status query holds it open.
  await atomicWriteFile(result, JSON.stringify(finished), 0o600);
}

export async function readGitOperation(registry: RootRegistry, input: GitOperationInput): Promise<GitOperationResult> {
  const { claim, result } = await receiptPaths(registry, input);
  let receipt: GitOperationResult;
  try {
    const raw = await readFile(result, "utf8").catch(ignoreMissing) ?? await readFile(claim, "utf8");
    receipt = GitOperationResultSchema.parse(JSON.parse(raw));
    if (receipt.repo_id !== input.repo_id || receipt.operation_id !== input.operation_id) throw new Error();
  } catch {
    throw new RepoReaderError("GIT_ERROR", "No verifiable Git receipt for this repository and operation ID. " + UNCONFIRMED);
  }
  // A crash or failed terminal write does not tell us whether the remote changed.
  if (receipt.status === "running" && Date.now() >= Date.parse(receipt.deadline_at)) {
    return { ...receipt, status: "unknown", error: { code: "GIT_RECEIPT_MISSING", message: UNCONFIRMED, retryable: false } };
  }
  return receipt;
}
