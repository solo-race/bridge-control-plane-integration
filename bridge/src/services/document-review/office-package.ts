import { posix } from "node:path";
import { SaxesParser, type SaxesTagNS } from "saxes";
import { fromBufferPromise, type Entry, type ZipFile } from "yauzl";
import { RepoReaderError } from "../../runtime/errors.js";

const MAX_ZIP_ENTRIES = 4096;
const MAX_PART_BYTES = 8 * 1024 * 1024;
const MAX_EXPANDED_BYTES = 16 * 1024 * 1024;
const MAX_XML_DEPTH = 128;

export function officeError(): RepoReaderError {
  return new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Invalid or unsupported Office document.");
}

export function officeLimit(): RepoReaderError {
  return new RepoReaderError("SIZE_LIMIT_EXCEEDED", "Office document exceeds the review expansion limits.");
}

export class OfficePackage {
  private readonly entries = new Map<string, Entry>();
  private expandedBytes = 0;

  private constructor(private readonly zip: ZipFile) {}

  static async open(buffer: Buffer): Promise<OfficePackage> {
    const zip = await fromBufferPromise(buffer, {
      lazyEntries: true, autoClose: false, strictFileNames: true, validateEntrySizes: true
    });
    try {
      if (zip.entryCount > MAX_ZIP_ENTRIES) throw officeLimit();
      const archive = new OfficePackage(zip);
      for await (const entry of zip.eachEntry()) {
        if (archive.entries.has(entry.fileName)) throw officeError();
        archive.entries.set(entry.fileName, entry);
      }
      return archive;
    } catch (error) {
      zip.close();
      throw error;
    }
  }

  close(): void {
    this.zip.close();
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  async xml(name: string, handlers: XmlHandlers): Promise<void> {
    const entry = this.entries.get(name);
    if (!entry || !entry.canDecodeFileData()) throw officeError();
    if (entry.uncompressedSize > MAX_PART_BYTES || this.expandedBytes + entry.uncompressedSize > MAX_EXPANDED_BYTES) {
      throw officeLimit();
    }
    const stream = await this.zip.openReadStreamPromise(entry);
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const data of stream as AsyncIterable<Buffer>) {
      length += data.length;
      if (length > MAX_PART_BYTES || this.expandedBytes + length > MAX_EXPANDED_BYTES) throw officeLimit();
      chunks.push(data);
    }
    this.expandedBytes += length;
    parseXml(Buffer.concat(chunks, length), handlers);
  }
}

// Resolve relationship targets against the package part, never the host filesystem.
export function partTarget(source: string, target: string): string {
  if (!target || /[:%?#\\]/u.test(target) || target.startsWith("//")
    || [...target].some((character) => character.charCodeAt(0) < 32)) throw officeError();
  const path = target.startsWith("/") ? target.slice(1) : posix.join(posix.dirname(source), target);
  const normal = posix.normalize(path);
  if (normal === "." || normal === ".." || normal.startsWith("../") || normal.endsWith("/")) throw officeError();
  return normal;
}

type XmlVisitor = (tag: SaxesTagNS, stack: readonly SaxesTagNS[]) => void;
type XmlHandlers = {
  open?: XmlVisitor;
  close?: XmlVisitor;
  text?: (text: string, stack: readonly SaxesTagNS[]) => void;
};

function parseXml(buffer: Buffer, handlers: XmlHandlers): void {
  const encoding = buffer[0] === 0xff && buffer[1] === 0xfe ? "utf-16le"
    : buffer[0] === 0xfe && buffer[1] === 0xff ? "utf-16be" : "utf-8";
  const text = new TextDecoder(encoding, { fatal: true }).decode(buffer);
  const stack: SaxesTagNS[] = [];
  const parser = new SaxesParser({ xmlns: true });
  parser.on("xmldecl", (decl) => {
    const declared = decl.encoding?.toLowerCase();
    if (declared && declared !== encoding && !(declared === "utf-16" && encoding.startsWith("utf-16"))) {
      throw officeError();
    }
  });
  parser.on("doctype", () => { throw officeError(); });
  parser.on("error", () => { throw officeError(); });
  parser.on("opentag", (tag) => {
    if (stack.length >= MAX_XML_DEPTH) throw officeLimit();
    stack.push(tag);
    handlers.open?.(tag, stack);
  });
  parser.on("closetag", (tag) => {
    handlers.close?.(tag, stack);
    stack.pop();
  });
  parser.on("text", (content) => handlers.text?.(content, stack));
  parser.on("cdata", (content) => handlers.text?.(content, stack));
  parser.write(text).close();
}
