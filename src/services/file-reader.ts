import { createHash } from "node:crypto";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { RepoReaderError } from "../runtime/errors.js";
import { FileClassifier } from "./file-classifier.js";
import { IgnoreEngine, isPublicEnvTemplatePath } from "./ignore-engine.js";
import { PathSandbox } from "./path-sandbox.js";
import { SecretScanner } from "./secret-scanner.js";
import { readFilePrefix } from "./bounded-read.js";
import { rangeOutputLimit, readFileRange, redactRangePrivateKeys } from "./file-range-reader.js";

export type FetchFileOptions = {
  path: string;
  start_line?: number;
  end_line?: number;
  max_bytes?: number;
  override_default_excludes?: boolean;
};

export class FileReader {
  private readonly ignoreEngine = new IgnoreEngine();
  private readonly classifier = new FileClassifier(this.ignoreEngine);
  private readonly secretScanner = new SecretScanner();

  constructor(private readonly sandbox: PathSandbox) {}

  async read(options: FetchFileOptions) {
    const resolved = await this.sandbox.resolve(options.path);
    if (!resolved.stat.isFile()) {
      throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a regular file: ${resolved.repoPath}`);
    }

    const warnings: string[] = [];
    if (this.ignoreEngine.isIgnored(resolved.repoPath) && !options.override_default_excludes) {
      throw new RepoReaderError("DEFAULT_EXCLUDE_BLOCKED", `Path is excluded by default: ${resolved.repoPath}`);
    }
    if (this.ignoreEngine.isIgnored(resolved.repoPath) && options.override_default_excludes) {
      warnings.push(`Read default-excluded path with override: ${resolved.repoPath}`);
    }
    if (this.ignoreEngine.isInternalArtifact(resolved.repoPath)) {
      throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Internal delegation control artifact blocked.");
    }
    if (this.ignoreEngine.isSensitiveCandidate(resolved.repoPath)) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${resolved.repoPath}`);
    }

    const maxBytes = Math.min(options.max_bytes ?? DEFAULT_LIMITS.max_bytes_per_file, DEFAULT_LIMITS.max_bytes_per_file);
    const ranged = options.start_line !== undefined || options.end_line !== undefined;
    const publicEnvTemplate = isPublicEnvTemplatePath(resolved.repoPath);
    // Public env templates must still pass the secret check over the entire file.
    const full = !ranged || publicEnvTemplate
      ? await readFilePrefix(resolved.absolutePath, ranged ? DEFAULT_LIMITS.max_bytes_per_file : maxBytes)
      : undefined;
    if (full?.truncated) {
      if (ranged) {
        throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `Public env template exceeds the full-file secret check limit: ${resolved.repoPath}`);
      }
      throw new RepoReaderError("SIZE_LIMIT_EXCEEDED", `File exceeds max_bytes: ${resolved.repoPath}`);
    }
    const classification = await this.classifier.classify(resolved.repoPath, resolved.absolutePath);
    if (classification.is_binary) {
      throw new RepoReaderError("BINARY_FILE_REJECTED", `Binary file blocked: ${resolved.repoPath}`);
    }

    const startLine = options.start_line ?? 1;
    const endLine = options.end_line ?? Infinity;
    let sizeBytes: number;
    let totalLines: number;
    let sha256: string;
    let text: string;
    if (full) {
      const content = full.buffer;
      const rawText = content.toString("utf8");
      if (publicEnvTemplate && this.secretScanner.hasSecretValue(rawText)) {
        throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${resolved.repoPath}`);
      }
      const lines = this.secretScanner.redact(rawText).split(/\r?\n/);
      sizeBytes = content.byteLength;
      totalLines = lines.length;
      sha256 = createHash("sha256").update(content).digest("hex");
      text = lines.slice(startLine - 1, endLine).join("\n");
    } else {
      sizeBytes = resolved.stat.size;
      const range = await readFileRange(resolved.absolutePath, resolved.repoPath, sizeBytes, startLine, endLine, maxBytes);
      totalLines = range.totalLines;
      sha256 = range.sha256;
      text = this.secretScanner.redact(redactRangePrivateKeys(range.text, range.insideKey));
      if (!range.complete) {
        warnings.push("Full-file SHA-256 and line count unavailable for this range.");
      }
    }
    if (ranged && Buffer.byteLength(text) > maxBytes) throw rangeOutputLimit(resolved.repoPath);

    return {
      path: resolved.repoPath,
      language: classification.language,
      size_bytes: sizeBytes,
      sha256,
      total_lines: totalLines,
      start_line: startLine,
      end_line: Math.min(endLine, totalLines),
      truncated: false,
      text,
      warnings
    };
  }
}
