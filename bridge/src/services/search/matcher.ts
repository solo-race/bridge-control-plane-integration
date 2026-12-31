import { RE2JS } from "re2js";
import type { SearchOptions } from "../../contracts/search.contract.js";
import { RepoReaderError } from "../../runtime/errors.js";

export function textMatcher({ query, mode }: SearchOptions): (text: string) => number {
  if (!query) return () => 1;
  if (mode === "regex") {
    // An untrusted backtracking expression on a multi-MiB record can hang the server.
    try {
      const pattern = RE2JS.compile(RE2JS.translateRegExp(query), RE2JS.CASE_INSENSITIVE);
      return text => {
        const match = pattern.matcher(text);
        return match.find() ? match.start() + 1 : 0;
      };
    } catch {
      throw new RepoReaderError("VALIDATION_ERROR", "Invalid regex query. Use RE2 syntax.");
    }
  }
  const literal = query.toLowerCase();
  return text => text.toLowerCase().indexOf(literal) + 1;
}
