import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { sha256 } from "../runtime/sha256.js";
import { MAX_CHUNK_BYTES, MAX_TRANSFER_BYTES } from "../contracts/file-transfer.contract.js";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { hasSecretValue, PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { RepoReaderError } from "../runtime/errors.js";
import { readAt } from "./bounded-read.js";
import { validateRepoPath } from "./path-sandbox.js";

export function transferPath(path: string): string {
  if (path.startsWith("\\") || /[\0\n\r:]/.test(path)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Use a repository-relative file path.");
  }
  const normalized = validateRepoPath(path);
  if (normalized === "." || normalized.endsWith("/")) {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "A regular file is required.");
  }
  if (isDelegationControlArtifact(normalized)) {
    throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
  }
  if (normalized.toLowerCase().split("/").includes(".git")) {
    throw new RepoReaderError("DEFAULT_EXCLUDE_BLOCKED", "Git internals cannot be transferred.");
  }
  return normalized;
}

// Exact byte transfers cannot redact. Keep the one unfinished line: a fixed
// overlap can miss a quoted credential with arbitrary whitespace or length.
// PEM blocks can span lines, so reject either marker independently.
class TransferScanner {
  private readonly decoder = new StringDecoder("utf8");
  private pending = "";

  scan(block: Buffer, last: boolean): void {
    const text = last ? this.decoder.end(block) : this.decoder.write(block);
    const end = last ? text.length : Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r")) + 1;
    if (!end && !last) {
      this.pending += text;
      return;
    }
    const lines = this.pending + text.slice(0, end);
    if (lines.search(PRIVATE_KEY_MARKER) !== -1 || hasSecretValue(lines)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content cannot be transferred.");
    }
    this.pending = text.slice(end);
  }
}

export function assertTransferContent(bytes: Buffer): void {
  const scanner = new TransferScanner();
  for (let start = 0; start < bytes.length; start += MAX_CHUNK_BYTES) {
    const end = Math.min(bytes.length, start + MAX_CHUNK_BYTES);
    scanner.scan(bytes.subarray(start, end), end === bytes.length);
  }
}

export function transferChanged(): RepoReaderError {
  return new RepoReaderError("VALIDATION_ERROR", "File changed during transfer. Retry from the beginning.", {
    retryable: true, diagnostics: { reason: "FILE_CHANGED" }
  });
}

export async function readTransferBytes(file: FileHandle, bytes: Buffer, position = 0) {
  if (await readAt(file, bytes, position) !== bytes.length) throw transferChanged();
}

type Snapshot = { stat: BigIntStats; sha256: string; blocks: string[] };
type Range = { offset: number; length: number; onlyForSha256?: string };

// Process-local, at most 32 x 512 digests. No retained file data, descriptors,
// scratch copies or session tokens. A miss (including restart) just re-verifies.
const snapshots = new Map<string, Snapshot & { expires: number }>();
const scans = new Map<string, { stat: BigIntStats; promise: Promise<Snapshot> }>();
const emptyPart = { bytes: Buffer.alloc(0), chunkSha256: sha256("") };

function sameFile(a: BigIntStats, b: BigIntStats) {
  return b.isFile() && b.nlink === 1n && a.dev === b.dev && a.ino === b.ino && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function scanFile(file: FileHandle, stat: BigIntStats): Promise<Snapshot> {
  const digest = createHash("sha256");
  const scanner = new TransferScanner();
  const blocks: string[] = [];
  const size = Number(stat.size);
  const buffer = Buffer.alloc(Math.min(MAX_CHUNK_BYTES, size));
  for (let start = 0; start < size; start += MAX_CHUNK_BYTES) {
    const block = buffer.subarray(0, size - start);
    await readTransferBytes(file, block, start);
    digest.update(block);
    blocks.push(sha256(block));
    scanner.scan(block, start + block.length === size);
  }
  return { stat, sha256: digest.digest("hex"), blocks };
}

async function verify(path: string, file: FileHandle, stat: BigIntStats, resumeSha256?: string) {
  const cached = snapshots.get(path);
  if (cached && cached.expires > Date.now() && cached.sha256 === resumeSha256 && sameFile(cached.stat, stat)) {
    return cached;
  }

  // Fresh requests never trust a prior scan. Concurrent readers can share
  // a still-running pass; each verifies its own range and path afterwards.
  const pending = scans.get(path);
  if (pending && sameFile(pending.stat, stat)) return pending.promise;
  const promise = scanFile(file, stat);
  scans.set(path, { stat, promise });
  try {
    return await promise;
  } finally {
    if (scans.get(path)?.promise === promise) scans.delete(path);
  }
}

// Metadata can miss a same-size edit. Every returned byte must belong to
// a verified block of the exact, fully scanned digest, even at odd offsets.
async function readRange(file: FileHandle, snapshot: Snapshot, range: Range) {
  const { offset, length } = range;
  const size = Number(snapshot.stat.size);
  if (!length || offset >= size) return emptyPart;
  const start = Math.floor(offset / MAX_CHUNK_BYTES) * MAX_CHUNK_BYTES;
  const end = Math.min(size, Math.ceil((offset + length) / MAX_CHUNK_BYTES) * MAX_CHUNK_BYTES);
  const blocks = Buffer.alloc(end - start);
  for (let index = 0; index < blocks.length; index += MAX_CHUNK_BYTES) {
    const block = blocks.subarray(index, index + MAX_CHUNK_BYTES);
    await readTransferBytes(file, block, start + index);
    if (sha256(block) !== snapshot.blocks[(start + index) / MAX_CHUNK_BYTES]) throw transferChanged();
  }
  const bytes = blocks.subarray(offset - start, offset - start + length);
  const chunkSha256 = bytes.length === blocks.length && bytes.length <= MAX_CHUNK_BYTES
    ? snapshot.blocks[start / MAX_CHUNK_BYTES] : sha256(bytes);
  return { bytes, chunkSha256 };
}

export async function readTransferSnapshot(absolutePath: string, stat: Stats, range?: Range, resumeSha256?: string) {
  if (!stat.isFile() || stat.nlink !== 1) {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Only regular files without links can be transferred.");
  }
  if (stat.size > MAX_TRANSFER_BYTES) {
    throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", "File exceeds the 32 MiB transfer limit.");
  }
  const file = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await file.stat({ bigint: true });
    if (Number(before.dev) !== stat.dev || Number(before.ino) !== stat.ino || Number(before.size) !== stat.size
      || before.nlink !== 1n || !before.isFile()) throw transferChanged();
    // Publication checks (no range) always start a new, independent pass.
    const snapshot = range ? await verify(absolutePath, file, before, resumeSha256) : await scanFile(file, before);
    const part = range && (!range.onlyForSha256 || range.onlyForSha256 === snapshot.sha256)
      ? await readRange(file, snapshot, range) : emptyPart;
    if (!sameFile(before, await file.stat({ bigint: true }))
      || !sameFile(before, await lstat(absolutePath, { bigint: true }))) throw transferChanged();
    if (range) {
      snapshots.delete(absolutePath);
      snapshots.set(absolutePath, { ...snapshot, expires: Date.now() + 10 * 60 * 1000 });
      if (snapshots.size > 32) snapshots.delete(snapshots.keys().next().value!);
    }
    return { ...part, sha256: snapshot.sha256 };
  } finally {
    await file.close();
  }
}
