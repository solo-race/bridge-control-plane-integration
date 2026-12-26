import { expect, it } from "vitest";
import {
  compact_account_status, compact_account_usage, compact_hooks, compact_initialize_result, compact_models,
  compact_permission_profiles, compact_provider_capabilities, compact_rate_limits, compact_sandbox_readiness, compact_skills,
  runtime_health_subset, schema_methods_block,
} from "../src/runtime_capabilities.js";

it("keeps a stable app-server schema fingerprint and projects model capabilities", () => {
  const methods = schema_methods_block();
  expect(methods).toMatchObject({
    methodCount: 82, hash: "ecd71e6d97f918e487cd4f51cbdda372a0a15a37ff03e66ae474046ecb625767",
  });
  expect(methods.methods).toContain("turn/steer");
  expect(compact_initialize_result({
    protocol_version: "v2", server_info: { name: "server", cwd: "/private/path" },
    metadata: { platform: "linux", userAgent: "user@example.com" },
  })).toEqual({
    protocolVersion: "v2", serverInfo: { name: "server", version: null }, clientInfo: null,
    platform: "linux", userAgent: "[redacted-email]",
  });
  expect(compact_models({
    models: [null, { id: "primary", isDefault: true, supportedReasoningEfforts: [{ id: "high" }, "medium", { effort: "low" }],
      additionalSpeedTiers: ["fast"] }], nextCursor: "next",
  })).toMatchObject({
    count: 1, defaultModel: "primary", nextCursorPresent: true,
    models: [{ supportedReasoningEfforts: ["high", "medium", "low"], serviceTierCount: 1 }],
  });
  expect(compact_permission_profiles([{ id: "read", description: "Read", path: "/private" }])).toEqual({
    count: 1, profiles: [{ id: "read", description: "Read" }], nextCursorPresent: false,
  });
  expect(compact_provider_capabilities({ imageGeneration: false, webSearch: "true" })).toEqual({
    imageGeneration: false, webSearch: null, namespaceTools: null,
  });
  expect(compact_sandbox_readiness({ status: "ready", extra: "secret" })).toEqual({ status: "ready" });
});

it("aggregates hooks and skills without exposing paths, commands, or warning bodies", () => {
  const input = { entries: [null, {
    warnings: ["private"], errors: ["private"], cwd: "/private",
    hooks: [null, { eventName: "load", source: "__proto__", enabled: true, isManaged: true, command: "private" }, {}],
    skills: [{ name: "project", path: "/private" }, { name: "other", enabled: true }, { name: "other" }],
  }] };
  const hooks = compact_hooks(input);
  expect(hooks).toMatchObject({
    cwdCount: 1, hookCount: 2, warningCount: 1, errorCount: 1, managedCount: 1, byEnabled: { enabled: 1, disabled: 1 },
  });
  expect(hooks.bySource.__proto__).toBe(1);
  const skills = compact_skills(input);
  expect(skills).toMatchObject({ names: ["other", "project"], namesTruncated: true, skillCount: 3 });
  expect(compact_skills(input, { max_names: 1 }).names).toEqual(["project"]);
  expect(compact_skills(input, { include_names: false })).not.toHaveProperty("names");
  expect(JSON.stringify({ hooks, skills })).not.toContain("private");
});

it("reports account health using usage bands and hashes, never balances or identity", () => {
  const accountStatus = compact_account_status({
    account: { email: "user@example.com", accountId: "private", type: "chatgpt", planType: "pro" },
  });
  expect(accountStatus).toMatchObject({ authenticated: true, emailPresent: true, identityRedacted: true });
  expect(compact_account_status({ account: {} }).authenticated).toBe(false);
  expect(compact_account_status({ requiresOpenaiAuth: true, account: { type: "a" } }).authenticated).toBe(false);
  const accountUsage = compact_account_usage({
    dailyUsageBuckets: [{ tokens: 987654321 }],
    summary: { lifetimeTokens: 123456789, peakDailyTokens: 100000, currentStreakDays: 0, longestStreakDays: 31, longestRunningTurnSec: 600 },
  });
  expect(accountUsage.summary).toEqual({
    lifetimeUsageBand: "100m_plus", peakDailyUsageBand: "100k_1m", currentStreakDaysBand: "zero",
    longestStreakDaysBand: "31_180", longestRunningTurnBand: "10m_1h",
  });
  const rateLimits = compact_rate_limits({
    rateLimits: {
      limitId: "private-limit-id", limitName: "Private Team", credits: { hasCredits: true, balance: 99.95 },
      primary: { usedPercent: "90", resetsAt: "2000-01-01T00:00:00Z", windowDurationMins: 60 },
      individualLimit: { limit: 777, used: 666, remainingPercent: 12 },
    },
    rateLimitsByLimitId: Object.fromEntries(Array.from({ length: 11 }, (_, i) => [
      "private-" + String(i).padStart(2, "0"), { rateLimitReachedType: i === 10 ? "high" : "none" },
    ])),
  });
  expect(rateLimits).toMatchObject({
    bucketCount: 11, bucketsTruncated: true, rateLimitReached: true, credits: { balanceRedacted: true },
    primary: { bucketHash: expect.stringMatching(/^[0-9a-f]{16}$/), knownBucket: null,
      primaryWindow: { usedBand: "near_limit", resetInMinutes: 0 }, individualLimit: { valuesRedacted: true } },
  });
  expect(rateLimits.buckets).toHaveLength(10);
  const runtimeCapabilities = { accountStatus, accountUsage, rateLimits, status: "ok" };
  expect(JSON.stringify(runtimeCapabilities)).not.toMatch(/private|@example|123456789|987654321|777|666|99\.95/i);
  expect(runtime_health_subset({ runtimeCapabilities, warnings: ["warn"] }, { cache_age_seconds: 42 })).toMatchObject({
    status: "ok", cacheAgeSeconds: 42, accountAuthenticated: true, rateLimitReached: true, creditsAvailable: true,
    usageAvailable: true, warningsCount: 1,
  });
  expect(runtime_health_subset(null, { cache_age_seconds: 42 })).toMatchObject({
    status: "not_collected", cacheAgeSeconds: null, accountAuthenticated: null, warningsCount: 0,
  });
});
