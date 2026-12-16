import { createHash } from "node:crypto";
import { open } from "node:fs/promises";
import { PRIVATE_KEY_MARKER, PRIVATE_KEY_MARKER_OVERLAP } from "../policies/secret-patterns.js";
import { RepoReaderError } from "../runtime/errors.js";

const MAX_LINE_SCAN_BYTES = 1_000_000;
export const FILE_RANGE_CHUNK_BYTES = 16_384;
const LF = 0x0a;
const CR = 0x0d;

export async function readFileRange(
  absolutePath: string, path: string, fileSize: number, start: number, end: number, maxBytes: number
) {
  const file = await open(absolutePath, "r");
  try {
    const chunk = Buffer.alloc(FILE_RANGE_CHUNK_BYTES + 1);
    const selected = Buffer.alloc(maxBytes);
    const hash = createHash("sha256");
    let offset = 0;
    let length = 0;
    let line = 1;
    let complete = false;
    let carry = 0;
    let insideKey = false;
    let markerTail = "";

    while (line <= end && offset < MAX_LINE_SCAN_BYTES) {
      const { bytesRead } = await file.read(chunk, carry, Math.min(FILE_RANGE_CHUNK_BYTES, MAX_LINE_SCAN_BYTES - offset), offset);
      const chunkEnd = carry + bytesRead;
      hash.update(chunk.subarray(carry, chunkEnd));
      offset += bytesRead;
      complete = bytesRead === 0 || offset === fileSize;
      // Keep a boundary CR with the next chunk so each CRLF can be handled together.
      carry = Number(!complete && chunk[chunkEnd - 1] === CR);
      const bytes = chunk.subarray(0, chunkEnd - carry);

      let position = 0;
      let prefixEnd = 0;
      while (position < bytes.length && line <= end) {
        const newline = bytes.indexOf(LF, position);
        const next = newline === -1 ? bytes.length : newline + 1;
        if (line < start) {
          prefixEnd = next;
        } else {
          const partEnd = newline === -1 ? next : newline - Number(newline > position && bytes[newline - 1] === CR);
          const separator = newline !== -1 && line < end;
          if (length + partEnd - position + Number(separator) > maxBytes) {
            throw rangeOutputLimit(path);
          }
          length += bytes.copy(selected, length, position, partEnd);
          if (separator) selected[length++] = LF;
        }
        position = next;
        if (newline !== -1) line++;
      }
      if (prefixEnd > 0) {
        // Keep only enough skipped text to recognize markers split across reads.
        const prefix = markerTail + bytes.toString("latin1", 0, prefixEnd);
        const scan = scanPrivateKeys(prefix, insideKey, false);
        insideKey = scan.insideKey;
        markerTail = prefix.slice(Math.max(scan.markerEnd, prefix.length - PRIVATE_KEY_MARKER_OVERLAP));
      }
      if (carry) chunk[0] = CR;
      if (complete) {
        // This chunk already contains the rest of the file; use it for exact metadata.
        for (let i = position; i < bytes.length; i++) {
          if (bytes[i] === LF) line++;
        }
        break;
      }
    }

    if (!complete && line <= end) {
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Line scan exceeds ${MAX_LINE_SCAN_BYTES} bytes: ${path}`);
    }
    return {
      complete,
      sha256: complete ? hash.digest("hex") : "",
      totalLines: line,
      text: scanPrivateKeys(selected.toString("utf8", 0, length), insideKey, true).text
    };
  } finally {
    await file.close();
  }
}

// A range can intersect a private key without containing both of its markers.
function scanPrivateKeys(text: string, insideKey: boolean, redact: boolean) {
  let keyStart = insideKey ? 0 : undefined;
  let copiedThrough = 0;
  let markerEnd = 0;
  const parts: string[] = [];
  for (const marker of text.matchAll(PRIVATE_KEY_MARKER)) {
    markerEnd = marker.index + marker[0].length;
    if (marker[1] === "BEGIN") {
      keyStart ??= marker.index;
    } else if (keyStart !== undefined) {
      if (redact) parts.push(text.slice(copiedThrough, keyStart), "[REDACTED_SECRET]");
      copiedThrough = markerEnd;
      keyStart = undefined;
    }
  }
  if (redact) {
    if (keyStart !== undefined && keyStart < text.length) {
      parts.push(text.slice(copiedThrough, keyStart), "[REDACTED_SECRET]");
    } else {
      parts.push(text.slice(copiedThrough));
    }
  }
  return { insideKey: keyStart !== undefined, markerEnd, text: parts.join("") };
}

export function rangeOutputLimit(path: string): RepoReaderError {
  return new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Requested lines exceed max_bytes: ${path}`);
}
