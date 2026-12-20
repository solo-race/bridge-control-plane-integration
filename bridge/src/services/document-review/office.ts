import { posix } from "node:path";
import type { SaxesTagNS } from "saxes";
import { RepoReaderError } from "../../runtime/errors.js";
import { OfficePackage, officeError, officeLimit, partTarget } from "./office-package.js";
import { MAX_ITEM_CHARS, reviewItem, type ExtractedDocument, type ReviewItem, type ReviewWindow } from "./types.js";

const WORD = [
  "http://schemas.openxmlformats.org/wordprocessingml/2006/main",
  "http://purl.oclc.org/ooxml/wordprocessingml/main"
];
const SHEET = [
  "http://schemas.openxmlformats.org/spreadsheetml/2006/main",
  "http://purl.oclc.org/ooxml/spreadsheetml/main"
];
const RELATIONSHIP = [
  "http://schemas.openxmlformats.org/officeDocument/2006/relationships",
  "http://purl.oclc.org/ooxml/officeDocument/relationships"
];
const PACKAGE_RELS = "http://schemas.openxmlformats.org/package/2006/relationships";
const MAX_ROW = 1_048_576;
const MAX_SHEETS = 1024;

export async function extractOffice(
  buffer: Buffer, format: "docx" | "xlsx", window: ReviewWindow
): Promise<ExtractedDocument> {
  let archive: OfficePackage | undefined;
  try {
    archive = await OfficePackage.open(buffer);
    let main = format === "docx" ? "word/document.xml" : "xl/workbook.xml";
    if (archive.has("_rels/.rels")) {
      const [relation, ...rest] = await relationships(archive, "_rels/.rels", ["officeDocument"]);
      if (!relation || rest.length) throw officeError();
      main = relationshipTarget("", relation);
    }
    return format === "docx"
      ? await paragraphs(archive, main, window)
      : await worksheet(archive, main, window);
  } catch (error) {
    // Do not include ZIP entry names, parser details, or XML snippets in error responses.
    if (error instanceof RepoReaderError) throw error;
    throw officeError();
  } finally {
    archive?.close();
  }
}

type Relationship = { id: string; type: string; target: string; mode: string | undefined };

async function relationships(archive: OfficePackage, part: string, types: readonly string[]): Promise<Relationship[]> {
  const results: Relationship[] = [];
  const ids = new Set<string>();
  await archive.xml(part, {
    open(tag, stack) {
      if (stack.length === 1) ensureRoot(tag, [PACKAGE_RELS], "Relationships");
      if (stack.length !== 2 || !tagIs(tag, [PACKAGE_RELS], "Relationship")) return;
      const type = attr(tag, "Type");
      const name = types.find((name) => RELATIONSHIP.some((namespace) => type === `${namespace}/${name}`));
      if (!name) return;
      const id = attr(tag, "Id");
      const target = attr(tag, "Target");
      if (!id || id.length > 255 || ids.has(id) || !target || target.length > 1024) throw officeError();
      if (ids.size >= 4096) throw officeLimit();
      ids.add(id);
      results.push({ id, type: name, target, mode: attr(tag, "TargetMode") });
    }
  });
  return results;
}

function relationshipTarget(part: string, relation: Relationship): string {
  if (relation.mode !== undefined && relation.mode !== "Internal") throw officeError();
  return partTarget(part, relation.target);
}

async function paragraphs(archive: OfficePackage, part: string, { start, limit }: ReviewWindow): Promise<ExtractedDocument> {
  const items: ReviewItem[] = [];
  const active: { depth: number; index: number; text: string }[] = [];
  let body: SaxesTagNS | undefined;
  let count = 0;
  let next_start: number | null = null;
  await archive.xml(part, {
    open(tag, stack) {
      if (stack.length === 1) ensureRoot(tag, WORD, "document");
      if (stack.length === 2 && tagIs(tag, WORD, "body")) body = tag;
      if (stack[1] !== body || !body) return;
      if (tagIs(tag, WORD, "p")) {
        count++;
        if (count > MAX_ROW) throw officeLimit();
        if (count >= start && count < start + limit) active.push({ depth: stack.length, index: count, text: "" });
        else if (count === start + limit) next_start = count;
      }
      const paragraph = active.at(-1);
      if (!paragraph || !isParagraphRun(stack, paragraph.depth)) return;
      if (tagIs(tag, WORD, "tab")) paragraph.text = appendText(paragraph.text, "\t");
      else if (tagIs(tag, WORD, "br") || tagIs(tag, WORD, "cr")) paragraph.text = appendText(paragraph.text, "\n");
    },
    text(text, stack) {
      const paragraph = active.at(-1);
      if (paragraph && tagIs(stack.at(-1), WORD, "t") && isParagraphRun(stack, paragraph.depth)) {
        paragraph.text = appendText(paragraph.text, text);
      }
    },
    close(_tag, stack) {
      const paragraph = active.at(-1);
      if (paragraph && stack.length === paragraph.depth) {
        items.push(reviewItem(paragraph.index, paragraph.text));
        active.pop();
      }
    }
  });
  if (!body) throw officeError();
  items.sort((a, b) => a.index - b.index);
  return { items, next_start };
}

function isParagraphRun(stack: readonly SaxesTagNS[], depth: number): boolean {
  if (!tagIs(stack.at(-2), WORD, "r")) return false;
  for (let i = stack.length - 3; i >= depth - 1; i--) {
    if (tagIs(stack[i], WORD, "p")) return i === depth - 1;
  }
  return false;
}

type Cell = { ref: string; type: string | undefined; value: string };
type Row = { index: number; cells: Cell[]; omitted: boolean };

async function worksheet(archive: OfficePackage, part: string, window: ReviewWindow): Promise<ExtractedDocument> {
  const sheets: { id: string; name: string }[] = [];
  await archive.xml(part, {
    open(tag, stack) {
      if (stack.length === 1) ensureRoot(tag, SHEET, "workbook");
      if (stack.length !== 3 || !tagIs(stack[1], SHEET, "sheets") || !tagIs(tag, SHEET, "sheet")) return;
      const id = Object.values(tag.attributes).find(({ local, uri }) => local === "id" && RELATIONSHIP.includes(uri))?.value;
      const name = attr(tag, "name");
      if (!id || id.length > 255 || !name || name.length > 255) throw officeError();
      if (sheets.length >= MAX_SHEETS) throw officeLimit();
      sheets.push({ id, name });
    }
  });
  if (sheets.length === 0) throw officeError();
  const sheet = sheets[window.sheet - 1];
  if (!sheet) throw new RepoReaderError("VALIDATION_ERROR", "Sheet index is outside the workbook.");
  const relPart = posix.join(posix.dirname(part), "_rels", `${posix.basename(part)}.rels`);
  const rels = await relationships(archive, relPart, ["worksheet", "sharedStrings"]);
  const sheetRel = rels.find(({ id, type }) => id === sheet.id && type === "worksheet");
  if (!sheetRel) throw officeError();
  const { rows, next_start } = await readRows(archive, relationshipTarget(part, sheetRel), window);
  const shared = new Map<number, string>();
  for (const row of rows) {
    for (const cell of row.cells) {
      if (cell.type === "s") shared.set(sharedIndex(cell.value), "");
    }
  }
  if (shared.size) {
    const strings = rels.filter(({ type }) => type === "sharedStrings");
    if (strings.length > 1) throw officeError();
    const stringsPart = strings[0] ? relationshipTarget(part, strings[0])
      : posix.join(posix.dirname(part), "sharedStrings.xml");
    await readSharedStrings(archive, stringsPart, shared);
  }
  return {
    items: rows.map((row) => formatRow(row, shared)),
    next_start,
    sheet: { index: window.sheet, name: sheet.name },
    sheet_count: sheets.length
  };
}

async function readRows(archive: OfficePackage, part: string, { start, limit }: ReviewWindow) {
  const rows: Row[] = [];
  let hasData = false;
  let index = 0;
  let next_start: number | null = null;
  let row: Row | undefined;
  let column = 0;
  let cell: Cell | undefined;
  await archive.xml(part, {
    open(tag, stack) {
      if (stack.length === 1) ensureRoot(tag, SHEET, "worksheet");
      if (stack.length === 2 && tagIs(tag, SHEET, "sheetData")) hasData = true;
      if (stack.length === 3 && tagIs(stack[1], SHEET, "sheetData") && tagIs(tag, SHEET, "row")) {
        const number = attr(tag, "r");
        const next = number === undefined ? index + 1 : decimal(number, MAX_ROW);
        if (next <= index || next > MAX_ROW) throw officeError();
        index = next;
        column = 0;
        if (index < start) return;
        if (rows.length < limit) row = { index, cells: [], omitted: false };
        else next_start ??= index;
      }
      if (row && stack.length === 4 && tagIs(tag, SHEET, "c")) {
        const ref = attr(tag, "r");
        if (ref === undefined) {
          column++;
        } else {
          const match = /^([A-Z]{1,3})([1-9]\d{0,6})$/u.exec(ref);
          if (!match || Number(match[2]) !== row.index) throw officeError();
          const current = [...match[1]!].reduce((value, letter) => value * 26 + letter.charCodeAt(0) - 64, 0);
          if (current <= column) throw officeError();
          column = current;
        }
        if (column > 16_384) throw officeError();
        cell = { ref: ref ?? `${columnName(column)}${row.index}`, type: attr(tag, "t"), value: "" };
      }
    },
    text(text, stack) {
      if (!cell) return;
      if (cell.type === "inlineStr" ? isRichText(stack, 4, "is") : stack.length === 5 && tagIs(stack[4], SHEET, "v")) {
        cell.value = appendText(cell.value, text);
      }
    },
    close(tag, stack) {
      if (row && cell && stack.length === 4 && tagIs(tag, SHEET, "c")) {
        if (cell.value !== "") {
          // Even an empty value from the shared string table has a cell label.
          if (row.cells.length >= MAX_ITEM_CHARS / 5) row.omitted = true;
          else row.cells.push(cell);
        }
        cell = undefined;
      }
      if (row && stack.length === 3 && tagIs(tag, SHEET, "row")) {
        rows.push(row);
        row = undefined;
      }
    }
  });
  if (!hasData) throw officeError();
  return { rows, next_start };
}

async function readSharedStrings(archive: OfficePackage, part: string, shared: Map<number, string>) {
  let index = -1;
  await archive.xml(part, {
    open(tag, stack) {
      if (stack.length === 1) ensureRoot(tag, SHEET, "sst");
      if (stack.length === 2 && tagIs(tag, SHEET, "si")) index++;
    },
    text(text, stack) {
      const current = shared.get(index);
      if (current !== undefined && isRichText(stack, 1, "si")) shared.set(index, appendText(current, text));
    }
  });
  for (const requested of shared.keys()) {
    if (requested > index) throw officeError();
  }
}

function formatRow(row: Row, shared: Map<number, string>): ReviewItem {
  let text = "";
  for (const cell of row.cells) {
    const value = cell.type === "s" ? shared.get(sharedIndex(cell.value))! : cell.value;
    text = appendText(text, `${text ? "\t" : ""}${cell.ref}: `);
    text = appendText(text, value);
    if (text.length > MAX_ITEM_CHARS) break;
  }
  const item = reviewItem(row.index, text);
  if (row.omitted) item.truncated = true;
  return item;
}

function columnName(column: number): string {
  let name = "";
  for (let current = column; current > 0; current = Math.floor((current - 1) / 26)) {
    name = String.fromCharCode(65 + (current - 1) % 26) + name;
  }
  return name;
}

function appendText(current: string, text: string): string {
  return current + text.slice(0, MAX_ITEM_CHARS + 1 - current.length);
}

function decimal(text: string, max: number): number {
  if (!/^\d{1,10}$/u.test(text) || Number(text) > max) throw officeError();
  return Number(text);
}

function sharedIndex(text: string): number {
  return decimal(text, 0xffff_ffff);
}

function attr(tag: SaxesTagNS, key: string): string | undefined {
  const attribute = tag.attributes[key];
  return attribute?.uri === "" ? attribute.value : undefined;
}

function isRichText(stack: readonly SaxesTagNS[], offset: number, container: string): boolean {
  return tagIs(stack[offset], SHEET, container) && tagIs(stack.at(-1), SHEET, "t")
    && (stack.length === offset + 2 || (stack.length === offset + 3 && tagIs(stack[offset + 1], SHEET, "r")));
}

function tagIs(tag: SaxesTagNS | undefined, namespaces: readonly string[], local: string): boolean {
  return !!tag && tag.local === local && namespaces.includes(tag.uri);
}

function ensureRoot(tag: SaxesTagNS, namespaces: readonly string[], local: string): void {
  if (!tagIs(tag, namespaces, local)) throw officeError();
}
