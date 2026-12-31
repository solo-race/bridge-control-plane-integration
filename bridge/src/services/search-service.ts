import { SearchInputSchema, type SearchOptions } from "../contracts/search.contract.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError, toRepoReaderError } from "../runtime/errors.js";
import { isExcludedByGlob, isIncludedByGlob } from "./glob-service.js";
import type { PathSandbox } from "./path-sandbox.js";
import { encodeTreeCursor, RepoTreeService } from "./repo-tree-service.js";
import { encodeCursor, parseCursor, type SearchCursor } from "./search/cursor.js";
import { SearchPage } from "./search/page.js";
import { searchFile, SearchRecordLimitError } from "./search/source.js";

export class SearchService {
  constructor(private readonly sandbox: PathSandbox, private readonly limit: number = DEFAULT_LIMITS.max_bytes_per_file) {}

  async search(input: SearchOptions, signal?: AbortSignal) {
    const parsed = SearchInputSchema.safeParse({ repo_id: "search", ...input });
    if (!parsed.success) throw toRepoReaderError(parsed.error);
    const options = parsed.data;
    const cursor = parseCursor(options);
    const page = new SearchPage(options, this.limit);
    const scan = (path: string) => {
      const prior = cursor.pending?.path === path ? cursor.pending : undefined;
      return searchFile(this.sandbox, path, !!options.file_path, prior,
        source => page.scan(source, path, prior?.position), signal);
    };
    const finish = (next?: Pick<SearchCursor, "pending" | "treeCursor">) => {
      const matchedCount = cursor.matchedCount + page.results.length;
      return {
        results: page.results,
        matched_count: matchedCount,
        returned_count: page.results.length,
        truncated: page.truncated || !!next?.treeCursor,
        next_cursor: next && encodeCursor({ ...next, query: cursor.query, matchedCount }),
        warnings: [...page.warnings]
      };
    };

    if (options.file_path) {
      const pending = await scan(options.file_path);
      return finish(pending && { pending });
    }

    const tree = await new RepoTreeService(this.sandbox).tree({
      include_files: true, respect_default_excludes: true, cursor: cursor.treeCursor
    });
    for (const [index, entry] of tree.entries.entries()) {
      if (entry.type !== "file" || !isIncludedByGlob(entry.path, options.include_globs) ||
        isExcludedByGlob(entry.path, options.exclude_globs)) continue;
      try {
        const pending = await scan(entry.path);
        if (pending) {
          // Include this file in the next tree walk so its normal policies still apply.
          const previous = tree.entries[index - 1];
          return finish({ treeCursor: previous ? encodeTreeCursor(previous.path) : cursor.treeCursor, pending });
        }
      } catch (error) {
        if (error instanceof SearchRecordLimitError || error instanceof RepoReaderError && error.code === "SECRET_CANDIDATE_BLOCKED") {
          page.warnings.add("Skipped oversized records or sensitive files.");
          continue;
        }
        throw error;
      }
    }
    return finish(tree.next_cursor ? { treeCursor: tree.next_cursor } : undefined);
  }
}
