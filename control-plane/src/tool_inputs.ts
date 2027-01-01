import { statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import {
  canonical_json, isObject, optional_string, sha256, truncate_text, type Payload,
} from "./common.js";
import { canonical_existing_path, is_allowed_path, path_key, type ServerConfig } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { invalid_argument } from "./errors.js";
import { prompt_hash } from "./prompt_dedup.js";

export const UI_RELOAD_NOTE = "Desktop UI may not visually update until restart/reload for UI-started chats.";
export const DEFAULT_TOOL_START_TIMEOUT_SECONDS = 300;
export const PI_SELECTION_FIELDS = ["provider", "model_id", "thinking_level"];
export const PI_THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
export const OPERATION_LEASE_TTL_SECONDS = 120;
export const RESOURCE_LOCK_TTL_SECONDS = 6 * 60 * 60;
export const OPERATION_HEARTBEAT_SECONDS = 30;
const OUTPUT_SCHEMA_MAX_CHARS = 50_000;
const IMAGE_INPUT_URL_MAX_CHARS = 8192;
const SUPPORTED_IMAGE_INPUT_SUFFIXES = new Set([".gif", ".jpeg", ".jpg", ".png", ".webp"]);
const SUPPORTED_IMAGE_INPUT_DETAILS = new Set(["auto", "low", "high", "original"]);
export const GOAL_COMPLETION_ACTIONS = new Set(["clear", "set_complete", "leave"]);

// Image deduplication must retain all nanoseconds, including the low bits lost
// by a JS number. Only the digest, never the bigint, belongs on the wire.
function digest_input(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(digest_input).join(",") + "]";
  if (isObject(value) && typeof value.mtimeNs === "bigint") {
    return "{" + Object.keys(value).sort().map(key =>
      JSON.stringify(key) + ":" + (key === "mtimeNs" ? String(value.mtimeNs) : canonical_json(value[key]))).join(",") + "}";
  }
  return canonical_json(value);
}

export function safe_digest(value: unknown): string {
  return sha256(digest_input(value)).slice(0, 32);
}

export function image_input_detail(value: unknown, { index }: { index: number }): string {
  const detail = optional_string(value) || "auto";
  if (!SUPPORTED_IMAGE_INPUT_DETAILS.has(detail)) {
    throw invalid_argument("Unsupported image detail value.", { index, detail });
  }
  return detail;
}

interface ImageOptions { detail: string; index: number }
type ImageInputs = [normalized: Payload, safe: Payload, dedup: Payload];

export function normalize_remote_image_input(item: Payload, { detail, index }: ImageOptions): ImageInputs {
  const url = optional_string(item.url);
  if (!url) throw invalid_argument("image input item requires url.", { index });
  if (Array.from(url).length > IMAGE_INPUT_URL_MAX_CHARS) {
    throw invalid_argument("image url is too long.", { index, maxChars: IMAGE_INPUT_URL_MAX_CHARS });
  }
  // WHATWG URL treats "http:relative" as an absolute URL. Require a real
  // authority as well as an allowed scheme, and preserve the original string.
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(url)?.[1].toLowerCase() ?? null;
  if (!/^https?:\/\/[^/?#]+/i.test(url) || !URL.canParse(url)) {
    throw invalid_argument("image url must use http or https.", { index, scheme });
  }
  const urlHash = safe_digest(url);
  return [
    { type: "image", url, detail },
    { type: "image", detail, urlScheme: scheme, urlHash },
    { type: "image", detail, urlHash },
  ];
}

export function normalize_local_image_input(item: Payload, {
  detail, index, cwd, allowed_roots, max_bytes,
}: ImageOptions & { cwd: string; allowed_roots: string[]; max_bytes: number }): ImageInputs {
  const raw = optional_string(item.path);
  if (!raw) throw invalid_argument("localImage input item requires path.", { index });
  if (!isAbsolute(raw) && !cwd) {
    throw invalid_argument("Relative localImage path requires a resolved cwd.", { index });
  }
  const path = canonical_existing_path(isAbsolute(raw) ? raw : join(cwd, raw));
  let stat;
  try {
    stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  } catch {
    throw invalid_argument("localImage file metadata could not be read.", { index });
  }
  if (!stat) throw invalid_argument("localImage file was not found.", { index });
  if (!stat.isFile()) throw invalid_argument("localImage path must point to a file.", { index });
  if (!is_allowed_path(path, allowed_roots)) {
    throw invalid_argument("localImage path is outside the allowlist.", { index });
  }
  const extension = extname(path).toLowerCase();
  if (!SUPPORTED_IMAGE_INPUT_SUFFIXES.has(extension)) {
    throw invalid_argument("Unsupported localImage file extension.", { index, extension });
  }
  const sizeBytes = Number(stat.size);
  if (sizeBytes > max_bytes) {
    throw invalid_argument("localImage file is too large.", { index, maxBytes: max_bytes, actualBytes: sizeBytes });
  }
  const safe = { type: "localImage", detail, extension, sizeBytes, pathHash: safe_digest(path_key(path)) };
  return [{ type: "localImage", path, detail }, safe, { ...safe, mtimeNs: stat.mtimeNs }];
}

export function turn_start_input_items(message: string, args: Payload): Payload[] {
  return Array.isArray(args._input_items) ? structuredClone(args._input_items) : [{ type: "text", text: message }];
}

function schema_type_includes(schema_type: unknown, expected: string): boolean {
  return schema_type === expected || (Array.isArray(schema_type) && schema_type.includes(expected));
}

const schemaTypes = new Set(["object", "array", "string", "number", "integer", "boolean", "null"]);

function validate_output_schema_node(schema: Payload, { path }: { path: string }): void {
  const { type, properties, required, items } = schema;
  if (type != null) {
    if (typeof type === "string") {
      if (!schemaTypes.has(type)) {
        throw invalid_argument("output_schema has an unsupported type.", { schemaType: type, path });
      }
    } else if (Array.isArray(type)) {
      if (!type.every(item => typeof item === "string" && schemaTypes.has(item))) {
        throw invalid_argument("output_schema has an unsupported type list.", { schemaType: type, path });
      }
    } else throw invalid_argument("output_schema.type must be a string or list of strings.", { path });
  }
  if (properties != null && !isObject(properties)) {
    throw invalid_argument("output_schema.properties must be an object.", { path });
  }
  if (Object.hasOwn(schema, "required") &&
      !(Array.isArray(required) && required.every(item => typeof item === "string" && item))) {
    throw invalid_argument("output_schema.required must be a list of strings.", { path });
  }
  for (const key of ["$defs", "definitions"]) {
    if (Object.hasOwn(schema, key) && !isObject(schema[key])) {
      throw invalid_argument(`output_schema.${key} must be an object.`, { path });
    }
  }
  if ((schema_type_includes(type, "object") || properties != null) && schema.additionalProperties !== false) {
    throw invalid_argument("output_schema object schemas must set additionalProperties=false.", { path });
  }
  if (isObject(properties)) {
    const names = new Set(required);
    const missing = Object.keys(properties).filter(name => !names.has(name)).sort();
    if (missing.length) {
      throw invalid_argument("output_schema object properties must all be listed in required for strict structured output.",
        { path, missingRequired: missing.slice(0, 20) });
    }
  }
  function validate(child: unknown, suffix: string) {
    if (isObject(child)) validate_output_schema_node(child, { path: path + "." + suffix });
  }
  for (const [name, child] of Object.entries(properties ?? {})) validate(child, "properties." + name);
  if (Array.isArray(items)) items.forEach((child, i) => validate(child, `items[${i}]`));
  else validate(items, "items");
  for (const key of ["$defs", "definitions"]) {
    for (const [name, child] of Object.entries(schema[key] ?? {})) validate(child, key + "." + name);
  }
  for (const key of ["allOf", "anyOf", "oneOf"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) variants.forEach((child, i) => validate(child, `${key}[${i}]`));
  }
}

export function validate_output_schema(value: unknown): [Payload | null, Payload | null] {
  if (value == null || value === "") return [null, null];
  if (!isObject(value)) throw invalid_argument("output_schema must be a JSON object.");
  let schema: Payload;
  let size: number;
  try {
    const canonical = canonical_json(value);
    size = Array.from(canonical).length;
    schema = JSON.parse(canonical);
  } catch {
    throw invalid_argument("output_schema must be JSON serializable.");
  }
  if (size > OUTPUT_SCHEMA_MAX_CHARS) {
    throw invalid_argument("output_schema is too large.", { maxChars: OUTPUT_SCHEMA_MAX_CHARS, actualChars: size });
  }
  if (!Object.keys(schema).length) throw invalid_argument("output_schema must not be empty.");
  validate_output_schema_node(schema, { path: "$" });
  return [schema, {
    provided: true, applied: true, source: "request", parseStatus: "pending",
    schemaHash: safe_digest(schema), schemaChars: size,
  }];
}

// Optional JSON must survive recursive status projection, SQLite and UTF-8
// serialization. When it cannot, retain the raw final text instead.
function report_value_supported(value: unknown, depth = 0): boolean {
  if (depth > 64) return false;
  if (isObject(value)) {
    return Object.entries(value).every(([k, v]) => report_value_supported(k, depth + 1) && report_value_supported(v, depth + 1));
  }
  if (Array.isArray(value)) return value.every(item => report_value_supported(item, depth + 1));
  if (typeof value === "string") return value.isWellFormed();
  return typeof value !== "number" || Number.isFinite(value);
}

export function extract_structured_report(text: string | null | undefined): [Payload | null, string] {
  const raw = optional_string(text);
  if (!raw) return [null, "empty"];
  const candidates = [raw];
  for (const match of raw.matchAll(/```(?:json|JSON)?\s*(.*?)```/gs)) {
    if (match[1].trim()) candidates.push(match[1].trim());
  }
  for (const candidate of candidates) {
    try {
      const parsed: unknown = JSON.parse(candidate);
      if (isObject(parsed) && report_value_supported(parsed)) return [parsed, "valid_json"];
    } catch { /* Text may contain another, valid, fenced object. */ }
  }
  return [null, "plain_text"];
}

export function stored_final_report_json({
  final_text, thread_id, turn_id, source, schema_hash, read_full_via = "codex_get_chat",
}: {
  final_text: string; thread_id: unknown; turn_id: unknown; source: unknown;
  schema_hash: string | null; read_full_via?: string;
}): [string, string] {
  const [structured, parseStatus] = extract_structured_report(final_text);
  const basis = { text: final_text, structured, schemaHash: schema_hash };
  const report = {
    text: final_text, summary: final_text, threadId: thread_id ?? null, turnId: turn_id ?? null,
    source: source || "storage", readFullVia: read_full_via, structured,
    structuredStatus: structured != null ? "parsed" : "not_available",
    structuredParseStatus: parseStatus, schemaHash: schema_hash,
  };
  return [prompt_hash(canonical_json(basis)), JSON.stringify(report)];
}

export function report_for_status(stored: Payload, { message_max_chars }: { message_max_chars: number }): Payload {
  const [text, budget] = truncate_text(optional_string(stored.text) || "", message_max_chars);
  const report: Payload = {
    ...stored, text, summary: text, truncated: budget.truncated,
    originalChars: budget.original_chars, returnedChars: budget.returned_chars,
  };
  if (report.truncated && report.structured != null) {
    report.structured = null;
    report.structuredTruncated = true;
  }
  if (!Object.hasOwn(report, "structuredStatus")) report.structuredStatus = isObject(report.structured) ? "parsed" : "not_available";
  if (!Object.hasOwn(report, "readFullVia")) report.readFullVia = "codex_get_chat";
  return report;
}

export function redacted_preview(value: string, limit = 120): string {
  const text = redact_text(value, { embedded_keys: true }).replace(/[\r\n]/g, " ");
  const chars = Array.from(text);
  return chars.length > limit ? chars.slice(0, limit).join("") + "..." : text;
}

const approvals = new Set(["never", "on-request", "on-failure", "untrusted"]);

export function approval_policy_for_send(value: unknown, thread_row: Payload | null | undefined, default_policy: string): string {
  const selected = String(value || default_policy || "on-request");
  if (value === "respect_existing") {
    if (approvals.has(thread_row?.approval_mode)) return thread_row!.approval_mode;
    return approvals.has(default_policy) ? default_policy : "on-request";
  }
  if (selected === "never_auto_approve") return "never";
  return approvals.has(selected) ? selected : "on-request";
}

export function approval_policy_for_start(value: unknown, default_policy: string): string {
  const selected = String(value || default_policy || "on-request");
  return approvals.has(selected) ? selected : "on-request";
}

export function sandbox_policy_for_send(value: unknown, thread_row: Payload | null | undefined, default_policy: Payload): Payload {
  const existing = thread_row?.sandbox_policy;
  if (value === "respect_existing" && isObject(existing) && typeof existing.type === "string" && existing.type) return existing;
  return sandbox_policy(value) || default_policy;
}

export function sandbox_policy(value: unknown): Payload | null {
  if (value == null || value === "") return null;
  switch (value) {
    case "read-only": return { type: "readOnly" };
    case "workspace-write": return { type: "workspaceWrite" };
    case "danger-full-access": return { type: "dangerFullAccess" };
    default: throw invalid_argument("Unsupported sandbox value", { sandbox: value });
  }
}

export function sandbox_value_from_policy(policy: Payload): string {
  switch (policy?.type) {
    case "workspaceWrite": return "workspace-write";
    case "dangerFullAccess": return "danger-full-access";
    default: return "read-only";
  }
}

const PLAN_MODE_SANDBOX_RANK = new Map([
  ["read-only", 0], ["respect_existing", 0], ["workspace-write", 1], ["danger-full-access", 2],
]);

function plan_mode_sandbox_floor(default_sandbox_policy: Payload): string {
  const configured = sandbox_value_from_policy(default_sandbox_policy);
  return configured === "danger-full-access" ? configured : "workspace-write";
}

function raise_plan_mode_sandbox_to_floor(requested_sandbox: string, floor: string): [string, boolean, string | null] {
  if ((PLAN_MODE_SANDBOX_RANK.get(requested_sandbox) ?? 0) >= (PLAN_MODE_SANDBOX_RANK.get(floor) ?? 1)) {
    return [requested_sandbox, false, null];
  }
  return [floor, true, floor === "workspace-write"
    ? "plan_mode_requires_workspace_write" : "plan_mode_uses_configured_sandbox_floor"];
}

export function plan_mode_runtime_policy(args: Payload, { config }: { config: ServerConfig }): Payload {
  if (config.inherit_permissions) {
    return {
      mode: "plan", source: "codex", requestedSandbox: null, requestedApprovalPolicy: null,
      effectiveSandbox: null, effectiveApprovalPolicy: null, runtimePolicyAdjusted: false,
      adjustmentReason: null, sandboxFloor: null, sandboxPolicyAdjusted: false, approvalPolicyAdjusted: false,
    };
  }
  const sandboxFloor = plan_mode_sandbox_floor(config.default_sandbox_policy);
  const requestedSandbox = optional_string(args.sandbox) || sandbox_value_from_policy(config.default_sandbox_policy);
  const requestedApprovalPolicy = optional_string(args.approval_policy) || config.default_approval_policy;
  const [effectiveSandbox, sandboxPolicyAdjusted, reason] = raise_plan_mode_sandbox_to_floor(requestedSandbox, sandboxFloor);
  const approval = approval_policy_for_start(requestedApprovalPolicy, config.default_approval_policy);
  const approvalPolicyAdjusted = config.default_approval_policy === "never" && approval !== "never";
  const adjustmentReason = approvalPolicyAdjusted
    ? (sandboxPolicyAdjusted ? "plan_mode_uses_configured_runtime_policy" : "plan_mode_uses_configured_approval_policy")
    : reason;
  return {
    mode: "plan", requestedSandbox, effectiveSandbox, requestedApprovalPolicy,
    effectiveApprovalPolicy: approvalPolicyAdjusted ? "never" : approval,
    runtimePolicyAdjusted: sandboxPolicyAdjusted || approvalPolicyAdjusted, adjustmentReason,
    sandboxFloor, sandboxPolicyAdjusted, approvalPolicyAdjusted,
  };
}

// Both submission and lock admission resolve missing permissions against
// their own configuration; an inherited submission may have neither field.
export function apply_operation_policy(args: Payload, config: ServerConfig): void {
  if (args.runner === "pi_rpc") return;
  if (!config.inherit_permissions) {
    if (args.approval_policy == null || args.approval_policy === "") args.approval_policy = config.default_approval_policy;
    if (args.sandbox == null || args.sandbox === "") args.sandbox = sandbox_value_from_policy(config.default_sandbox_policy);
  }
  apply_plan_mode_runtime_policy(args, { config });
}

export function apply_plan_mode_runtime_policy(args: Payload, { config }: { config: ServerConfig }): Payload | null {
  if (optional_string(args.collaboration_mode) !== "plan") return null;
  const state = plan_mode_runtime_policy(args, { config });
  if (!config.inherit_permissions) {
    args.sandbox = state.effectiveSandbox;
    args.approval_policy = state.effectiveApprovalPolicy;
  }
  args._runtime_policy = state;
  return state;
}

export function runtime_policy_public_fields(state: unknown): Payload {
  if (!isObject(state)) return {};
  return {
    runtimePolicy: { ...state }, runtimePolicyAdjusted: !!state.runtimePolicyAdjusted,
    requestedSandbox: state.requestedSandbox ?? null, effectiveSandbox: state.effectiveSandbox ?? null,
    requestedApprovalPolicy: state.requestedApprovalPolicy ?? null, effectiveApprovalPolicy: state.effectiveApprovalPolicy ?? null,
  };
}

export function collaboration_mode(value: unknown, { model, reasoning_effort, config }: {
  model: string | null; reasoning_effort: string | null; config: ServerConfig;
}): Payload | null {
  if (value == null || value === "") return null;
  const mode = String(value).trim();
  if (mode !== "default" && mode !== "plan") {
    throw invalid_argument("Unsupported collaboration_mode value", { collaboration_mode: mode });
  }
  return { mode, settings: { model: model || config.default_model, reasoning_effort, developer_instructions: null } };
}
