import { createHash } from "node:crypto";
import { constants, type BigIntStats, type Stats } from "node:fs";
import { lstat, mkdir, open, realpath, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { MAX_CHUNK_BYTES, MAX_TRANSFER_BYTES } from "../contracts/file-transfer.contract.js";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { PathSandbox, validateRepoPath } from "./path-sandbox.js";
import { SecretScanner } from "./secret-scanner.js";

const scanner = new SecretScanner();

export function sha256(bytes: Buffer | string): string {
  return createHash("sha256").update(bytes).digest("hex");
}

export function transferPath(path: string): string {
  if (path.startsWith("\\") || /[\0\n\r:]/.test(path)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Use a repository-relative file path.");
  }
  const normalized = validateRepoPath(path);
  if (normalized === "." || normalized.endsWith("/")) {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "A regular file is required.");
  }
  if (process.platform === "win32" && normalized.split("/").some(part => /[. ]$/.test(part))) {
    throw new RepoReaderError("VALIDATION_ERROR", "Use canonical Windows path components.");
  }
  if (isDelegationControlArtifact(normalized)) {
    throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
  }
  if (normalized.toLowerCase().split("/").includes(".git")) {
    throw new RepoReaderError("DEFAULT_EXCLUDE_BLOCKED", "Git internals cannot be transferred.");
  }
  return normalized;
}

// Check each parent before creating anything. Never follow an alias into a
// different write glob, an internal run directory or a nested repository.
export async function checkParents(root: string, path: string, mode: "existing" | "allow_missing" | "create") {
  if (await realpath(root) !== root) {
    throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "The approved repository root has moved.");
  }
  const sandbox = new PathSandbox(root);
  let parent = "";
  for (const part of path.split("/").slice(0, -1)) {
    parent = parent ? `${parent}/${part}` : part;
    const absolute = join(root, parent);
    try {
      const stat = await lstat(absolute);
      if (stat.isSymbolicLink() || await realpath(absolute) !== absolute) {
        throw new RepoReaderError("SYMLINK_ESCAPE_REJECTED", "Transfers do not follow symbolic link parents.");
      }
      if (!stat.isDirectory() || (await sandbox.classifyBoundary(parent)).kind !== "normal") {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a directory in this repository: ${parent}`);
      }
    } catch (error) {
      if (!isNotFoundError(error)) throw error;
      if (mode === "allow_missing") return;
      if (mode !== "create") {
        throw new RepoReaderError("WRITE_PARENT_MISSING", `Parent directory does not exist: ${parent}`);
      }
      await mkdir(absolute);
    }
  }
}

// Exact byte transfers cannot redact. Scan the complete file, not just the
// requested range: tokens and private key markers can span any chunk boundary.
export function assertTransferContent(bytes: Buffer): void {
  // Decode in line-aligned batches so a large binary does not need a second
  // full-size UTF-16 copy. PEM blocks can span lines; either marker is blocked.
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(0x0a, start + MAX_CHUNK_BYTES);
    const end = newline === -1 ? bytes.length : newline + 1;
    const text = bytes.toString("utf8", start, end);
    if (text.search(PRIVATE_KEY_MARKER) !== -1 || scanner.hasSecretValue(text)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content cannot be transferred.");
    }
    start = end;
  }
}

function identity(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(":");
}

function changed(): RepoReaderError {
  return new RepoReaderError("VALIDATION_ERROR", "File changed during transfer. Retry from the beginning.", {
    retryable: true, diagnostics: { reason: "FILE_CHANGED" }
  });
}

export async function readTransferBytes(file: FileHandle, bytes: Buffer, position = 0) {
  for (let offset = 0; offset < bytes.length;) {
    const { bytesRead } = await file.read(bytes, offset, bytes.length - offset, position + offset);
    if (!bytesRead) throw changed();
    offset += bytesRead;
  }
}

// Keep at most one bounded, verified snapshot. Access checks and a fresh
// descriptor/stat still run for each chunk, including resumed downloads.
let last: { path: string; id: string; bytes: Buffer; sha256: string } | undefined;

export async function readTransferSnapshot(absolutePath: string, stat: Stats) {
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
      || before.nlink !== 1n || !before.isFile()) throw changed();
    const id = identity(before);
    if (last?.path === absolutePath && last.id === id) return last;

    const bytes = Buffer.alloc(stat.size);
    await readTransferBytes(file, bytes);
    if (identity(await file.stat({ bigint: true })) !== id) throw changed();
    assertTransferContent(bytes);
    last = { path: absolutePath, id, bytes, sha256: sha256(bytes) };
    return last;
  } finally {
    await file.close();
  }
}
