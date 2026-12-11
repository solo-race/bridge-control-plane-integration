import { readFile } from "node:fs/promises";
import { z } from "zod";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { FileClassifier } from "./file-classifier.js";
import { isExcludedByGlob, matchesGlob } from "./glob-service.js";
import { IgnoreEngine } from "./ignore-engine.js";
import { PathSandbox } from "./path-sandbox.js";
import { encodeTreeCursor, RepoTreeService } from "./repo-tree-service.js";

export type SearchOptions = {
  query: string;
  mode?: "literal" | "regex";
  include_globs?: string[];
  exclude_globs?: string[];
  context_lines?: number;
  max_results?: number;
  cursor?: string;
};

const ScanCursorSchema = z.object({
  treeCursor: z.string().optional(),
  pending: z.object({ path: z.string(), line: z.number().int().nonnegative() }).optional(),
  matchedCount: z.number().int().nonnegative(),
  skip: z.number().int().nonnegative().default(0)
});
type ScanCursor = z.infer<typeof ScanCursorSchema>;

export class SearchService {
  private readonly ignoreEngine = new IgnoreEngine();
  private readonly classifier = new FileClassifier(this.ignoreEngine);

  constructor(private readonly sandbox: PathSandbox) {}

  async search(options: SearchOptions) {
    const maxResults = Math.min(options.max_results ?? DEFAULT_LIMITS.max_search_results, DEFAULT_LIMITS.max_search_results);
    const contextLines = Math.min(options.context_lines ?? 0, 5);
    const matcher = createMatcher(options);
    const cursor = parseCursor(options.cursor);
    let { matchedCount, skip } = cursor;
    const tree = await new RepoTreeService(this.sandbox).tree({
      include_files: true,
      respect_default_excludes: true,
      cursor: cursor.treeCursor
    });
    const matches: Array<{
      path: string;
      line: number;
      column: number;
      text: string;
      before: string[];
      after: string[];
    }> = [];
    const page = (next?: ScanCursor) => ({
      results: matches,
      matched_count: matchedCount,
      returned_count: matches.length,
      truncated: next !== undefined,
      next_cursor: next ? encodeCursor(next) : undefined,
      warnings: [] as string[]
    });

    for (const [entryIndex, entry] of tree.entries.entries()) {
      if (entry.type !== "file") {
        continue;
      }
      if (!isIncluded(entry.path, options.include_globs) || isExcludedByGlob(entry.path, options.exclude_globs)) {
        continue;
      }
      if (this.ignoreEngine.isSensitiveCandidate(entry.path)) {
        continue;
      }
      const resolved = await this.sandbox.resolve(entry.path);
      const classification = await this.classifier.classify(entry.path, resolved.absolutePath);
      if (classification.is_binary) {
        continue;
      }
      const text = await readFile(resolved.absolutePath, "utf8");
      const lines = text.split(/\r?\n/);
      const startLine = cursor.pending?.path === entry.path ? cursor.pending.line : 0;
      for (let index = startLine; index < lines.length; index += 1) {
        const lineText = lines[index];
        const column = matcher.column(lineText);
        if (column === undefined) {
          continue;
        }
        if (matches.length === maxResults) {
          // Keep the next match's file in the tree walk so its normal path policies still apply.
          const previous = tree.entries[entryIndex - 1];
          return page({
            treeCursor: previous ? encodeTreeCursor(previous.path) : cursor.treeCursor,
            pending: { path: entry.path, line: index },
            matchedCount,
            skip
          });
        }
        matchedCount += 1;
        if (skip > 0) {
          skip -= 1;
          continue;
        }
        matches.push({
          path: entry.path,
          line: index + 1,
          column,
          text: lineText,
          before: lines.slice(Math.max(0, index - contextLines), index),
          after: lines.slice(index + 1, index + 1 + contextLines)
        });
      }
    }

    return page(tree.next_cursor ? { treeCursor: tree.next_cursor, matchedCount, skip } : undefined);
  }
}

function createMatcher(options: SearchOptions): { column: (line: string) => number | undefined } {
  if (options.mode === "regex") {
    try {
      const regex = new RegExp(options.query, "i");
      return {
        column: (line: string) => {
          const index = line.search(regex);
          return index >= 0 ? index + 1 : undefined;
        }
      };
    } catch {
      throw new RepoReaderError("VALIDATION_ERROR", "Invalid regex query.");
    }
  }

  const query = options.query.toLowerCase();
  return {
    column: (line: string) => {
      const index = line.toLowerCase().indexOf(query);
      return index >= 0 ? index + 1 : undefined;
    }
  };
}

function isIncluded(path: string, includeGlobs: string[] = []): boolean {
  if (includeGlobs.length === 0) {
    return true;
  }
  return includeGlobs.some((glob) => matchesGlob(path, glob));
}

function encodeCursor(cursor: ScanCursor): string {
  return `v2:${Buffer.from(JSON.stringify(cursor), "utf8").toString("base64url")}`;
}

function parseCursor(cursor?: string): ScanCursor {
  if (cursor?.startsWith("v2:")) {
    try {
      return ScanCursorSchema.parse(JSON.parse(Buffer.from(cursor.slice(3), "base64url").toString("utf8")));
    } catch {
      throw new RepoReaderError("VALIDATION_ERROR", "Invalid search cursor.");
    }
  }
  const offset = Number.parseInt(cursor ?? "", 10);
  return { matchedCount: 0, skip: Number.isSafeInteger(offset) && offset > 0 ? offset : 0 };
}
