import { sha256 } from "../runtime/sha256.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { classifyFile } from "./file-classifier.js";
import { isPublicEnvTemplatePath } from "./ignore-engine.js";
import { resolveReviewableFile } from "./reviewable-file.js";
import { PathSandbox } from "./path-sandbox.js";
import { hasSecretValue, redactSecretValues } from "../policies/secret-patterns.js";
import { readFilePrefix } from "./bounded-read.js";
import { rangeOutputLimit, readFileRange } from "./file-range-reader.js";

export type FetchFileOptions = {
  path: string;
  start_line?: number;
  end_line?: number;
  max_bytes?: number;
  override_default_excludes?: boolean;
};

export class FileReader {
  constructor(private readonly sandbox: PathSandbox) {}

  async read(options: FetchFileOptions) {
    const resolved = await resolveReviewableFile(this.sandbox, options.path, options.override_default_excludes);
    const { warnings } = resolved;
    const maxBytes = Math.min(options.max_bytes ?? DEFAULT_LIMITS.max_bytes_per_file, DEFAULT_LIMITS.max_bytes_per_file);
    const ranged = options.start_line !== undefined || options.end_line !== undefined;
    const publicEnvTemplate = isPublicEnvTemplatePath(resolved.repoPath);
    const startLine = options.start_line ?? 1;
    const endLine = options.end_line ?? Infinity;
    let language: string | undefined;
    let sizeBytes: number;
    let totalLines: number;
    let digest: string;
    let text: string;
    if (ranged && !publicEnvTemplate) {
      language = await this.readTextLanguage(resolved.repoPath, resolved.absolutePath);
      sizeBytes = resolved.stat.size;
      const range = await readFileRange(resolved.absolutePath, resolved.repoPath, sizeBytes, startLine, endLine, maxBytes);
      totalLines = range.totalLines;
      digest = range.sha256;
      text = redactSecretValues(range.text);
      if (!range.complete) {
        warnings.push("Full-file SHA-256 and line count unavailable for this range.");
      }
    } else {
      // Public env templates must still pass the secret check over the entire file.
      const { buffer: content, truncated } = await readFilePrefix(
        resolved.absolutePath, ranged ? DEFAULT_LIMITS.max_bytes_per_file : maxBytes
      );
      if (truncated) {
        const limit = ranged ? "Public env template exceeds the full-file secret check limit" : "File exceeds max_bytes";
        throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `${limit}: ${resolved.repoPath}`);
      }
      language = await this.readTextLanguage(resolved.repoPath, resolved.absolutePath);
      const rawText = content.toString("utf8");
      if (publicEnvTemplate && hasSecretValue(rawText)) {
        throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${resolved.repoPath}`);
      }
      const lines = redactSecretValues(rawText).split(/\r?\n/);
      sizeBytes = content.byteLength;
      totalLines = lines.length;
      digest = sha256(content);
      text = lines.slice(startLine - 1, endLine).join("\n");
    }
    // UTF-8 decoding and redaction may expand the returned text.
    if (ranged && Buffer.byteLength(text) > maxBytes) throw rangeOutputLimit(resolved.repoPath);

    return {
      path: resolved.repoPath,
      language,
      size_bytes: sizeBytes,
      sha256: digest,
      total_lines: totalLines,
      start_line: startLine,
      end_line: Math.min(endLine, totalLines),
      truncated: false,
      text,
      warnings
    };
  }

  private async readTextLanguage(path: string, absolutePath: string) {
    const { language, is_binary } = await classifyFile(path, absolutePath);
    if (is_binary) {
      throw new RepoReaderError("BINARY_FILE_REJECTED", `Binary file blocked: ${path}`);
    }
    return language;
  }
}
