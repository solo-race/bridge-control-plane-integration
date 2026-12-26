import { isObject, parse_iso, sha256, type Payload } from "./common.js";
import { redact_payload, redact_text } from "./diagnostics.js";

export { now_iso } from "./common.js";
export const RUNTIME_CAPABILITIES_CACHE_TTL_SECONDS = 300;
export const SCHEMA_METHODS_SOURCE = "codex-app-server-schema:ClientRequest.json:v2:compact";
export const SCHEMA_METHODS_VERSION = "2026-06-17";

// An inventory of the app-server protocol; not permissions for public MCP tools.
export const SUPPORTED_APP_SERVER_METHODS = [
  "account/login/cancel",
  "account/login/start",
  "account/logout",
  "account/rateLimits/read",
  "account/read",
  "account/sendAddCreditsNudgeEmail",
  "account/usage/read",
  "app/list",
  "command/exec",
  "command/exec/resize",
  "command/exec/terminate",
  "command/exec/write",
  "config/batchWrite",
  "config/mcpServer/reload",
  "config/read",
  "config/value/write",
  "configRequirements/read",
  "experimentalFeature/enablement/set",
  "experimentalFeature/list",
  "externalAgentConfig/detect",
  "externalAgentConfig/import",
  "feedback/upload",
  "fs/copy",
  "fs/createDirectory",
  "fs/getMetadata",
  "fs/readDirectory",
  "fs/readFile",
  "fs/remove",
  "fs/unwatch",
  "fs/watch",
  "fs/writeFile",
  "hooks/list",
  "marketplace/add",
  "marketplace/remove",
  "marketplace/upgrade",
  "mcpServer/oauth/login",
  "mcpServer/resource/read",
  "mcpServer/tool/call",
  "mcpServerStatus/list",
  "model/list",
  "modelProvider/capabilities/read",
  "permissionProfile/list",
  "plugin/install",
  "plugin/installed",
  "plugin/list",
  "plugin/read",
  "plugin/share/checkout",
  "plugin/share/delete",
  "plugin/share/list",
  "plugin/share/save",
  "plugin/share/updateTargets",
  "plugin/skill/read",
  "plugin/uninstall",
  "review/start",
  "skills/config/write",
  "skills/extraRoots/set",
  "skills/list",
  "thread/approveGuardianDeniedAction",
  "thread/archive",
  "thread/compact/start",
  "thread/delete",
  "thread/fork",
  "thread/goal/clear",
  "thread/goal/get",
  "thread/goal/set",
  "thread/inject_items",
  "thread/list",
  "thread/loaded/list",
  "thread/metadata/update",
  "thread/name/set",
  "thread/read",
  "thread/resume",
  "thread/rollback",
  "thread/shellCommand",
  "thread/start",
  "thread/unarchive",
  "thread/unsubscribe",
  "turn/interrupt",
  "turn/start",
  "turn/steer",
  "windowsSandbox/readiness",
  "windowsSandbox/setupStart",
] as const;

export function schema_methods_block(): Payload {
  return {
    source: SCHEMA_METHODS_SOURCE, version: SCHEMA_METHODS_VERSION,
    hash: sha256(JSON.stringify(SUPPORTED_APP_SERVER_METHODS)), methodCount: SUPPORTED_APP_SERVER_METHODS.length,
    methods: [...SUPPORTED_APP_SERVER_METHODS],
  };
}

function dict(value: unknown): Payload {
  return isObject(value) ? value : {};
}

function present(value: unknown): value is Payload {
  return isObject(value) && Object.keys(value).length > 0;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function data_list(value: unknown, fallback_key: string): Payload[] {
  const data = dict(value);
  const rows = Array.isArray(data.data) ? data.data : Array.isArray(data[fallback_key]) ? data[fallback_key] : value;
  return list(rows).filter(isObject);
}

function safe_text(value: unknown, max_chars = 80): string | null {
  return value == null || value === "" ? null : redact_text(value, { max_chars });
}

function optional_bool(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

export function compact_initialize_result(value: unknown): Payload {
  const data = dict(value);
  function info(obj: unknown): Payload | null {
    return present(obj) ? { name: obj.name ?? null, version: obj.version ?? null } : null;
  }
  return redact_payload({
    protocolVersion: data.protocolVersion || data.protocol_version || null,
    serverInfo: info(present(data.serverInfo) ? data.serverInfo : data.server_info),
    clientInfo: info(present(data.clientInfo) ? data.clientInfo : data.client_info),
    platform: data.platform || data.environment?.platform || data.metadata?.platform || null,
    userAgent: data.userAgent || data.user_agent || data.metadata?.userAgent || null,
  }, { max_string_chars: 300 });
}

export function compact_models(value: unknown): Payload {
  let defaultModel: string | null = null;
  const models = data_list(value, "models").map(row => {
    const tiers = Array.isArray(row.serviceTiers) ? row.serviceTiers : list(row.additionalSpeedTiers);
    const efforts = list(row.supportedReasoningEfforts).map(item =>
      safe_text(isObject(item) ? item.id || item.value || item.effort || item.name : item)).filter(Boolean);
    const id = safe_text(row.id, 160);
    const model = safe_text(row.model, 160);
    if (row.isDefault) defaultModel = model || id;
    return {
      id, model, displayName: safe_text(row.displayName, 160), isDefault: !!row.isDefault, hidden: !!row.hidden,
      inputModalities: list(row.inputModalities).slice(0, 10).map(item => redact_text(item, { max_chars: 80 })),
      defaultReasoningEffort: safe_text(row.defaultReasoningEffort, 60),
      supportedReasoningEfforts: efforts, serviceTierCount: tiers.length,
    };
  });
  return { count: models.length, defaultModel, models, nextCursorPresent: !!dict(value).nextCursor };
}

export function compact_permission_profiles(value: unknown): Payload {
  const profiles = data_list(value, "profiles").map(row => ({
    id: safe_text(row.id, 160), description: safe_text(row.description, 300),
  }));
  return { count: profiles.length, profiles, nextCursorPresent: !!dict(value).nextCursor };
}

function counts(rows: Payload[], field: string): Record<string, number> {
  const totals = new Map<string, number>();
  for (const row of rows) {
    const key = safe_text(row[field]) || "unknown";
    totals.set(key, (totals.get(key) ?? 0) + 1);
  }
  return Object.fromEntries(totals);
}

function by_enabled(rows: Payload[]) {
  const enabled = rows.filter(row => row.enabled).length;
  return { enabled, disabled: rows.length - enabled };
}

export function compact_hooks(value: unknown): Payload {
  const entries = data_list(value, "entries");
  const hooks = entries.flatMap(entry => list(entry.hooks).filter(isObject));
  return {
    cwdCount: entries.length, hookCount: hooks.length, managedCount: hooks.filter(hook => hook.isManaged).length,
    warningCount: entries.reduce((total, entry) => total + list(entry.warnings).length, 0),
    errorCount: entries.reduce((total, entry) => total + list(entry.errors).length, 0),
    byEvent: counts(hooks, "eventName"), bySource: counts(hooks, "source"), byTrust: counts(hooks, "trustStatus"),
    byEnabled: by_enabled(hooks), byHandlerType: counts(hooks, "handlerType"),
  };
}

export function compact_skills(value: unknown, {
  include_names = true, max_names = 50,
}: { include_names?: boolean; max_names?: number } = {}): Payload {
  const entries = data_list(value, "entries");
  const skills = entries.flatMap(entry => list(entry.skills).filter(isObject));
  const result: Payload = {
    cwdCount: entries.length, skillCount: skills.length,
    errorCount: entries.reduce((total, entry) => total + list(entry.errors).length, 0),
    byScope: counts(skills, "scope"), byEnabled: by_enabled(skills),
  };
  if (include_names) {
    const names = skills.map(skill => safe_text(skill.name, 160)).filter(Boolean).slice(0, Math.max(0, max_names));
    result.names = [...new Set(names)].sort();
    result.namesTruncated = skills.length > result.names.length;
  }
  return result;
}

export function compact_provider_capabilities(value: unknown): Payload {
  const data = dict(value);
  return {
    webSearch: optional_bool(data.webSearch), imageGeneration: optional_bool(data.imageGeneration),
    namespaceTools: optional_bool(data.namespaceTools),
  };
}

export function compact_account_status(value: unknown): Payload {
  const data = dict(value);
  const account = dict(data.account);
  return {
    authenticated: present(account) && !data.requiresOpenaiAuth, requiresOpenaiAuth: !!data.requiresOpenaiAuth,
    accountType: safe_text(account.type), planType: safe_text(account.planType),
    emailPresent: typeof account.email === "string" && !!account.email.trim(), identityRedacted: true,
  };
}

function number_or_null(value: unknown): number | null {
  if (typeof value !== "number" && !(typeof value === "string" && value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}

function band(value: unknown, thresholds: [number, string][], fallback: string): string | null {
  const n = number_or_null(value);
  if (n == null) return null;
  if (n < 0) return "unknown";
  return thresholds.find(([limit]) => n < limit || (limit === 0 && n === 0))?.[1] ?? fallback;
}

export function compact_account_usage(value: unknown): Payload {
  const data = dict(value);
  const summary = dict(data.summary);
  const dailyBucketCount = list(data.dailyUsageBuckets).length;
  const streak = (value: unknown) => band(value, [[0, "zero"], [8, "1_7"], [31, "8_30"], [181, "31_180"]], "181_plus");
  return {
    available: present(summary) || dailyBucketCount > 0, dailyBucketCount, hasDailyBuckets: dailyBucketCount > 0,
    exactValuesRedacted: true,
    summary: {
      lifetimeUsageBand: band(summary.lifetimeTokens,
        [[0, "zero"], [1_000_000, "lt_1m"], [10_000_000, "1m_10m"], [100_000_000, "10m_100m"]], "100m_plus"),
      peakDailyUsageBand: band(summary.peakDailyTokens,
        [[0, "zero"], [100_000, "lt_100k"], [1_000_000, "100k_1m"], [10_000_000, "1m_10m"]], "10m_plus"),
      currentStreakDaysBand: streak(summary.currentStreakDays), longestStreakDaysBand: streak(summary.longestStreakDays),
      longestRunningTurnBand: band(summary.longestRunningTurnSec,
        [[60, "lt_1m"], [600, "1m_10m"], [3600, "10m_1h"]], "1h_plus"),
    },
  };
}

function reset_in_minutes(value: unknown): number | null {
  const ms = typeof value === "number" ? value > 10_000_000_000 ? value : value * 1000 : parse_iso(value);
  return ms == null ? null : Math.max(0, Math.floor((ms - Date.now()) / 60_000));
}

function compact_window(value: unknown): Payload | null {
  if (!present(value)) return null;
  const usedPercent = number_or_null(value.usedPercent);
  const usedBand = usedPercent == null ? null : usedPercent >= 100 ? "limit_reached" : usedPercent >= 90 ? "near_limit"
    : usedPercent >= 70 ? "high" : usedPercent >= 40 ? "medium" : "low";
  const duration = value.windowDurationMins;
  const minutes = typeof duration === "string" && !/^[+-]?\d+$/.test(duration.trim()) ? null : number_or_null(duration);
  return {
    usedPercent, usedBand, resetInMinutes: reset_in_minutes(value.resetsAt),
    windowDurationMins: minutes == null ? null : Math.trunc(minutes),
  };
}

function compact_rate_limit_snapshot(value: unknown, bucketKey?: string): Payload {
  if (!present(value)) return {};
  const limitId = safe_text(value.limitId || bucketKey, 120);
  const identity = limitId || safe_text(value.limitName, 120) || bucketKey;
  const credits = value.credits;
  const limit = value.individualLimit;
  return {
    knownBucket: limitId === "codex" ? limitId : null,
    bucketHash: identity ? sha256(identity).slice(0, 16) : null,
    planType: safe_text(value.planType), rateLimitReachedType: safe_text(value.rateLimitReachedType),
    credits: present(credits) ? {
      hasCredits: optional_bool(credits.hasCredits), unlimited: optional_bool(credits.unlimited),
      balanceRedacted: Object.hasOwn(credits, "balance"),
    } : null,
    primaryWindow: compact_window(value.primary), secondaryWindow: compact_window(value.secondary),
    individualLimit: present(limit) ? {
      present: true, remainingPercent: number_or_null(limit.remainingPercent), resetInMinutes: reset_in_minutes(limit.resetsAt),
      valuesRedacted: Object.hasOwn(limit, "limit") || Object.hasOwn(limit, "used"),
    } : null,
    identityRedacted: true,
  };
}

export function compact_rate_limits(value: unknown): Payload {
  const data = dict(value);
  const primary = compact_rate_limit_snapshot(data.rateLimits);
  const raw = data.rateLimitsByLimitId;
  const buckets = isObject(raw)
    ? Object.keys(raw).sort().map(key => compact_rate_limit_snapshot(raw[key], key)).filter(present)
    : present(primary) ? [primary] : [];
  return {
    available: present(primary) || !!buckets.length, bucketCount: buckets.length, bucketsTruncated: buckets.length > 10,
    rateLimitReached: [primary, ...buckets].some(row => !!row.rateLimitReachedType && row.rateLimitReachedType !== "none"),
    rateLimitReachedType: primary.rateLimitReachedType ?? null, planType: primary.planType ?? null,
    credits: primary.credits ?? null, primary, buckets: buckets.slice(0, 10),
  };
}

export function compact_sandbox_readiness(value: unknown): Payload {
  return { status: safe_text(dict(value).status) };
}

export function runtime_health_subset(snapshot: Payload | null | undefined, { cache_age_seconds }: {
  cache_age_seconds: number | null;
}): Payload {
  const capabilities = dict(snapshot?.runtimeCapabilities);
  const account = dict(capabilities.accountStatus);
  const limits = dict(capabilities.rateLimits);
  return {
    status: present(snapshot) ? capabilities.status || "unknown" : "not_collected",
    cacheAgeSeconds: present(snapshot) ? cache_age_seconds : null, modelCount: capabilities.models?.count ?? null,
    defaultModel: capabilities.models?.defaultModel ?? null, sandboxReadiness: capabilities.sandboxReadiness?.status ?? null,
    providerCapabilities: capabilities.modelProviderCapabilities ?? null,
    accountAuthenticated: account.authenticated ?? null, accountType: account.accountType ?? null,
    planType: account.planType || limits.planType || null, rateLimitReached: limits.rateLimitReached ?? null,
    creditsAvailable: limits.credits?.hasCredits ?? null, usageAvailable: capabilities.accountUsage?.available ?? null,
    warningsCount: list(snapshot?.warnings).length,
  };
}
