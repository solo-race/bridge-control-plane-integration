import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { RepoReaderError } from "../runtime/errors.js";

const MAX_LINE_SCAN_BYTES = 1_000_000;
const CHUNK_BYTES = 16_384;
const LF = 0x0a;
const CR = 0x0d;
const PRIVATE_KEY_MARKER = /-----(BEGIN|END) (?:RSA |EC |DSA |OPENSSH )?PRIVATE KEY-----/g;
const MARKER_OVERLAP = "-----BEGIN OPENSSH PRIVATE KEY-----".length - 1;

export async function readFileRange(
  absolutePath: string, path: string, fileSize: number, start: number, end: number, maxBytes: number
) {
  const file = await open(absolutePath, "r");
  try {
    const chunk = Buffer.alloc(CHUNK_BYTES);
    // The extra byte can be a CR awaiting its LF in the next chunk.
    const selected = Buffer.alloc(maxBytes + 1);
    const hash = createHash("sha256");
    let offset = 0;
    let length = 0;
    let line = 1;
    let totalLines = 1;
    let complete = false;
    let insideKey = false;
    let markerTail = "";

    while (line <= end && offset < MAX_LINE_SCAN_BYTES) {
      const { bytesRead } = await file.read(chunk, 0, Math.min(chunk.length, MAX_LINE_SCAN_BYTES - offset), offset);
      const bytes = chunk.subarray(0, bytesRead);
      hash.update(bytes);
      offset += bytesRead;
      complete = bytesRead === 0 || offset === fileSize;

      let position = 0;
      let prefixEnd = 0;
      while (position < bytes.length && line <= end) {
        const newline = bytes.indexOf(LF, position);
        const partEnd = newline === -1 ? bytes.length : newline;
        if (line < start) {
          prefixEnd = newline === -1 ? partEnd : partEnd + 1;
        } else {
          if (length + partEnd - position > selected.length) {
            throw rangeOutputLimit(path);
          }
          length += bytes.copy(selected, length, position, partEnd);
          if (newline !== -1) {
            if (length > 0 && selected[length - 1] === CR) length--;
            if (line < end) {
              if (length >= maxBytes) throw rangeOutputLimit(path);
              selected[length++] = LF;
            }
          }
          if (length > maxBytes && (newline !== -1 || selected[length - 1] !== CR)) {
            throw rangeOutputLimit(path);
          }
        }
        position = newline === -1 ? partEnd : partEnd + 1;
        if (newline !== -1) line++;
      }
      if (prefixEnd > 0) {
        // Keep only enough skipped text to recognize markers split across reads.
        const prefix = markerTail + bytes.toString("latin1", 0, prefixEnd);
        insideKey = privateKeyOpen(prefix, insideKey);
        markerTail = prefix.slice(-MARKER_OVERLAP);
      }
      totalLines = line;
      if (complete) {
        // This chunk already contains the rest of the file; use it for exact metadata.
        for (let i = position; i < bytes.length; i++) {
          if (bytes[i] === LF) totalLines++;
        }
        break;
      }
    }

    if (!complete && line <= end) {
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Line scan exceeds ${MAX_LINE_SCAN_BYTES} bytes: ${path}`);
    }
    if (length > maxBytes) throw rangeOutputLimit(path);

    return {
      complete,
      sha256: complete ? hash.digest("hex") : "",
      totalLines,
      text: selected.toString("utf8", 0, length),
      insideKey
    };
  } finally {
    await file.close();
  }
}

// A range can intersect a private key without containing both of its markers.
export function redactRangePrivateKeys(text: string, insideKey: boolean): string {
  if (text.length === 0) return text;
  let keyStart = insideKey ? 0 : undefined;
  let copiedThrough = 0;
  const parts: string[] = [];
  for (const marker of text.matchAll(PRIVATE_KEY_MARKER)) {
    if (marker[1] === "BEGIN") {
      keyStart ??= marker.index;
    } else if (keyStart !== undefined) {
      parts.push(text.slice(copiedThrough, keyStart), "[REDACTED_SECRET]");
      copiedThrough = marker.index + marker[0].length;
      keyStart = undefined;
    }
  }
  if (keyStart !== undefined) {
    parts.push(text.slice(copiedThrough, keyStart), "[REDACTED_SECRET]");
  } else {
    parts.push(text.slice(copiedThrough));
  }
  return parts.join("");
}

function privateKeyOpen(text: string, open: boolean): boolean {
  for (const marker of text.matchAll(PRIVATE_KEY_MARKER)) {
    open = marker[1] === "BEGIN";
  }
  return open;
}

export function rangeOutputLimit(path: string): RepoReaderError {
  return new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Requested lines exceed max_bytes: ${path}`);
}
