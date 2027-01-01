import { homedir } from "node:os";
import { join } from "node:path";
import { configExposureIssue } from "../config/store.js";
import { FileDeliverySchema, type DownloadFileInput, type DownloadFileResult } from "../contracts/file-transfer.contract.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { isArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { readBoundStatus } from "./agent-run-public-state.js";
import { readFilePrefix } from "./bounded-read.js";
import { createDelegationPathFilter } from "./codex-task-policy.js";
import { IgnoreEngine } from "./ignore-engine.js";
import type { RootRegistry } from "./root-registry.js";

type Delivery = NonNullable<DownloadFileResult["delivery"]>;
type Receipt = "last_prepared_chunk" | "last_error";
type Artifact = { registry: RootRegistry; key: string; digest: string };
const UNAVAILABLE = "DELIVERY_RECEIPT_UNAVAILABLE";

// Bind to the same public evidence as repo_codex_review, not a model report,
// caller-supplied hash, or a successful execution/commit/push assumption.
export async function bindRunFile(
  registry: RootRegistry, { repo_id, expected_sha256 }: DownloadFileInput, runId: string, path: string
): Promise<Artifact> {
  const { root } = registry.get(repo_id);
  const store = new DelegationRunStore(root);
  const invalid = new RepoReaderError("AGENT_RUN_ARTIFACT_INVALID", "No matching recorded file for this run.");
  const run = await store.readRun(runId).catch(error => {
    if (isArtifactReadError(error)) throw invalid;
    throw error;
  });
  const { manifest } = run;
  const ignore = new IgnoreEngine();
  if (run.repo_id !== repo_id || manifest.schema_version !== 3 || manifest.historical
    || run.runner.mode !== "queued" || ignore.isIgnored(path) || ignore.isSensitiveCandidate(path)
    || !createDelegationPathFilter(manifest.authorization)(path)) throw invalid;
  const status = await readBoundStatus(store, run, []);
  const matches = status?.execution?.artifacts.filter(file => file.path === path);
  if (!status?.changed_paths.includes(path) || matches?.length !== 1) throw invalid;
  const digest = matches[0]!.sha256;
  if (expected_sha256 && expected_sha256 !== digest) {
    throw new RepoReaderError("VALIDATION_ERROR", "expected_sha256 does not match the recorded artifact.");
  }
  return { registry, key: sha256(JSON.stringify([root, repo_id, runId, path, digest])), digest };
}

// Two small, independent slots per artifact. Never write into the checkout,
// mutate a runner status, save bytes or claim the receiver persisted them.
async function receiptPath({ registry, key }: Artifact, kind: Receipt) {
  const path = join(homedir(), ".local", "state", "codex-workspace", "delivery", `${key}.${kind}.json`);
  if (await configExposureIssue(path, registry.list().map(repo => repo.root))) throw new Error(UNAVAILABLE);
  return path;
}

export async function recordDelivery(artifact: Artifact, receipt: NonNullable<Delivery[Receipt]>) {
  try {
    const path = await receiptPath(artifact, "code" in receipt ? "last_error" : "last_prepared_chunk");
    await atomicWriteFile(path, JSON.stringify({ key: artifact.key, receipt }), 0o600);
  } catch {
    return UNAVAILABLE;
  }
}

export function deliveryError(error: RepoReaderError) {
  if (error.diagnostics.reason === "FILE_CHANGED") return "FILE_CHANGED";
  return FileDeliverySchema.shape.source_error.safeParse(error.code).data ?? "INTERNAL_ERROR";
}

export async function queryDelivery(artifact: Artifact, source_error: Delivery["source_error"], warnings: string[]): Promise<Delivery> {
  async function read(kind: Receipt) {
    try {
      const { buffer, truncated } = await readFilePrefix(await receiptPath(artifact, kind), 1024);
      if (truncated) throw new Error(UNAVAILABLE);
      const saved = JSON.parse(buffer.toString("utf8"));
      if (saved.key !== artifact.key) throw new Error(UNAVAILABLE);
      return FileDeliverySchema.shape[kind].parse(saved.receipt);
    } catch (error) {
      if (!isNotFoundError(error) && !warnings.includes(UNAVAILABLE)) warnings.push(UNAVAILABLE);
      return null;
    }
  }
  return FileDeliverySchema.parse({
    source_error, last_prepared_chunk: await read("last_prepared_chunk"), last_error: await read("last_error")
  });
}
