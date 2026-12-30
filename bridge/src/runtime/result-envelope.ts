import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { isRepoRelativeFilePath } from "../policies/repo-relative-file-path.js";
import { redactSecretValues } from "../policies/secret-patterns.js";
import { toRepoReaderError } from "./errors.js";

export type ToolContent = { type: "text"; text: string };

type SuccessEnvelope<T> = {
  structuredContent: T;
  content: ToolContent[];
  _meta?: Record<string, unknown>;
  isError?: undefined;
};

export type ErrorEnvelope = {
  isError: true;
  structuredContent: {
    ok: false;
    error: {
      code: string;
      message: string;
      retryable: boolean;
      diagnostics?: Record<string, unknown>;
    };
  };
  content: ToolContent[];
};

const MAX_ERROR_MESSAGE_CHARS = 2_000;
const pathPrefix = /(?:\/(?:Users|home|private|root|var|tmp)\/|[A-Za-z]:[\\/])/;
// Node quotes filesystem paths, including spaces. On POSIX it may have
// resolved a drive-letter path relative to the caller's working directory.
const quotedPath = new RegExp(`(["'\`])(?:${pathPrefix.source}|/[^\r\n"'\`]*/[A-Za-z]:/)[^\r\n"'\`]*\\1`, "g");
// Consume the full URL before considering bare paths in its query or fragment.
const urlOrBarePath = new RegExp(`(https?://[^\\s"'\`]+)|(?<![\\w./-])${pathPrefix.source}[^\\s"'\`]+`, "g");

export function redactSensitiveText(value: string): string {
  return redactSecretValues(value)
    .replace(quotedPath, "$1[REDACTED_PATH]$1")
    .replace(urlOrBarePath, (_, url) => url ?? "[REDACTED_PATH]");
}

export function createSuccessEnvelope<T>(
  structuredContent: T,
  summary: string,
  meta?: Record<string, unknown>
): SuccessEnvelope<T> & CallToolResult {
  return {
    structuredContent,
    content: [{ type: "text", text: redactSensitiveText(summary) }],
    ...(meta ? { _meta: meta } : {})
  } as SuccessEnvelope<T> & CallToolResult;
}

export function createErrorEnvelope(error: Error): ErrorEnvelope & CallToolResult {
  const normalized = toRepoReaderError(error);
  const message = redactSensitiveText(normalized.message).slice(0, MAX_ERROR_MESSAGE_CHARS);
  const diagnostics = sanitizeDiagnostics(normalized.diagnostics);
  return {
    isError: true,
    structuredContent: {
      ok: false,
      error: {
        code: normalized.code,
        message,
        retryable: normalized.retryable,
        ...(diagnostics
          ? { diagnostics }
          : {})
      }
    },
    content: [{ type: "text", text: `${normalized.code}: ${message}` }]
  } as ErrorEnvelope & CallToolResult;
}

function sanitizeDiagnostics(diagnostics: Record<string, unknown>): Record<string, unknown> | undefined {
  const safe: Record<string, unknown> = {};

  copyPathArrayDiagnostic(diagnostics, safe, "applied_paths");
  copyPathArrayDiagnostic(diagnostics, safe, "rolled_back_paths");
  copyPathArrayDiagnostic(diagnostics, safe, "actual_paths");
  copyPathArrayDiagnostic(diagnostics, safe, "expected_paths");
  copyPathDiagnostic(diagnostics, safe, "failed_path");
  copyShaDiagnostic(diagnostics, safe, "head_sha");
  copyShaDiagnostic(diagnostics, safe, "expected_head_sha");
  copyShaDiagnostic(diagnostics, safe, "current_sha256");
  copyShaDiagnostic(diagnostics, safe, "expected_old_sha256");
  copySafeTextDiagnostic(diagnostics, safe, "recovery_hint");
  // Correlate RPC failures without returning the request payload or the
  // upstream response (which can include credentials or the task prompt).
  for (const key of ["tool", "request_id", "category", "exception", "error_code", "upstream_code"]) {
    const value = diagnostics[key];
    if (typeof value === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(value)) {
      copySafeTextDiagnostic(diagnostics, safe, key);
    }
  }
  const { reason, next_offset } = diagnostics;
  if (typeof reason === "string" && ["FILE_CHANGED", "CHUNK_CHECKSUM_MISMATCH", "CHECKSUM_MISMATCH", "UPLOAD_OFFSET_MISMATCH"].includes(reason)) {
    safe.reason = reason;
    if (typeof next_offset === "number" && Number.isSafeInteger(next_offset) && next_offset >= 0) {
      safe.next_offset = next_offset;
    }
  }

  return Object.keys(safe).length > 0 ? safe : undefined;
}

function copyPathArrayDiagnostic(source: Record<string, unknown>, target: Record<string, unknown>, key: string): void {
  const value = source[key];
  if (!Array.isArray(value)) {
    return;
  }
  const paths = value.filter(isRepoRelativeFilePath);
  if (paths.length > 0) {
    target[key] = paths;
  }
}

function copyPathDiagnostic(source: Record<string, unknown>, target: Record<string, unknown>, key: string): void {
  const value = source[key];
  if (isRepoRelativeFilePath(value)) {
    target[key] = value;
  }
}

function copyShaDiagnostic(source: Record<string, unknown>, target: Record<string, unknown>, key: string): void {
  const value = source[key];
  if (typeof value === "string" && /^[0-9a-f]{7,64}$/i.test(value)) {
    target[key] = value;
  }
}

function copySafeTextDiagnostic(source: Record<string, unknown>, target: Record<string, unknown>, key: string): void {
  const value = source[key];
  if (typeof value !== "string" || value.length > 300) {
    return;
  }
  const redacted = redactSensitiveText(value);
  if (redacted === value) {
    target[key] = value;
  }
}
