import { createHmac, randomBytes } from "node:crypto";
import { z } from "zod";
import type { SearchOptions } from "../../contracts/search.contract.js";
import { RepoReaderError } from "../../runtime/errors.js";
import { sha256 } from "../../runtime/sha256.js";

const positive = z.number().int().positive();
const nonnegative = z.number().int().nonnegative();
const PointSchema = z.object({ line: positive, offset: nonnegative, insideKey: z.boolean() });
const StampSchema = z.object({ id: z.string(), size: nonnegative, modified: z.string(), anchor: z.string() });
const PositionSchema = z.object({
  line: positive, // Next candidate, after replaying any before-context.
  point: PointSchema,
  unterminated: z.boolean().optional()
});
const CursorSchema = z.object({
  query: z.string(),
  treeCursor: z.string().optional(),
  pending: z.object({ path: z.string(), position: PositionSchema, stamp: StampSchema.optional() }).optional(),
  matchedCount: nonnegative
});
export type Point = z.infer<typeof PointSchema>;
export type Stamp = z.infer<typeof StampSchema>;
export type Position = z.infer<typeof PositionSchema>;
export type SearchCursor = z.infer<typeof CursorSchema>;
export const beginning: Point = { line: 1, offset: 0, insideKey: false };

// An arbitrary offset could start halfway through a credential or a PEM block.
// Only take the fast seek for a checkpoint issued by this process. On a server
// restart (or separate CLI invocations), rebuild state by scanning from line 1.
const key = randomBytes(32);
const sign = (body: string) => createHmac("sha256", key).update(body).digest("base64url");

export function encodeCursor(cursor: SearchCursor) {
  const body = Buffer.from(JSON.stringify(cursor)).toString("base64url");
  return `v3:${body}:${sign(body)}`;
}

export function parseCursor(options: SearchOptions): SearchCursor {
  const { cursor, query, mode, file_path, format, filters, select, start_line, end_line, context_lines, include_globs, exclude_globs } = options;
  const fingerprint = sha256(JSON.stringify([query, mode ?? "literal", file_path, format ?? "text", filters, select,
    start_line, end_line, context_lines ?? 0, include_globs, exclude_globs]));
  if (cursor === undefined) return { matchedCount: 0, query: fingerprint };
  try {
    const [version, body, mac, extra] = cursor.split(":");
    const decoded = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (version === "v2" && !file_path) {
      const legacy = z.object({
        treeCursor: z.string().optional(), matchedCount: nonnegative,
        pending: z.object({ path: z.string(), line: nonnegative }).optional()
      }).parse(decoded);
      return {
        query: fingerprint, treeCursor: legacy.treeCursor, matchedCount: legacy.matchedCount,
        pending: legacy.pending && { path: legacy.pending.path, position: { line: legacy.pending.line + 1, point: beginning } }
      };
    }
    const parsed = CursorSchema.parse(decoded);
    if (version === "v3" && mac && !extra && parsed.query === fingerprint && (!file_path || parsed.pending?.path === file_path)) {
      if (parsed.pending && sign(body) !== mac) parsed.pending.position.point = beginning;
      return parsed;
    }
  } catch {
    // Do not echo malformed input.
  }
  throw new RepoReaderError("VALIDATION_ERROR", "Invalid search cursor.");
}
