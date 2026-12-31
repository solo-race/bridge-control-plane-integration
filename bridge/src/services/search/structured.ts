import type { SearchOptions, SearchScalar } from "../../contracts/search.contract.js";
import { hasSecretValue, isSecretField, PRIVATE_KEY_MARKER } from "../../policies/secret-patterns.js";
import { RepoReaderError } from "../../runtime/errors.js";

type Filter = NonNullable<SearchOptions["filters"]>[number];

function compare(actual: unknown, { op, value }: Filter) {
  if (op === "exists") return (actual !== undefined) === value;
  if (actual === undefined || typeof actual === "object" && actual !== null) return false;
  if (op === "eq") return actual === value;
  if (op === "ne") return actual !== value;
  if (op === "contains") return typeof actual === "string" && typeof value === "string" && actual.includes(value);
  if (!(typeof actual === "string" && typeof value === "string" || typeof actual === "number" && typeof value === "number")) return false;
  switch (op) {
    case "gt": return actual > value;
    case "gte": return actual >= value;
    case "lt": return actual < value;
    case "lte": return actual <= value;
  }
}

function fieldReader(field: string, csv: boolean) {
  const parts = csv ? [field] : field.split(".");
  const sensitive = parts.some(isSecretField);
  return (record: unknown) => {
    let value = record;
    for (const part of parts) {
      if (!value || typeof value !== "object" || !Object.hasOwn(value, part)) return undefined;
      value = (value as Record<string, unknown>)[part];
    }
    if (sensitive || typeof value === "string" && (value.search(PRIVATE_KEY_MARKER) >= 0 || hasSecretValue(value))) {
      return "[REDACTED_SECRET]";
    }
    return value;
  };
}

// CSV here is deliberately line-oriented. Reject unterminated quotes rather
// than guessing where a multi-line record ends (and misaligning secret columns).
function csvCells(text: string, line: number) {
  const cells: string[] = [];
  const cell = /(?:"((?:[^"]|"")*)"|([^",\r\n]*))(,|$)/y;
  for (;;) {
    const match = cell.exec(text);
    if (!match || cells.length === 4096) throw new RepoReaderError("VALIDATION_ERROR", `Invalid or oversized single-line CSV row at line ${line}.`);
    cells.push(match[1]?.replaceAll('""', '"') ?? match[2]);
    if (!match[3]) return cells;
  }
}

export function structuredQuery(options: SearchOptions, csvHeader?: string) {
  const csv = options.format === "csv";
  const columns = csv ? csvCells(csvHeader ?? "", 1) : [];
  if (csv && (columns.some(name => !name) || new Set(columns).size !== columns.length)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Expected unique, nonempty CSV headers.");
  }
  const filters = (options.filters ?? []).map(filter => ({ filter, read: fieldReader(filter.field, csv) }));
  const projections = (options.select ?? []).map(field => ({ field, read: fieldReader(field, csv) }));

  return (text: string, line: number, terminated: boolean): Record<string, SearchScalar> | "pending" | undefined => {
    if (!text.trim() && options.format !== "json") return;
    let record: unknown;
    if (csv) {
      const values = csvCells(text, line);
      if (values.length !== columns.length) throw new RepoReaderError("VALIDATION_ERROR", `CSV column count changed at line ${line}.`);
      record = Object.fromEntries(columns.map((key, i) => [key, values[i]]));
    } else {
      try {
        record = JSON.parse(text);
      } catch {
        if (!terminated && options.format === "jsonl") return "pending";
        // Do not include JSON.parse's input excerpt in an error or audit record.
        throw new RepoReaderError("VALIDATION_ERROR", `Invalid JSON at line ${line}.`);
      }
    }
    if (!filters.every(({ filter, read }) => compare(read(record), filter))) return;
    const fields: Record<string, SearchScalar> = {};
    for (const { field, read } of projections) {
      const value = read(record);
      if (value === undefined) continue;
      if (value !== null && typeof value !== "string" && typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
        throw new RepoReaderError("VALIDATION_ERROR", `Select only scalar fields (line ${line}).`);
      }
      fields[field] = value;
    }
    return fields;
  };
}
