import { sha256 } from "../runtime/sha256.js";
import {
  MAX_CHUNK_BYTES,
  type DownloadFileInput, type DownloadFileResult, type UploadFileInput, type UploadFileResult
} from "../contracts/file-transfer.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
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
    const { root } = this.registry.get(request.repo_id);
    const path = transferPath(request.path);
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
