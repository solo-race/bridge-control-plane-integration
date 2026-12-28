import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { sha256, type Payload } from "../src/common.js";
import { AgentSafeRedactor } from "../src/agent_safe_redactor.js";
import {
  actions_for_category, analyze_context, check, event_to_tool, overall_status,
  read_log_files, redact_payload, redact_text,
} from "../src/diagnostics.js";

test("logs and nested diagnostic payloads strip credentials before bounding text", () => {
  const secret = "abcdefghijklmnop";
  const text = `DEEPSEEK_API_KEY=secret-value Authorization: Bearer ${secret} sk-${secret} 123456789:${secret}abcdefgh`;
  const redacted = redact_text(text);
  expect(redacted).not.toContain("secret-value");
  expect(redacted).not.toContain(secret);
  expect(redact_text("🍞🍞🍞🍞🍞", { max_chars: 4 })).toBe("🍞...");
  expect(redact_text("contact user@example.com")).toBe("contact [redacted-email]");
  expect(redact_payload({ token: "x", nested: [{ password: "y", apiKey: "z", safe: "ok" }] }))
    .toEqual({ token: "[redacted]", nested: [{ password: "[redacted]", apiKey: "[redacted]", safe: "ok" }] });
});

test("quoted, escaped and incomplete assignments are masked before truncation or public output", () => {
  const examples = [
    'api_key="hunter2"', "password='two words'", JSON.stringify({ apiKey: 'escaped " hunter2' }),
    'SECRET="unterminated value', "token=abc,def;ghi", 'token=one,secret="two words"',
    "Authorization: Bearer short", "Authorization: Basic abc", 'password="x"hunter2',
    'token=one&secret="two words"', 'api_key=one;part=hunter2',
    JSON.stringify({ message: JSON.stringify({ password: "hunter2" }) }),
  ];
  for (const input of examples) {
    const safe = redact_text(input);
    expect(safe).toContain("[redacted]");
    expect(safe).not.toMatch(/hunter2|two words|unterminated|def|ghi|short|abc/);
    expect(new AgentSafeRedactor().redact(input)).toEqual(safe);
  }
});

test("adjacent assignments cannot consume the next credential name and expose its value", () => {
  for (const input of [
    "token=x;password= ZEBRACANARY", 'token=x,api_key: "ZEBRACANARY"', "token=x&db_secret = ZEBRACANARY",
    'password="x";"token" : ZEBRACANARY', "secret=x;Authorization: Bearer ZEBRACANARY",
    "secret=x;Bearer " + "ZEBRACANARY".repeat(2), "token=one;password=two,secret: Basic ZEBRACANARY",
    "password=O'Brien token='foo ZEBRACANARY'", "password=O'Brien\ntoken='foo ZEBRACANARY'",
    'password=a"b;api_key="foo ZEBRACANARY"', String.raw`token=\"foo ZEBRACANARY\"`,
    "password='abc\\' secret='foo ZEBRACANARY'", 'db_password=\n  "token": "ZEBRACANARY"',
    'password="incomplete\ntoken="foo ZEBRACANARY"', 'api_key="foo\\";token="bar ZEBRACANARY"',
  ]) {
    expect(redact_text(input)).not.toContain("ZEBRACANARY");
    expect(new AgentSafeRedactor().redact(input)).not.toContain("ZEBRACANARY");
  }
  expect(redact_text('password="x;token=abc words" tail')).toBe("password=[redacted] tail");
  expect(redact_text("token=x;part=abc,def&ghi tail")).toBe("token=[redacted] tail");
  expect(redact_text("password=secret=")).toBe("password=[redacted]");
});

test("embedded history keys do not turn arbitrary public IDs into credentials", () => {
  const id = "task-" + "1".repeat(12);
  expect(new AgentSafeRedactor().redact({ operationId: id })).toEqual({ operationId: id });
  expect(redact_text(id, { embedded_keys: true })).toBe("task-[redacted]");
});

test("images retain hashes, never source paths, URLs, or credentials", () => {
  const url = "https://example.com/private.png?token=secret";
  const path = "C:\\Secret\\screenshot.PNG";
  const payload = { input: [{ type: "image", url, detail: "high" }, { type: "localImage", path, token: "private" }] };
  expect(redact_payload(payload)).toEqual({ input: [
    { type: "image", url: "[redacted-image-url]", urlHash: sha256(url).slice(0, 32), detail: "high" },
    { type: "localImage", path: "[redacted-local-image-path]", pathHash: sha256(path).slice(0, 32), extension: ".png", token: "[redacted]" },
  ] });
  expect(payload.input[0].url).toBe(url);
});

test("diagnostic events redact account identity and exact spend but preserve non-spend limits", () => {
  const row = { id: 1, direction: "inbound", method: "account/rateLimits/read", jsonrpc_id: 7, payload_json: JSON.stringify({
    result: {
      account: { email: "user@example.com", accountId: "acct_secret" },
      rateLimits: {
        limitId: "private-limit-id", limitName: "Private Team Bucket",
        credits: { balance: 99.95, hasCredits: true },
        individualLimit: { limit: 100, used: 12, remainingPercent: 88, resetsAt: "2026-06-19T00:00:00Z" },
      },
      page: { limit: 5 },
    },
  }) };
  expect(event_to_tool(row, { include_payload: false })).toMatchObject({ payload: null, jsonrpcId: 7, threadId: null });
  const result = event_to_tool(row, { include_payload: true }).payload.result;
  expect(result.account).toEqual({ email: { present: true, redacted: true }, accountId: "[redacted]" });
  expect(result.rateLimits).toMatchObject({
    limitId: "[redacted]", limitName: "[redacted]", credits: { balance: "[redacted]", hasCredits: true },
    individualLimit: { limit: "[redacted]", used: "[redacted]", remainingPercent: 88 },
  });
  expect(result.page).toEqual({ limit: 5 });
  expect(event_to_tool({ payload_json: "password=bad" }, { include_payload: true }).payload).toEqual({ raw: "password=[redacted]" });
});

test("classifier correlates redacted events, ranks severe causes and disallows automatic interruption", () => {
  const logs = { logs: Array(12).fill({ message: "Codex app-server stdout closed password=private" }) };
  const analysis = analyze_context("Transport closed after client timeout", {}, logs);
  expect(analysis.likelyRootCause.category).toBe("app_server_stdout_closed");
  expect(analysis.likelyRootCause.evidence).toHaveLength(10);
  expect(JSON.stringify(analysis)).not.toContain("private");
  expect(analysis.findings[1].category).toBe("client_timeout");
  expect(analysis.recommendedRepairActions).toMatchObject([
    { action: "restart_app_server_idle" }, { action: "mark_orphaned_after_exit", requiresForce: true, safeToRun: false },
    { action: "validate_paths_and_config" },
  ]);
  expect(actions_for_category("turn_needs_interrupt")[0]).toMatchObject({ safeToRun: false, requiresForce: true, dryRunDefault: true });
  expect(analyze_context("401 Unauthorized", {}).likelyRootCause.category).toBe("no_obvious_issue");
  expect(analyze_context(null, {}, { events: [{ error: "401 Unauthorized: Missing bearer or basic authentication" }] })
    .recommendedRepairActions[0]).toMatchObject({ action: "reauthenticate_codex_home", safeToRun: false });
  const sandbox = analyze_context("Windows sandbox: runner error: CreateProcessAsUserW failed: 5", {});
  expect(sandbox.likelyRootCause.category).toBe("windows_sandbox_spawn_denied");
  expect(sandbox.nextDiagnosticSteps[0]).toContain("codex_preflight_project_run");
});

test("empty direct results fall back to the app-server interaction snapshot", () => {
  const result = analyze_context(null, {
    pendingInteractions: [], activeWork: { pendingInteractions: [{ method: "item/tool/requestUserInput" }] },
  });
  expect(result.findings).toMatchObject([{ category: "pending_user_input", evidence: [{ pendingInteractionCount: 1 }] }]);
});

test("workflow drift, staleness and duplicates yield scoped findings, not duplicate repair actions", () => {
  const diagnostics = {
    checks: [check("mcp_log", "warning", "ignored"), check("part", "warning", "late", { details: { category: "stale_operation" } })],
    activeWork: { activeTurns: [{ status: "running", updated_at: "2020-01-02T00:00:00Z", turn_id: "t1" }] },
    workflowObservation: { threadAdvancedAfterOfficialTurn: true, recoverableCandidateFound: true, officialPlanQuality: "blocker" },
    staleOperations: [{ operationId: "op-1" }, { operationId: "op-1" }],
    promptSubmissions: [{ duplicateOfSubmissionId: "ps-0" }],
    pendingInteractions: [{ method: "item/commandExecution/requestApproval" }],
    diagnosisConfidence: "low",
  };
  const analysis = analyze_context("CODEX_DUPLICATE_PROMPT_ACTIVE", diagnostics);
  expect(analysis.findings.map((f: Payload) => f.category)).toEqual([
    "stale_operation", "duplicate_prompt", "workflow_thread_drift", "workflow_recoverable_candidate_found",
    "invalid_plan_artifact", "stale_turn", "stale_operation", "duplicate_prompt", "pending_approval",
  ]);
  expect(analysis.likelyRootCause.category).toBe("invalid_plan_artifact");
  expect(analysis.diagnosisConfidence).toBe("low");
  const actions = analysis.recommendedRepairActions.map((a: Payload) => a.action);
  expect(actions).toContain("recover_stale_operations");
  expect(actions).toContain("cleanup_prompt_submissions");
  expect(actions).toEqual([...new Set(actions)]);
  expect(overall_status(diagnostics.checks)).toBe("degraded");
  expect(overall_status([...diagnostics.checks, check("x", "error", "error")])).toBe("broken");
  expect(overall_status([])).toBe("healthy");
});

test("rotated log tails are chronological, filtered, bounded and secret-redacted", () => {
  const dir = mkdtempSync(join(tmpdir(), "plane-diagnostics-"));
  try {
    const path = join(dir, "runtime.log");
    writeFileSync(path + ".5", "ERROR ignored\n");
    writeFileSync(path + ".2", "ERROR old\r\n");
    writeFileSync(path, "INFO first\nERROR password=value\nWARNING last\n");
    expect(read_log_files(path, { severity: "error", limit: 2 }).map(row => row.message)).toEqual(["ERROR old", "ERROR password=[redacted]"]);
    expect(read_log_files(path, { limit: 1 })).toEqual([{ path, severity: "warning", message: "WARNING last", raw: "WARNING last" }]);
    const prefix = "INFO " + "x".repeat(4500);
    writeFileSync(path, prefix + ' api_key="value to hide" visible tail');
    expect(read_log_files(path, { limit: 1, max_line_chars: 5000 })[0].message)
      .toBe(prefix + " api_key=[redacted] visible tail");
    expect(read_log_files(path, { limit: 1, max_line_chars: 4520 })[0].raw)
      .toBe(prefix + " api_key=[re...");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("agent-safe output collapses all path styles, including paths embedded in Markdown", () => {
  const redactor = new AgentSafeRedactor();
  const path = "D:/CodexProjects/TestProject1/live_parallel_test/x/quick_result.json";
  const result = redactor.redact({
    finalReport: { text: `Created [quick_result.json](${path}).`, summary: `Created ${path}.` },
    latestMessages: [{ role: "assistant", text: `See ${path}` }],
    note: "C:\\Users\\user\\project\\x and /home/private/log.txt",
    transcriptPath: "/home/private/_kb_history/thread.jsonl", skillName: "skill-installer",
    tokenUsage: { inputTokens: 12345, outputTokens: 6789 }, tokenBudget: 5000,
    nested: { authorization: "foo", email: "user@example.com", api_key: "key" },
  });
  expect(JSON.stringify(result)).not.toMatch(/CodexProjects|Users|private|example.com|12345/);
  expect(result.transcriptPath).toMatch(/^\[redacted-path:thread.jsonl:[\da-f]{10}\]$/);
  expect(result.skillName).toBe("skill-installer");
  expect(result.tokenUsage).toEqual({ available: true, precision: "coarse", totalTokensBand: "10k-100k" });
  expect(result.tokenBudget).toBe(5000);
  expect(result.nested).toEqual({ authorization: "[redacted]", email: "[redacted]", api_key: "[redacted]" });
  expect(redactor.redact({ tokenUsage: {
    precision: "coarse", inputTokens: 123, totalTokensBand: "<1k", outputTokensBand: null, available: true,
    bucketCount: 2, identityRedacted: true, inputTokensBand: { email: "user@example.com" },
  } }).tokenUsage).toEqual({
    precision: "coarse", totalTokensBand: "<1k", outputTokensBand: null, available: true, bucketCount: 2, identityRedacted: true,
  });
  expect(redactor.redact("/tmp/logs user@example.com", { mode: "raw_audit" })).toBe("/tmp/logs [redacted-email]");
});
