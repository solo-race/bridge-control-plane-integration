import { randomUUID } from "node:crypto";
import { link, lstat, open, realpath, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { UploadFileInput } from "../contracts/file-transfer.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAlreadyExistsError, isNotFoundError } from "../runtime/fs-helpers.js";
import { readTransferSnapshot } from "./file-transfer-io.js";
import { checkParents } from "./path-sandbox.js";

type Target = { complete: true; bytes: Buffer } | { complete: false; mode?: number };

export async function checkUploadTarget(
  approvedRoot: string, request: UploadFileInput, part?: { received: number; length: number }
): Promise<Target> {
  const { path, expected_old_sha256 } = request;
  const root = await checkParents(approvedRoot, path, request.create_dirs || request.data_base64 === undefined ? "allow_missing" : "existing");
  const target = join(root, path);
  const stat = await lstat(target).catch(error => {
    if (!isNotFoundError(error)) throw error;
  });
  if (!stat) {
    if (expected_old_sha256) throw new RepoReaderError("WRITE_TARGET_MISSING", "Upload target no longer exists.");
    return { complete: false };
  }
  if (stat.isSymbolicLink() || await realpath(target) !== target) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Upload target cannot be a symbolic link or alias.");
  }
  // A verified old digest may admit another chunk to private scratch, never
  // authorize publication or report completion. Progress queries and the final
  // compare-before-rename (no part) always check all current bytes afresh.
  const range = part && { offset: request.offset!, length: part.length, onlyForSha256: request.sha256 };
  const resume = part?.received && request.sha256 !== expected_old_sha256 ? expected_old_sha256 : undefined;
  const existing = await readTransferSnapshot(target, stat, range, resume);
  if (existing.sha256 === request.sha256 && stat.size === request.size_bytes) {
    return { complete: true, bytes: existing.bytes };
  }
  if (!expected_old_sha256) {
    throw new RepoReaderError("WRITE_TARGET_EXISTS", "Use expected_old_sha256 to replace an existing file.");
  }
  if (expected_old_sha256 !== existing.sha256) {
    throw new RepoReaderError("WRITE_STALE_EXPECTED_SHA", "Upload target changed. Review the current file before retrying.");
  }
  return { complete: false, mode: stat.mode };
}

export async function publishUpload(approvedRoot: string, request: UploadFileInput, contents: Buffer) {
  const root = await checkParents(approvedRoot, request.path, request.create_dirs ? "create" : "existing");
  const target = join(root, request.path);
  const temp = join(dirname(target), `.bridge-upload-${randomUUID()}.tmp`);
  const file = await open(temp, "wx", 0o600);
  try {
    let final: Target;
    try {
      await file.writeFile(contents);
      await file.sync();
      final = await checkUploadTarget(root, request);
      if (!final.complete && final.mode !== undefined && process.platform !== "win32") {
        await file.chmod(final.mode & 0o777);
      }
    } finally {
      await file.close();
    }
    if (final.complete) return { changed: false, created: false };
    if (final.mode === undefined) {
      // Atomic create-if-absent. A rename would clobber a new concurrent file.
      await link(temp, target);
    } else {
      await rename(temp, target);
    }
    return { changed: true, created: final.mode === undefined };
  } catch (error) {
    if (isAlreadyExistsError(error)) throw new RepoReaderError("WRITE_TARGET_EXISTS", "Upload target appeared during publication.");
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}
