import { BUILD } from "./build.js";
import { createHash, randomUUID } from "node:crypto";
import { invalid_argument } from "./errors.js";

// Extensible JSON objects from MCP, runtime events and SQLite. Narrow untrusted
// fields before using them; keep domain objects (config, clients, etc.) typed.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Payload = Record<string, any>;
export const VERSION = BUILD.version;

export function isObject(value: unknown): value is Payload {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function optional_json(value: unknown): unknown {
  if (typeof value !== "string") return;
  try {
    return JSON.parse(value);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
}

export function json_loads_dict(value: unknown): Payload {
  const data = optional_json(value);
  return isObject(data) ? data : {};
}

// An absent or malformed schedule must not grant a narrower write lock.
export function stored_resource_keys(value: unknown): string[] {
  const data = optional_json(value);
  return Array.isArray(data) && data.every(key => typeof key === "string" && key.trim()) ? data : [];
}

export function sha256(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

export function new_id(prefix = ""): string {
  return prefix + randomUUID().replaceAll("-", "");
}

// Stable serialization also for integer-like keys. Existing durable IDs use
// sorted UTF-8 JSON; config fingerprints and some caches use spaced separators.
export function canonical_json(value: unknown, spaced = false): string {
  const sep = spaced ? ", " : ",";
  const colon = spaced ? ": " : ":";
  if (Array.isArray(value)) return "[" + value.map(item => canonical_json(item, spaced)).join(sep) + "]";
  if (isObject(value)) {
    const pairs = Object.keys(value).filter(k => value[k] !== undefined)
      .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)))
      .map(k => JSON.stringify(k) + colon + canonical_json(value[k], spaced));
    return "{" + pairs.join(sep) + "}";
  }
  return JSON.stringify(value ?? null);
}

export function optional_string(value: unknown): string | null {
  return value == null ? null : String(value).trim() || null;
}

export function required_string(args: Payload, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || !value.trim()) throw invalid_argument(key + " must be a non-empty string");
  return value.trim();
}

export function bounded_optional_text(value: unknown, field: string, maxChars: number): string | null {
  const text = optional_string(value);
  if (text && Array.from(text).length > maxChars) throw invalid_argument(field + " is too long.", { field, maxChars });
  return text;
}

function integer(value: unknown): number {
  if (typeof value === "string" && /^[+-]?\d+$/.test(value.trim())) return Number(value);
  return typeof value === "number" ? Math.trunc(value) : NaN;
}

export function bounded_int(value: unknown, min: number, max: number): number {
  const n = integer(value);
  if (!Number.isFinite(n)) throw invalid_argument("Expected integer value");
  if (n < min || n > max) throw invalid_argument(`Integer value must be between ${min} and ${max}`);
  return n;
}

export function optional_bounded_int(value: unknown, min: number, max: number, field: string): number | null {
  if (value == null || value === "") return null;
  const n = integer(value);
  if (!Number.isFinite(n)) throw invalid_argument(field + " must be an integer.", { field });
  if (n < min || n > max) throw invalid_argument(`${field} must be between ${min} and ${max}.`, { field, min, max });
  return n;
}

export function truncate_text(text: string | null | undefined, limit: number): [string | null, Payload] {
  const chars = Array.from(text ?? "");
  const truncated = chars.length > limit;
  return [
    truncated ? chars.slice(0, limit).join("").trimEnd() + "..." : text ?? null,
    { original_chars: chars.length, returned_chars: Math.min(chars.length, limit), truncated },
  ];
}

export function now_iso(ms = Date.now()): string {
  return new Date(ms).toISOString().replace("Z", "000+00:00");
}

export function future_iso(seconds: number): string {
  return now_iso(Date.now() + seconds * 1000);
}

export function parse_iso(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d/.test(value)) return null;
  const ms = Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(value) ? value : value + "Z");
  return Number.isFinite(ms) ? ms : null;
}

export function staleness_seconds(value: unknown): number | null {
  const ms = parse_iso(value);
  return ms == null ? null : Math.max(0, Math.floor((Date.now() - ms) / 1000));
}

export function safe_codex_timestamp(value: unknown): [string | null, boolean] {
  if (value == null || value === "") return [null, false];
  const text = String(value).trim();
  let ms = parse_iso(text);
  let corrected = !/(?:Z|[+-]\d\d:?\d\d)$/i.test(text);
  if (ms == null) {
    const n = Number(text);
    ms = n > 1e17 ? n / 1e6 : n > 1e14 ? n / 1e3 : n > 1e11 ? n : n * 1e3;
    corrected = true;
  }
  if (!(ms >= Date.UTC(2020, 0, 1) && ms < Date.UTC(10000, 0, 1))) return [null, true];
  return [now_iso(ms).replace(".000000+", "+"), corrected];
}
