import { sha256 } from "../runtime/sha256.js";
import {
  MAX_CHUNK_BYTES,
  type DownloadFileInput, type DownloadFileResult, type UploadFileInput, type UploadFileResult
} from "../contracts/file-transfer.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { bindRunFile, deliveryError, queryDelivery, recordDelivery } from "./file-delivery.js";
import { readTransferSnapshot, transferChanged, transferPath } from "./file-transfer-io.js";
import { withUploadStore } from "./file-upload-store.js";
import { checkUploadTarget, publishUpload } from "./file-upload-target.js";
import { checkParents, PathSandbox } from "./path-sandbox.js";
import { resolveReviewableFile } from "./reviewable-file.js";
import type { RootRegistry } from "./root-registry.js";
import { WritePolicy } from "./write-policy.js";

export class FileTransferService {
  constructor(private readonly registry: RootRegistry) {}

  async download(request: DownloadFileInput): Promise<DownloadFileResult> {
    const path = transferPath(request.path);
    const { run_id, offset = 0 } = request;
    if (run_id === undefined) return this.readChunk(request, path);

    const artifact = await bindRunFile(this.registry, request, run_id, path);
    const query = request.max_bytes === 0;
    let result: DownloadFileResult;
    try {
      result = await this.readChunk({ ...request, expected_sha256: artifact.digest }, path);
    } catch (error) {
      const failure = transferError(error);
      const code = deliveryError(failure);
      if (query) {
        // A missing or replaced original must not hide its last receipt. Only
        // return the already public digest, never the replacement's metadata.
        const warnings: string[] = [];
        const delivery = await queryDelivery(artifact, code, warnings);
        return {
          ok: true, run_id, path, sha256: artifact.digest, size_bytes: null, delivery, warnings,
          offset, next_offset: offset, complete: false, data_base64: "", chunk_sha256: sha256("")
        };
      }
      const warning = await recordDelivery(artifact, { at: new Date().toISOString(), offset, code });
      if (code === "FILE_CHANGED" || warning) {
        throw new RepoReaderError(failure.code, code === "FILE_CHANGED"
          ? "Original run file unavailable. Restore the recorded bytes before retrying this range."
          : failure.message, {
          diagnostics: { ...failure.diagnostics, ...(warning ? { recovery_hint: warning } : {}) }
        });
      }
      throw failure;
    }
    result.run_id = run_id;
    if (query) {
      result.delivery = await queryDelivery(artifact, null, result.warnings);
    } else if (result.next_offset > offset || result.size_bytes === 0) {
      const warning = await recordDelivery(artifact, {
        at: new Date().toISOString(), offset, next_offset: result.next_offset, chunk_sha256: result.chunk_sha256
      });
      if (warning) result.warnings.push(warning);
    }
    return result;
  }

  private async readChunk(request: DownloadFileInput, path: string): Promise<DownloadFileResult> {
    const { root } = this.registry.get(request.repo_id);
    const { max_bytes_per_file, max_total_bytes } = this.registry.limits;
    const amount = Math.min(request.max_bytes ?? MAX_CHUNK_BYTES, max_bytes_per_file, max_total_bytes);
    const offset = request.offset ?? 0;

    try {
      const file = await resolveReviewableFile(new PathSandbox(root), path, request.override_default_excludes);
      await checkParents(root, path, "existing");
      const range = { offset, length: amount, onlyForSha256: request.expected_sha256 };
      const snapshot = await readTransferSnapshot(file.absolutePath, file.stat, range, request.expected_sha256);
      if (request.expected_sha256 && request.expected_sha256 !== snapshot.sha256) {
        throw transferChanged();
      }
      if (offset > file.stat.size) {
        throw new RepoReaderError("VALIDATION_ERROR", "Offset is beyond the end of the file.");
      }
      const next = offset + snapshot.bytes.length;
      return {
        ok: true, path, size_bytes: file.stat.size, sha256: snapshot.sha256, offset,
        data_base64: snapshot.bytes.toString("base64"), chunk_sha256: snapshot.chunkSha256,
        next_offset: next, complete: next === file.stat.size, warnings: file.warnings
      };
    } catch (error) {
      if (request.expected_sha256 && isNotFoundError(error)) throw transferChanged();
      throw transferError(error);
    }
  }

  async upload(input: UploadFileInput): Promise<UploadFileResult> {
    const { root, writes } = this.registry.get(input.repo_id);
    const path = transferPath(input.path);
    const request = { ...input, path };
    if (/^\.chatgpt\/codex-runs(?:\/|$)/i.test(path)) {
      throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Cannot upload to the delegation run store.");
    }
    new WritePolicy(writes).assertAllowed({ path, action: "write", bytes: request.size_bytes });
    const chunk = request.data_base64 === undefined ? undefined : Buffer.from(request.data_base64, "base64");
    if (chunk && request.chunk_sha256 && sha256(chunk) !== request.chunk_sha256) {
      throw new RepoReaderError("VALIDATION_ERROR", "Chunk SHA-256 mismatch. Resend this chunk.", {
        retryable: true, diagnostics: { reason: "CHUNK_CHECKSUM_MISMATCH" }
      });
    }
    const result: UploadFileResult = {
      ok: true, path, size_bytes: request.size_bytes, sha256: request.sha256,
      next_offset: 0, complete: false, aborted: false, changed: false, created: false, warnings: []
    };
    try {
      return await withUploadStore(this.registry, root, request, async part => {
        if (request.abort) {
          await part.discard();
          return { ...result, aborted: true };
        }
        const target = await checkUploadTarget(root, request, chunk && { received: part.received, length: chunk.length });
        if (target.complete) {
          if (chunk && !chunk.equals(target.bytes)) {
            throw new RepoReaderError("VALIDATION_ERROR", "Chunk does not match the completed upload.");
          }
          await part.discard();
          return { ...result, complete: true, next_offset: request.size_bytes };
        }
        if (!chunk) return { ...result, next_offset: part.received };
        const { next, contents } = await part.receive(request, chunk);
        if (!contents) return { ...result, next_offset: next };
        const change = await publishUpload(root, request, contents);
        await part.discard();
        return { ...result, ...change, next_offset: next, complete: true };
      });
    } catch (error) {
      throw transferError(error);
    }
  }
}

function transferError(error: unknown): RepoReaderError {
  if (error instanceof RepoReaderError) return error;
  // Never surface system paths or transport data in client-visible errors.
  if (isNotFoundError(error)) return new RepoReaderError("VALIDATION_ERROR", "Transfer file does not exist.");
  return new RepoReaderError("INTERNAL_ERROR", "File transfer failed.");
}
