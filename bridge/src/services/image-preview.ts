import { posix } from "node:path";
import type { ImagePreviewInput } from "../contracts/image-preview.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { readFilePrefix } from "./bounded-read.js";
import type { PathSandbox } from "./path-sandbox.js";
import { resolveReviewableFile } from "./reviewable-file.js";

const MAX_BYTES = 1024 * 1024;
const MAX_PIXELS = 16_000_000;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

type Dimensions = { width: number; height: number };

export class ImagePreview {
  constructor(private readonly sandbox: PathSandbox) {}

  async read(options: Omit<ImagePreviewInput, "repo_id">) {
    const { repoPath, absolutePath, stat, warnings } = await resolveReviewableFile(this.sandbox, options.path, options.override_default_excludes);

    const extension = posix.extname(repoPath).toLowerCase();
    const mimeType = extension === ".png" ? "image/png"
      : extension === ".jpg" || extension === ".jpeg" ? "image/jpeg" : undefined;
    if (!mimeType) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Only PNG and JPEG previews are supported: ${repoPath}`);
    }

    const sizeError = () => new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Image exceeds 1 MiB: ${repoPath}`);
    if (stat.size > MAX_BYTES) throw sizeError();
    const { buffer, truncated } = await readFilePrefix(absolutePath, MAX_BYTES);
    if (truncated) throw sizeError();

    const dimensions = mimeType === "image/png" ? pngDimensions(buffer) : jpegDimensions(buffer);
    if (!dimensions?.width || !dimensions.height) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Invalid or unsupported ${mimeType} image: ${repoPath}`);
    }
    if (dimensions.width > MAX_PIXELS / dimensions.height) {
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Image exceeds 16 megapixels: ${repoPath}`);
    }

    return {
      buffer,
      metadata: {
        path: repoPath,
        mime_type: mimeType,
        size_bytes: buffer.byteLength,
        ...dimensions,
        warnings
      }
    };
  }
}

// Inspect the container without inflating pixel data.
function pngDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return;
  if (bytes.readUInt32BE(8) !== 13 || bytes.toString("latin1", 12, 16) !== "IHDR") return;
  let hasImageData = false;
  for (let offset = 33; offset + 12 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString("latin1", offset + 4, offset + 8);
    const end = offset + length + 12; // Length, type, data, CRC.
    if (end > bytes.length || type === "acTL" || type === "IHDR") return;
    if (type === "IDAT" && length > 0) hasImageData = true;
    if (type === "IEND") {
      if (length === 0 && end === bytes.length && hasImageData) {
        return { width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      }
      return;
    }
    offset = end;
  }
}

function jpegDimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length < 4 || bytes.readUInt16BE(0) !== 0xffd8 || bytes.readUInt16BE(bytes.length - 2) !== 0xffd9) return;
  const end = bytes.length - 2;
  let dimensions: Dimensions | undefined;
  for (let offset = 2; offset < end;) {
    if (bytes[offset++] !== 0xff) return;
    while (offset < end && bytes[offset] === 0xff) offset++;
    const marker = bytes[offset++]!;
    if (offset + 2 > end || marker === 0 || (marker >= 0xd0 && marker <= 0xd9)) return;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > end) return;
    // SOF markers carry dimensions; C4, C8, and CC are not SOF markers.
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      if (length < 11 || length !== 8 + 3 * bytes[offset + 7]! || dimensions) return;
      dimensions = { width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    if (marker === 0xda) return length >= 8 && offset + length < end ? dimensions : undefined;
    offset += length;
  }
}
