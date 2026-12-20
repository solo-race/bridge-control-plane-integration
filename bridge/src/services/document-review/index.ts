import { posix } from "node:path";
import type { DocumentReviewInput, DocumentReviewResult } from "../../contracts/document-review.contract.js";
import { RepoReaderError } from "../../runtime/errors.js";
import { readFilePrefix } from "../bounded-read.js";
import type { PathSandbox } from "../path-sandbox.js";
import { resolveReviewableFile } from "../reviewable-file.js";
import { SecretScanner } from "../secret-scanner.js";
import { extractOffice } from "./office.js";
import { extractPdf } from "./pdf.js";
import { reviewItem, type ReviewWindow } from "./types.js";

const MAX_BYTES = 8 * 1024 * 1024;
const scanner = new SecretScanner();
const units = { pdf: "page", docx: "paragraph", xlsx: "row" } as const;

export async function reviewDocument(sandbox: PathSandbox, options: Omit<DocumentReviewInput, "repo_id">): Promise<DocumentReviewResult> {
  const { repoPath, absolutePath, stat, warnings } = await resolveReviewableFile(sandbox, options.path, options.override_default_excludes);
  const format = posix.extname(repoPath).slice(1).toLowerCase();
  if (format !== "pdf" && format !== "docx" && format !== "xlsx") {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", "Document review supports only PDF, DOCX and XLSX.");
  }
  if (format !== "xlsx" && options.sheet !== undefined) {
    throw new RepoReaderError("VALIDATION_ERROR", "sheet is only supported for XLSX.");
  }

  const sizeError = () => new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Document exceeds 8 MiB: ${repoPath}`);
  if (stat.size > MAX_BYTES) throw sizeError();
  const { buffer, truncated } = await readFilePrefix(absolutePath, MAX_BYTES);
  if (truncated) throw sizeError();

  const window: ReviewWindow = { start: options.start ?? 1, limit: options.limit ?? 10, sheet: options.sheet ?? 1 };
  const extracted = format === "pdf" ? await extractPdf(buffer, window) : await extractOffice(buffer, format, window);
  return {
    ...extracted,
    path: repoPath,
    format,
    unit: units[format],
    ...(extracted.sheet ? { sheet: { ...extracted.sheet, name: scanner.redact(extracted.sheet.name) } } : {}),
    items: extracted.items.map(({ index, text, truncated }) => {
      const safe = reviewItem(index, scanner.redact(text));
      return { ...safe, truncated: truncated || safe.truncated };
    }),
    warnings
  };
}
