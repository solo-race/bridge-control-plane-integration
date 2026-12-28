import { constants, type Stats } from "node:fs";
import { open, type FileHandle } from "node:fs/promises";
import { sha256 } from "../runtime/sha256.js";
import { MAX_CHUNK_BYTES, MAX_TRANSFER_BYTES } from "../contracts/file-transfer.contract.js";
import { isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { hasSecretValue, PRIVATE_KEY_MARKER } from "../policies/secret-patterns.js";
import { RepoReaderError } from "../runtime/errors.js";
import { validateRepoPath } from "./path-sandbox.js";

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

// Exact byte transfers cannot redact. Scan the complete file, not just the
// requested range: tokens and private key markers can span any chunk boundary.
export function assertTransferContent(bytes: Buffer): void {
  // Decode in line-aligned batches so a large binary does not need a second
  // full-size UTF-16 copy. PEM blocks can span lines; either marker is blocked.
  for (let start = 0; start < bytes.length;) {
    const newline = bytes.indexOf(0x0a, start + MAX_CHUNK_BYTES);
    const end = newline === -1 ? bytes.length : newline + 1;
    const text = bytes.toString("utf8", start, end);
    if (text.search(PRIVATE_KEY_MARKER) !== -1 || hasSecretValue(text)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", "Secret content cannot be transferred.");
    }
    start = end;
  }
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

// Equal timestamps do not imply equal bytes on coarse-grained filesystems.
// Reuse only the secret scan for identical content, never the file itself.
let lastScannedDigest: string | undefined;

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
    const bytes = Buffer.alloc(stat.size);
    await readTransferBytes(file, bytes);
    const after = await file.stat({ bigint: true });
    if (after.nlink !== 1n || before.size !== after.size
      || before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) throw changed();
    const digest = sha256(bytes);
    if (digest !== lastScannedDigest) {
      assertTransferContent(bytes);
      lastScannedDigest = digest;
    }
    return { bytes, sha256: digest };
  } finally {
    await file.close();
  }
}
