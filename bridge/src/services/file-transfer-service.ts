import {
  DownloadFileInputSchema, MAX_CHUNK_BYTES, type DownloadFileInput, type DownloadFileResult
} from "../contracts/file-transfer.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { checkParents, readTransferSnapshot, sha256, transferPath } from "./file-transfer-io.js";
import { PathSandbox } from "./path-sandbox.js";
import { resolveReviewableFile } from "./reviewable-file.js";
import type { RootRegistry } from "./root-registry.js";

export class FileTransferService {
  constructor(private readonly registry: RootRegistry) {}

  async download(input: DownloadFileInput): Promise<DownloadFileResult> {
    const request = DownloadFileInputSchema.parse(input);
    const { root } = this.registry.get(request.repo_id);
    const path = transferPath(request.path);
    const { max_bytes_per_file, max_total_bytes } = this.registry.limits;
    const amount = Math.min(request.max_bytes ?? MAX_CHUNK_BYTES, max_bytes_per_file, max_total_bytes);
    const offset = request.offset ?? 0;

    try {
      const file = await resolveReviewableFile(new PathSandbox(root), path, request.override_default_excludes);
      await checkParents(root, path, "existing");
      const snapshot = await readTransferSnapshot(file.absolutePath, file.stat);
      if (request.expected_sha256 && request.expected_sha256 !== snapshot.sha256) {
        throw new RepoReaderError("VALIDATION_ERROR", "File SHA-256 mismatch. Restart the download.", {
          diagnostics: { reason: "FILE_CHANGED" }
        });
      }
      if (offset > snapshot.bytes.length) {
        throw new RepoReaderError("VALIDATION_ERROR", "Offset is beyond the end of the file.");
      }
      const chunk = snapshot.bytes.subarray(offset, offset + amount);
      const next = offset + chunk.length;
      return {
        ok: true, path, size_bytes: snapshot.bytes.length, sha256: snapshot.sha256, offset,
        data_base64: chunk.toString("base64"), chunk_sha256: sha256(chunk),
        next_offset: next, complete: next === snapshot.bytes.length, warnings: file.warnings
      };
    } catch (error) {
      throw transferError(error);
    }
  }
}

function transferError(error: unknown): RepoReaderError {
  if (error instanceof RepoReaderError) return error;
  // Never surface system paths or transport data in client-visible errors.
  if (isNotFoundError(error)) return new RepoReaderError("VALIDATION_ERROR", "Transfer file does not exist.");
  return new RepoReaderError("INTERNAL_ERROR", "File transfer failed. Check progress before retrying.", {
    retryable: true
  });
}
