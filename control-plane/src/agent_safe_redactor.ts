import { isObject, sha256, type Payload } from "./common.js";

const WINDOWS_PATH_RE = /(?:[a-z]:[\\/][^\s"'<>|)\]]+|\\\\[^\s"'<>|)\]]+)/gi;
const POSIX_PATH_RE = /(?<![:/\p{L}\p{N}_])\/[^\s"'<>|)\]]+/gu;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const TOKEN_RE = /(?:\b(?:sk|sess|tok|key)[-_][A-Za-z0-9._-]{12,}\b|\bbearer\s+[A-Za-z0-9._~+/=-]{12,})/gi;
const SECRET_KEYS = new Set(["email", "accountid", "userid", "apikey", "bearer"]);
const PATH_KEY = /path|dir|file|codexhome|sessions|statedb|logsdb|binary|transcript/;
const TOKEN_BANDS = new Set(["unknown", "0", "<1k", "1k-10k", "10k-100k", "100k+", "100k-1m", "1m+"]);

function redact_secrets(text: string): string {
  return text.replace(EMAIL_RE, "[redacted-email]").replace(TOKEN_RE, "[redacted-token]");
}

function path_ref(text: string): string {
  const name = text.trim().replace(/[.,;:]+$/, "").split(/[\\/]+/).filter(Boolean).at(-1) || "path";
  return `[redacted-path:${name}:${sha256(text).slice(0, 10)}]`;
}

function redact_text(text: string): string {
  return redact_secrets(text).replace(WINDOWS_PATH_RE, path_ref).replace(POSIX_PATH_RE, path_ref);
}

function coarse_token_usage(value: Payload): Payload {
  if (value.precision === "coarse") {
    // Do not let a runtime mark raw usage as coarse to bypass this boundary.
    const result: Payload = { precision: "coarse" };
    for (const key of ["available", "identityRedacted"]) {
      if (typeof value[key] === "boolean") result[key] = value[key];
    }
    for (const key of ["totalTokensBand", "inputTokensBand", "outputTokensBand"]) {
      if (value[key] === null || TOKEN_BANDS.has(value[key])) result[key] = value[key];
    }
    if (Number.isSafeInteger(value.bucketCount) && value.bucketCount >= 0) result.bucketCount = value.bucketCount;
    return result;
  }
  let total: number | null = null;
  for (const item of Object.values(value)) {
    for (const count of isObject(item) ? Object.values(item) : [item]) {
      if (Number.isInteger(count)) total = total == null ? count : Math.max(count, total);
    }
  }
  const band = total == null ? "unknown" : total < 1000 ? "<1k" : total < 10000 ? "1k-10k" : total < 100000 ? "10k-100k" : "100k+";
  return { available: total != null, precision: "coarse", totalTokensBand: band };
}

interface RedactorOptions {
  allowed_roots: readonly string[];
  private_roots: readonly string[];
}

interface RedactOptions { mode?: string }

/** Public paths are always references, even under an allowed workspace root.
 * Root membership is authorization for access, not for disclosure. */
export class AgentSafeRedactor {
  readonly allowed_roots: readonly string[];
  readonly private_roots: readonly string[];

  constructor({ allowed_roots, private_roots }: RedactorOptions) {
    this.allowed_roots = [...allowed_roots];
    this.private_roots = private_roots.filter(Boolean);
  }

  redact(value: Payload[], options?: RedactOptions): Payload[];
  redact(value: Payload, options?: RedactOptions): Payload;
  redact(value: unknown, options?: RedactOptions): unknown;
  redact(value: unknown, options: RedactOptions = {}): unknown {
    if (Array.isArray(value)) return value.map(item => this.redact(item, options));
    if (isObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, this.redact_key_value(key, item)]));
    }
    if (typeof value === "string") return options.mode === "raw_audit" ? redact_secrets(value) : redact_text(value);
    return value;
  }

  private redact_key_value(key: string, value: unknown): unknown {
    const name = key.toLowerCase().replaceAll("-", "_");
    const compact = name.replaceAll("_", "");
    if (compact === "tokenbudget" || compact === "goaltokenbudget") return this.redact(value);
    if (compact === "tokenusage" && isObject(value)) return coarse_token_usage(value);
    if (SECRET_KEYS.has(compact) || /token|secret|password|authorization/.test(name)) {
      return value == null || value === "" || value === false || value === 0 ? value : "[redacted]";
    }
    if (typeof value === "string" && PATH_KEY.test(name)) {
      const text = redact_secrets(value);
      return /[\\/]/.test(text) ? path_ref(text) : text;
    }
    return this.redact(value);
  }
}
