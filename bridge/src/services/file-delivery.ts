import { join } from "node:path";
import { z } from "zod";
import { FileDeliverySchema, type DownloadFileInput, type DownloadFileResult } from "../contracts/file-transfer.contract.js";
import { DelegationRunStore } from "../delegation/run-store.js";
import { isArtifactReadError, RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import { sha256 } from "../runtime/sha256.js";
import { serviceEvent } from "../runtime/telemetry.js";
import { readBoundStatus } from "./agent-run-public-state.js";
import { readFilePrefix } from "./bounded-read.js";
import { createDelegationPathFilter } from "./codex-task-policy.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { parseReceiptJson, ReceiptError, receiptDirectory, receiptExists, receiptIssue } from "./receipt-storage.js";
import type { RootRegistry } from "./root-registry.js";

type Delivery = NonNullable<DownloadFileResult["delivery"]>;
type Receipt = "last_prepared_chunk" | "last_error";
type Artifact = { registry: RootRegistry; key: string; digest: string };
const StoredReceiptSchema = z.object({ key: z.string(), receipt: z.unknown() });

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
function receiptPath(directory: string, key: string, kind: Receipt) {
  return join(directory, `${key}.${kind}.json`);
}

function receiptWarning(error: unknown) {
  const issue = receiptIssue(error);
  if (issue === "INTERNAL_ERROR") serviceEvent("delivery_receipt_internal_error", {}, error);
  return `DELIVERY_RECEIPT_${issue}`;
}

export async function recordDelivery(artifact: Artifact, receipt: NonNullable<Delivery[Receipt]>) {
  try {
    const directory = (await receiptDirectory(artifact.registry, "delivery", true))!;
    const path = receiptPath(directory, artifact.key, "code" in receipt ? "last_error" : "last_prepared_chunk");
    await receiptExists(path);
    await atomicWriteFile(path, JSON.stringify({ key: artifact.key, receipt }), 0o600, { createParents: false });
  } catch (error) {
    // The caller already prepared the bytes (or observed a source failure).
    // Losing optional evidence must not replace that result.
    return receiptWarning(error);
  }
}

export function deliveryError(error: RepoReaderError) {
  if (error.diagnostics.reason === "FILE_CHANGED") return "FILE_CHANGED";
  return FileDeliverySchema.shape.source_error.safeParse(error.code).data ?? "INTERNAL_ERROR";
}

export async function queryDelivery(artifact: Artifact, source_error: Delivery["source_error"], warnings: string[]): Promise<Delivery> {
  function warn(error: unknown) {
    const warning = receiptWarning(error);
    if (!warnings.includes(warning)) warnings.push(warning);
  }
  const directory = await receiptDirectory(artifact.registry, "delivery").catch(error => { warn(error); });
  async function read(kind: Receipt) {
    if (!directory) return null;
    const path = receiptPath(directory, artifact.key, kind);
    try {
      if (!await receiptExists(path)) return null;
      const { buffer, truncated } = await readFilePrefix(path, 1024);
      if (truncated) throw new ReceiptError("INVALID");
      const saved = StoredReceiptSchema.safeParse(parseReceiptJson(buffer.toString("utf8")));
      if (!saved.success || saved.data.key !== artifact.key) throw new ReceiptError("INVALID");
      const parsed = FileDeliverySchema.shape[kind].safeParse(saved.data.receipt);
      if (!parsed.success || !parsed.data) throw new ReceiptError("INVALID");
      return parsed.data;
    } catch (error) {
      if (!isNotFoundError(error)) warn(error);
      return null;
    }
  }
  return FileDeliverySchema.parse({
    source_error, last_prepared_chunk: await read("last_prepared_chunk"), last_error: await read("last_error")
  });
}
