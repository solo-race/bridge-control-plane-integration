import type { SearchOptions, SearchResult } from "../../contracts/search.contract.js";
import { DEFAULT_LIMITS } from "../../policies/limits.js";
import { redactSecretValues } from "../../policies/secret-patterns.js";
import { RepoReaderError } from "../../runtime/errors.js";
import { beginning, type Position } from "./cursor.js";
import { textMatcher } from "./matcher.js";
import type { Row, SearchSource } from "./source.js";
import { structuredQuery } from "./structured.js";

type TextResult = Extract<SearchResult, { text: string }>;

function tooLarge() {
  return new RepoReaderError("SIZE_LIMIT_EXCEEDED", "One result exceeds max_bytes. Increase the budget or select smaller fields.");
}

// Keep the match visible even when the line alone would swallow the page.
// The column is still relative to the original (redacted) line.
function excerpt(result: TextResult, budget: number): TextResult {
  const clipped = { ...result, text: "", before: [], after: [], text_truncated: true };
  const remaining = budget - Buffer.byteLength(JSON.stringify(clipped));
  if (!result.text && remaining >= 0) return clipped;
  for (let width = remaining; width > 0; width = Math.floor(width / 2)) {
    const from = Math.max(0, result.column - 1 - Math.floor(width / 4));
    const text = result.text.slice(from, from + width).replace(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/g, "");
    if (text && Buffer.byteLength(JSON.stringify(text)) - 2 <= remaining) return { ...clipped, text };
  }
  throw tooLarge();
}

export class SearchPage {
  readonly results: SearchResult[] = [];
  readonly warnings = new Set<string>();
  private readonly maxResults: number;
  private readonly maxBytes: number;
  private readonly column: (line: string) => number;
  private used = 2; // JSON array brackets
  truncated = false;

  constructor(private readonly options: SearchOptions, limit: number) {
    this.maxResults = Math.min(options.max_results ?? Infinity, DEFAULT_LIMITS.max_search_results);
    this.maxBytes = Math.min(options.max_bytes ?? Infinity, limit, DEFAULT_LIMITS.max_bytes_per_file);
    this.column = textMatcher(options);
  }

  private add(result: SearchResult) {
    const budget = this.maxBytes - this.used - Number(this.results.length > 0);
    const characters = "text" in result
      ? [result.text, ...result.before, ...result.after].reduce((n, s) => n + s.length, 0)
      : Object.values(result.fields).reduce<number>((n, v) => n + (typeof v === "string" ? v.length : 0), 0);
    // Avoid materializing a multi-MiB serialized line just to reject it.
    let size = characters > budget ? Infinity : Buffer.byteLength(JSON.stringify(result));
    if (this.results.length >= this.maxResults || size > budget) {
      if (this.results.length) {
        this.truncated = true;
        return false;
      }
      if (!("text" in result)) throw tooLarge();
      result = excerpt(result, budget);
      size = Buffer.byteLength(JSON.stringify(result));
      this.warnings.add("Long text clipped to max_bytes; context omitted.");
    }
    this.used += size + Number(this.results.length > 0);
    // A tiny projected value or excerpt may be a V8 slice retaining the
    // entire multi-MiB source line. Keep only the budgeted result alive.
    this.results.push(structuredClone(result));
    return true;
  }

  async scan(source: SearchSource, path: string, resume?: Position): Promise<Position | undefined> {
    const { format, start_line = 1, end_line = Infinity, context_lines = 0, file_path } = this.options;
    const target = Math.max(start_line, (resume?.line ?? 1) - Number(source.extendedLastLine));
    if (source.extendedLastLine) this.warnings.add("The last line was extended; rechecked it for matches.");
    const document = format === "json";
    if (document && !source.size) throw new RepoReaderError("VALIDATION_ERROR", "Expected a JSON document.");
    let point = resume?.point ?? beginning;
    let tailContext: Position["point"] | undefined;
    const rows = source.rows(point, document);
    let header: Row | undefined;
    if (format === "csv") {
      // Keep the buffered remainder of the first block. Only a cursor
      // seeking into the data needs a separate iterator for the header.
      const fromStart = point.offset === 0 ? rows : source.rows();
      header = (await fromStart.next()).value;
      if (header && point.offset === 0) {
        point = header.next;
        if (!header.terminated) tailContext = header.start;
      }
    }
    const project = format && format !== "text" ? structuredQuery(this.options, header?.text) : undefined;
    if (point.line > end_line) return;
    const before: Row[] = [];
    const window: Row[] = [];

    // A bounded lookahead supplies after-context. A cursor records only the
    // oldest before-context position, never any part of the matching text.
    const visit = (): Position | undefined => {
      const row = window.shift()!;
      const { line } = row.start;
      const retry = { line, point: before[0]?.start ?? row.start };
      if (!row.terminated) tailContext = retry.point;
      if (line >= target) {
        if (project) {
          if (row.masked) {
            this.warnings.add("Private key records omitted.");
          } else {
            const fields = project(row.text, line, row.terminated);
            if (fields === "pending") {
              this.warnings.add("Incomplete final JSONL record; poll with next_cursor after append.");
              return retry;
            }
            if (fields && !this.add({ path, line, fields })) return retry;
          }
        } else {
          const candidate = this.column(row.text);
          const text = candidate ? redactSecretValues(row.text) : row.text;
          const column = text === row.text ? candidate : this.column(text);
          if (column && !this.add({
            path, line, column, text,
            before: before.map(item => redactSecretValues(item.text)),
            after: window.map(item => redactSecretValues(item.text))
          })) return retry;
        }
      }
      if (context_lines) {
        before.push(row);
        if (before.length > context_lines) before.shift();
      }
      return;
    };

    for await (const row of rows) {
      if (!row.terminated) tailContext = row.start;
      point = row.next;
      if (row.start.line >= start_line && row.start.line >= target - context_lines) {
        window.push(row);
        if (window.length > context_lines) {
          const retry = visit();
          if (retry) return retry;
        }
      }
      if (row.start.line >= end_line) break;
    }
    while (window.length) {
      const retry = visit();
      if (retry) return retry;
    }
    if (!file_path || document || point.line > end_line) return;
    return { line: point.line, point: tailContext ?? before[0]?.start ?? point, unterminated: !!tailContext };
  }
}
