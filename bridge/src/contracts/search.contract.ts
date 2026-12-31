import { z } from "zod";
import { RepoInputSchema, RepoRelativePathSchema } from "./repo.contract.js";

const Field = z.string().min(1).max(256).refine(path => path.split(".").every(key => key && key !== "__proto__"),
  "Use a dotted field path without empty segments.");
const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const Filter = z.object({
  field: Field,
  op: z.enum(["eq", "ne", "lt", "lte", "gt", "gte", "contains", "exists"]),
  value: z.union([z.string().max(4096), z.number(), z.boolean(), z.null()])
}).strict().refine(({ op, value }) => {
  if (op === "exists") return typeof value === "boolean";
  if (op === "contains") return typeof value === "string";
  return op === "eq" || op === "ne" || typeof value === "string" || typeof value === "number";
}, "Use a boolean for exists, a string for contains, and numbers or strings for ordering.");

export const SearchInputSchema = RepoInputSchema.extend({
  query: z.string().min(1).max(4096).optional().describe("Case-insensitive text match. Omit with file_path to read a range or use structured filters."),
  mode: z.enum(["literal", "regex"]).default("literal").describe("Regex uses RE2 syntax (no backreferences or lookaround)."),
  include_globs: z.array(z.string()).optional(),
  exclude_globs: z.array(z.string()).optional(),
  file_path: RepoRelativePathSchema.optional().describe("Search one approved file instead of walking the repository."),
  format: z.enum(["text", "jsonl", "json", "csv"]).optional().describe("Default text. Structured formats require select. JSON is one bounded document; CSV has a header and one row per line."),
  filters: z.array(Filter).max(16).optional().describe("AND on selected or other fields. Compare like types; strings (e.g. UTC timestamps) sort lexically."),
  select: z.array(Field).min(1).max(32).optional().describe("Return only these scalar fields, using dotted JSON paths (including array indices) or CSV headers."),
  start_line: z.number().int().positive().optional(),
  end_line: z.number().int().positive().optional(),
  context_lines: z.number().int().min(0).max(5).optional(),
  max_results: z.number().int().positive().optional(),
  max_bytes: z.number().int().min(2).optional().describe("UTF-8 budget for the serialized results array, subject to server limits."),
  cursor: z.string().max(32_768).optional().describe("Repeat the same search with next_cursor. For one file, reuse it at EOF to poll for appended lines.")
}).strict().superRefine((input, ctx) => {
  const issue = (message: string) => ctx.addIssue({ code: "custom", message });
  const structured = input.format && input.format !== "text";
  if (!input.file_path && (!input.query || structured || input.start_line || input.end_line)) {
    issue("Provide query for repository search; ranges and structured formats require file_path.");
  }
  if (input.file_path && (input.include_globs || input.exclude_globs)) issue("Use globs or file_path, not both.");
  if (input.start_line && input.end_line && input.start_line > input.end_line) issue("start_line must not exceed end_line.");
  if (input.mode === "regex" && !input.query) issue("Regex mode requires query.");
  if (structured && (!input.select || input.query || input.context_lines)) issue("Structured search requires select; use filters instead of text query or context.");
  if (!structured && (input.filters || input.select)) issue("Specify a structured format to use filters or select.");
  if (input.format === "json" && (input.start_line || input.end_line || input.cursor)) issue("JSON is a single document, not a sequence of lines.");
});
export type SearchInput = z.output<typeof SearchInputSchema>;
export type SearchOptions = Omit<SearchInput, "repo_id">;
export type SearchScalar = z.infer<typeof Scalar>;

const Match = z.object({ path: z.string(), line: z.number().int().positive() });
const SearchResultSchema = z.union([
  Match.extend({
    column: z.number().int().positive(),
    text: z.string(),
    text_truncated: z.boolean().optional(),
    before: z.array(z.string()).default([]),
    after: z.array(z.string()).default([])
  }),
  Match.extend({ fields: z.record(z.string(), Scalar) })
]);
export type SearchResult = z.infer<typeof SearchResultSchema>;

export const SearchResponseSchema = z.object({
  results: z.array(SearchResultSchema),
  matched_count: z.number().int().nonnegative(),
  returned_count: z.number().int().nonnegative(),
  truncated: z.boolean(),
  next_cursor: z.string().optional(),
  warnings: z.array(z.string()).default([])
});
