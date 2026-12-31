import { constants, type BigIntStats } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { DEFAULT_LIMITS } from "../../policies/limits.js";
import { hasSecretValue, PRIVATE_KEY_MARKER } from "../../policies/secret-patterns.js";
import { RepoReaderError } from "../../runtime/errors.js";
import { isNotFoundError } from "../../runtime/fs-helpers.js";
import { sha256 } from "../../runtime/sha256.js";
import { readAt } from "../bounded-read.js";
import { classifyPrefix, FILE_PREFIX_BYTES } from "../file-classifier.js";
import { isPublicEnvTemplatePath } from "../ignore-engine.js";
import { checkParents, type PathSandbox } from "../path-sandbox.js";
import { resolveReviewableFile } from "../reviewable-file.js";
import { beginning, type Point, type Position, type SearchCursor, type Stamp } from "./cursor.js";

const BLOCK = 64 * 1024;
const MAX_ROW = 4 * 1024 * 1024;

export class SearchRecordLimitError extends RepoReaderError {}

export type Row = { start: Point; next: Point; text: string; terminated: boolean; masked: boolean };

function changed() {
  return new RepoReaderError("VALIDATION_ERROR", "Search file changed or was truncated. Restart without the cursor.", {
    retryable: true, diagnostics: { reason: "FILE_CHANGED" }
  });
}

function identity(stat: BigIntStats) {
  return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}`;
}

function modified(stat: BigIntStats) {
  return `${stat.ctimeNs}:${stat.mtimeNs}`;
}

class SearchSource {
  readonly size: number;
  extendedLastLine = false;
  private head?: Buffer;
  private checkpoint?: Stamp;
  private tail?: { end: number; bytes: Buffer };

  constructor(private readonly file: FileHandle, private readonly stat: BigIntStats, private readonly signal?: AbortSignal) {
    this.size = Number(stat.size);
  }

  async read(offset: number, length: number) {
    this.signal?.throwIfAborted();
    if (this.head && offset + length <= this.head.length) return this.head.subarray(offset, offset + length);
    const bytes = Buffer.allocUnsafe(length);
    const used = this.head && offset < this.head.length ? this.head.copy(bytes, 0, offset) : 0;
    if (await readAt(this.file, bytes.subarray(used), offset + used, this.signal) !== length - used) throw changed();
    // A scan or small append can supply the new anchor in two adjacent reads.
    const end = offset + length;
    const tailStart = this.size - FILE_PREFIX_BYTES;
    if (end > tailStart) {
      const part = bytes.subarray(Math.max(0, tailStart - offset));
      this.tail = { end, bytes: this.tail?.end === offset ? Buffer.concat([this.tail.bytes, part]) : part };
    }
    return bytes;
  }

  async prefix() {
    return this.head ??= await this.read(0, Math.min(this.size, FILE_PREFIX_BYTES));
  }

  // Detect rotation, shrinkage and common copy-truncate/regrow cases without
  // rereading a growing log's entire prefix for each page. Not a file checksum.
  async stamp(size = this.size): Promise<Stamp> {
    if (this.checkpoint?.size === size) return this.checkpoint;
    const first = (await this.prefix()).subarray(0, size);
    const last = Math.min(size - first.length, FILE_PREFIX_BYTES);
    const tail = this.tail?.end === size && this.tail.bytes.length >= last
      ? this.tail.bytes.subarray(this.tail.bytes.length - last)
      : await this.read(size - last, last);
    const anchor = sha256(Buffer.concat([first, tail]));
    this.checkpoint = { id: identity(this.stat), modified: modified(this.stat), size, anchor };
    return this.checkpoint;
  }

  async resume(old: Stamp, position: Position) {
    if (identity(this.stat) !== old.id || this.size < old.size ||
      this.size === old.size && modified(this.stat) !== old.modified ||
      (await this.stamp(old.size)).anchor !== old.anchor) throw changed();
    // A newline just seals the record. If the writer was still appending
    // text to that line, the next scan must reconsider the whole line.
    if (position.unterminated && this.size > old.size) {
      const join = await this.read(old.size, Math.min(2, this.size - old.size));
      this.extendedLastLine = join[0] !== 10 && !(join[0] === 13 && join[1] === 10);
    }
  }

  async *rows(point = beginning, document = false): AsyncGenerator<Row> {
    // Split bytes, not decoded chunks: neither CRLF nor a UTF-8 code point
    // crossing a read boundary can change a line number, offset or character.
    let segments: Buffer[] = [];
    for (let offset = point.offset; offset < this.size;) {
      const block = await this.read(offset, Math.min(BLOCK, this.size - offset));
      for (let start = 0; start < block.length;) {
        const newline = document ? -1 : block.indexOf(10, start);
        const end = newline < 0 ? block.length : newline;
        const length = offset + end - point.offset;
        if (length > MAX_ROW) {
          throw new SearchRecordLimitError("SIZE_LIMIT_EXCEEDED", `Search record exceeds ${MAX_ROW} bytes at line ${point.line}.`);
        }
        const part = block.subarray(start, end);
        if (newline < 0 && offset + end < this.size) {
          segments.push(part);
          break;
        }
        const bytes = segments.length ? Buffer.concat([...segments, part], length) : part;
        segments = [];
        const terminated = newline >= 0;
        const text = bytes.toString("utf8", point.offset === 0 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0,
          length - Number(terminated && bytes[length - 1] === 13));
        let { insideKey } = point;
        let masked = insideKey;
        if (text.includes("PRIVATE KEY-----")) {
          for (const marker of text.matchAll(PRIVATE_KEY_MARKER)) {
            masked = true;
            insideKey = marker[1] === "BEGIN";
          }
        }
        const next = { line: point.line + 1, offset: offset + end + Number(terminated), insideKey };
        yield { start: point, next, text: masked ? "[REDACTED_SECRET]" : text, terminated, masked };
        point = next;
        start = end + 1;
      }
      offset += block.length;
    }
  }
}

export type { SearchSource };

export async function searchFile(
  sandbox: PathSandbox, path: string, targeted: boolean, pending: SearchCursor["pending"],
  scan: (source: SearchSource) => Promise<Position | undefined>, signal?: AbortSignal
): Promise<SearchCursor["pending"]> {
  try {
    const resolved = await resolveReviewableFile(sandbox, path);
    if (targeted && path.includes("/")) await checkParents((await sandbox.resolve(".")).absolutePath, path, "existing");
    const { absolutePath, stat } = resolved;
    const file = await open(absolutePath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const before = await file.stat({ bigint: true });
      if (!before.isFile() || Number(before.dev) !== stat.dev || Number(before.ino) !== stat.ino) throw changed();
      if (before.nlink !== 1n) {
        if (!targeted) return;
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Search requires a regular file without links.");
      }
      const source = new SearchSource(file, before, signal);
      if (pending) await source.resume(pending.stamp, pending.position);
      if (classifyPrefix(path, await source.prefix()).is_binary) {
        if (targeted) throw new RepoReaderError("BINARY_FILE_REJECTED", `Binary file blocked: ${path}`);
        return;
      }
      if (isPublicEnvTemplatePath(path) || isPublicEnvTemplatePath(resolved.realRepoPath)) {
        if (source.size > DEFAULT_LIMITS.max_bytes_per_file) {
          throw new SearchRecordLimitError("SIZE_LIMIT_EXCEEDED", "Public env template exceeds the full-file secret check limit.");
        }
        if (hasSecretValue((await source.read(0, source.size)).toString("utf8"))) {
          throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${path}`);
        }
      }
      const position = await scan(source);
      const stamp = position && await source.stamp();
      const after = await lstat(absolutePath, { bigint: true });
      if (identity(before) !== identity(after) || after.nlink !== 1n || after.size < before.size ||
        after.size === before.size && modified(after) !== modified(before)) throw changed();
      if (position && stamp) return { path, position, stamp };
    } finally {
      await file.close();
    }
  } catch (error) {
    if (pending && isNotFoundError(error)) throw changed();
    throw error;
  }
}
