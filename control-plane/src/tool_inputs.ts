import { statSync } from "node:fs";
import { extname, isAbsolute, join } from "node:path";
import {
  canonical_json, isObject, optional_string, sha256, truncate_text, type Payload,
} from "./common.js";
import { APPROVAL_POLICIES, SANDBOX_MODES, canonical_existing_path, is_allowed_path, path_key, type ServerConfig } from "./config.js";
import { redact_text } from "./diagnostics.js";
import { invalid_argument, permission_denied, type CodexMcpError } from "./errors.js";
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

export function sandbox_policy(value: unknown): Payload | null {
  if (value == null || value === "") return null;
  switch (value) {
    case "read-only": return { type: "readOnly" };
    case "workspace-write": return { type: "workspaceWrite" };
    case "danger-full-access": return { type: "dangerFullAccess" };
    default: throw invalid_argument("Unsupported sandbox value", { sandbox: value });
  }
}

export function sandbox_value_from_policy(policy: Payload): string | null {
  switch (policy?.type) {
    case "readOnly": return "read-only";
    case "workspaceWrite": return "workspace-write";
    case "dangerFullAccess": return "danger-full-access";
    default: return null;
  }
}

export function authorize_permissions(config: ServerConfig, sandbox: string | null, approval: string | null): void {
  for (const [field, value, allowed, valid] of [
    ["sandbox", sandbox, config.allowed_sandboxes, SANDBOX_MODES],
    ["approval_policy", approval, config.allowed_approval_policies, APPROVAL_POLICIES],
  ] as const) {
    if (value == null) continue; // Native setting: check the thread receipt before sending any input.
    if (!valid.includes(value)) throw invalid_argument("Unsupported " + field + " value.");
    if (allowed && !allowed.includes(value)) {
      throw permission_denied("Local policy denies " + field + "=" + value + ".", { field, value, allowed });
    }
  }
}

// An open-ended config can override permissions indirectly (e.g. by profile).
export function validate_fork_config(config: unknown): void {
  if (config == null) return;
  if (!isObject(config) || Object.keys(config).some(key =>
    !["model_reasoning_effort", "model_reasoning_summary"].includes(key) || typeof config[key] !== "string")) {
    throw invalid_argument("fork_config accepts only model_reasoning_effort and model_reasoning_summary.");
  }
}

// Resolve each field separately. A null effective value means no wire override,
// not a prediction about the user's Codex profile or the resumed session.
export function runtime_policy(args: Payload, config: ServerConfig, for_locks = false): Payload {
  const saved = args._runtime_policy;
  const requestedSandbox = saved ? saved.requestedSandbox ?? null : args.sandbox ?? null;
  const requestedApprovalPolicy = saved ? saved.requestedApprovalPolicy ?? null : args.approval_policy ?? null;
  const plan = args.collaboration_mode === "plan";
  const configured = !config.inherit_permissions;
  const fallback = configured ? sandbox_value_from_policy(config.default_sandbox_policy) : null;
  // The Windows Plan Mode floor is a configured default only, never a grant
  // to raise a caller's explicit read-only request.
  const sandboxFloor = plan && configured ? (fallback === "danger-full-access" ? fallback : "workspace-write") : null;
  const effectiveSandbox = requestedSandbox === "respect_existing" ? null : requestedSandbox ?? sandboxFloor ?? fallback;
  const effectiveApprovalPolicy = requestedApprovalPolicy === "respect_existing" ? null
    : requestedApprovalPolicy === "never_auto_approve" ? "never"
    : requestedApprovalPolicy ?? (configured ? config.default_approval_policy : null);
  if (!for_locks) authorize_permissions(config, effectiveSandbox, effectiveApprovalPolicy);
  const adjusted = requestedSandbox === null && effectiveSandbox !== fallback;
  return {
    mode: plan ? "plan" : "default", source: configured ? "configured" : "codex",
    requestedSandbox, requestedApprovalPolicy, effectiveSandbox, effectiveApprovalPolicy,
    appliedSandbox: null, appliedApprovalPolicy: null, appliedSource: null,
    runtimePolicyAdjusted: adjusted,
    ...(plan && { sandboxFloor, sandboxPolicyAdjusted: adjusted, approvalPolicyAdjusted: false,
      adjustmentReason: adjusted ? "plan_mode_requires_workspace_write" : null }),
  };
}

// Thread RPCs report the resolved policy; turn/start reports only the turn.
// Never infer a grant from the params, or persist arbitrary session settings.
export function record_applied_policy(
  policy: Payload, config: ServerConfig, reply: Payload, method: "thread/start" | "thread/resume" | "thread/fork",
): CodexMcpError | null {
  policy.appliedSource = method;
  policy.appliedSandbox = sandbox_value_from_policy(reply.sandbox);
  policy.appliedApprovalPolicy = APPROVAL_POLICIES.includes(reply.approvalPolicy) ? reply.approvalPolicy : null;
  for (const [field, expected, applied, allowed] of [
    ["sandbox", policy.effectiveSandbox, policy.appliedSandbox, config.allowed_sandboxes],
    ["approval_policy", policy.effectiveApprovalPolicy, policy.appliedApprovalPolicy, config.allowed_approval_policies],
  ] as const) {
    if ((expected != null && expected !== applied) || (allowed && !allowed.includes(applied))) {
      return permission_denied("App Server " + method + " reported " + field + "=" + (applied ?? "unknown")
        + "; expected " + (expected ?? "a locally allowed value") + ". No model input was sent.", { field, runtimePolicy: policy });
    }
  }
  return null;
}

export function apply_operation_policy(args: Payload, config: ServerConfig, for_locks = false): void {
  if (args.runner === "pi_rpc") return;
  if (args.operation_type === "steer_turn") {
    if (args.sandbox != null || args.approval_policy != null) throw invalid_argument("steer_turn cannot change permissions.");
    return;
  }
  const policy = runtime_policy(args, config, for_locks);
  if (policy.effectiveSandbox != null) args.sandbox = policy.effectiveSandbox;
  if (policy.effectiveApprovalPolicy != null) args.approval_policy = policy.effectiveApprovalPolicy;
  args._runtime_policy = policy;
}

export function require_same_permissions(request: Payload, args: Payload): void {
  const policy = request._runtime_policy;
  const changed = (key: string, requested: string) => policy
    ? (policy[requested] ?? null) !== (args[key] ?? null)
    : args[key] != null && request[key] !== args[key]; // Legacy rows cannot distinguish omitted defaults.
  if (changed("sandbox", "requestedSandbox") || changed("approval_policy", "requestedApprovalPolicy")) {
    throw invalid_argument("This client request ID already belongs to a different permission request.");
  }
}

export function runtime_policy_public_fields(state: unknown): Payload {
  if (!isObject(state)) return {};
  return {
    runtimePolicy: { ...state }, runtimePolicyAdjusted: !!state.runtimePolicyAdjusted,
    requestedSandbox: state.requestedSandbox ?? null, effectiveSandbox: state.effectiveSandbox ?? null,
    requestedApprovalPolicy: state.requestedApprovalPolicy ?? null, effectiveApprovalPolicy: state.effectiveApprovalPolicy ?? null,
    appliedSandbox: state.appliedSandbox ?? null, appliedApprovalPolicy: state.appliedApprovalPolicy ?? null,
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
