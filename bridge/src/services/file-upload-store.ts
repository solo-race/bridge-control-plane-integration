import { appendFile, lstat, mkdir, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sha256 } from "../runtime/sha256.js";
import type { UploadFileInput } from "../contracts/file-transfer.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isAlreadyExistsError, isNotFoundError } from "../runtime/fs-helpers.js";
import { assertTransferContent, readTransferBytes } from "./file-transfer-io.js";
import { isPathWithinRoot } from "./path-sandbox.js";
import type { RootRegistry } from "./root-registry.js";
import { createRunLock } from "./run-lock.js";

const MAX_PARTIALS = 16;
const MAX_AGE_MS = 24 * 60 * 60 * 1000;
const withLock = createRunLock();

// Scratch is never a repo artifact: even reads with override_default_excludes
// must not be able to retrieve unverified bytes or interrupted secret scans.
async function privateDirectory(registry: RootRegistry, root: string) {
  const directory = join(await realpath(tmpdir()), `gpt-repo-uploads-${sha256(root)}`);
  if (registry.list().some(repo => isPathWithinRoot(repo.root, directory))) {
    throw new RepoReaderError("VALIDATION_ERROR", "Upload scratch must be outside all exposed repositories.");
  }
  await mkdir(directory, { mode: 0o700, recursive: true });
  const stat = await lstat(directory);
  if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
    throw new RepoReaderError("VALIDATION_ERROR", "Upload scratch is not private.");
  }
  return directory;
}

export async function withUploadStore<T>(
  registry: RootRegistry, root: string, input: UploadFileInput, operation: (part: UploadPrefix) => Promise<T>
): Promise<T> {
  const key = sha256(JSON.stringify([input.repo_id, input.path, input.size_bytes, input.sha256, input.expected_old_sha256]));
  return withLock(root, "upload", async () => {
    const directory = await privateDirectory(registry, root);
    // CLI and MCP processes can share a resumable upload. Serialize changes
    // across processes too, reclaiming an abandoned lock after a crash.
    const lock = join(directory, ".busy");
    try {
      await mkdir(lock);
    } catch (error) {
      if (!isAlreadyExistsError(error)) throw error;
      try {
        if (Date.now() - (await lstat(lock)).mtimeMs > 120_000) await rmdir(lock);
      } catch (race) {
        if (!isNotFoundError(race)) throw race;
      }
      throw new RepoReaderError("VALIDATION_ERROR", "Upload in progress. Retry this chunk.", { retryable: true });
    }
    try {
      let received = 0;
      let active = 0;
      for (const name of await readdir(directory)) {
        if (!/^[0-9a-f]{64}$/.test(name)) continue;
        const path = join(directory, name);
        const stat = await lstat(path);
        if (!stat.isFile() || stat.nlink !== 1 || !stat.size || (name === key && stat.size >= input.size_bytes)
          || Date.now() - stat.mtimeMs > MAX_AGE_MS) {
          await rm(path);
          continue;
        }
        if (name === key) received = stat.size;
        active++;
      }
      return await operation(new UploadPrefix(join(directory, key), received, active));
    } finally {
      await rmdir(lock);
    }
  });
}

class UploadPrefix {
  constructor(private readonly file: string, readonly received: number, private readonly active: number) {}

  async discard() {
    await rm(this.file, { force: true });
  }

  private async read(bytes: Buffer, position = 0) {
    const file = await open(this.file, "r");
    try {
      await readTransferBytes(file, bytes, position);
    } finally {
      await file.close();
    }
  }

  // The final chunk is never appended to scratch. If publication fails,
  // the previous offset is still valid and the same final chunk can be resent.
  async receive(input: UploadFileInput, chunk: Buffer) {
    const offset = input.offset!;
    if (offset > this.received) throw this.offsetError();
    const overlap = Math.min(this.received - offset, chunk.length);
    if (overlap) {
      const bytes = Buffer.alloc(overlap);
      await this.read(bytes, offset);
      if (!bytes.equals(chunk.subarray(0, overlap))) throw this.offsetError();
      if (overlap === chunk.length) return { next: this.received };
    }

    const suffix = chunk.subarray(overlap);
    const next = this.received + suffix.length;
    const contents = next === input.size_bytes ? Buffer.alloc(next) : undefined;
    if (contents) {
      if (this.received) await this.read(contents.subarray(0, this.received));
      suffix.copy(contents, this.received);
    }
    try {
      if (contents && sha256(contents) !== input.sha256) {
        throw new RepoReaderError("VALIDATION_ERROR", "File size or SHA-256 mismatch. Restart the upload.", {
          retryable: true, diagnostics: { reason: "CHECKSUM_MISMATCH", next_offset: 0 }
        });
      }
      assertTransferContent(contents ?? chunk);
    } catch (error) {
      await this.discard();
      throw error;
    }
    if (!contents) {
      if (!this.received && this.active >= MAX_PARTIALS) {
        throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", "Too many partial uploads. Complete or abort one first.");
      }
      await appendFile(this.file, suffix, { mode: 0o600 });
    }
    return { next, contents };
  }

  private offsetError() {
    return new RepoReaderError("VALIDATION_ERROR", "Conflicting data or offset. Resume at next_offset or abort.", {
      retryable: true, diagnostics: { reason: "UPLOAD_OFFSET_MISMATCH", next_offset: this.received }
    });
  }
}
