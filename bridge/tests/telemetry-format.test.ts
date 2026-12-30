import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createTempDirectory } from "./fixtures/repo-fixture.js";
import { audit, requestAudit } from "../src/runtime/telemetry.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { createWindowsSource } from "../src/services/service-logs/windows.js";
import { ServiceLogsService } from "../src/services/service-logs-service.js";
import { agentRunsHandler } from "../src/tools/handlers/delegation.js";
import { writeQueuedV3Run } from "./fixtures/delegation-v3-run-fixture.js";

const timestamp = "2026-07-13T10:00:00.123Z";

const originalEnv = {
  GPT_REPO_LOG_FORMAT: process.env.GPT_REPO_LOG_FORMAT,
  GPT_REPO_LOG_COLOR: process.env.GPT_REPO_LOG_COLOR,
  REPO_READER_LOG_FORMAT: process.env.REPO_READER_LOG_FORMAT,
  REPO_READER_LOG_COLOR: process.env.REPO_READER_LOG_COLOR,
  NO_COLOR: process.env.NO_COLOR
};

function captureAuditLine(fn: () => void): string {
  const lines: string[] = [];
  const originalError = console.error;
  console.error = (message?: unknown) => {
    lines.push(String(message));
  };

  try {
    fn();
  } finally {
    console.error = originalError;
  }

  expect(lines).toHaveLength(1);
  return lines[0] ?? "";
}

beforeEach(() => {
  vi.setSystemTime(new Date(timestamp));
});

afterEach(() => {
  vi.useRealTimers();
  restoreEnv("GPT_REPO_LOG_FORMAT", originalEnv.GPT_REPO_LOG_FORMAT);
  restoreEnv("GPT_REPO_LOG_COLOR", originalEnv.GPT_REPO_LOG_COLOR);
  restoreEnv("REPO_READER_LOG_FORMAT", originalEnv.REPO_READER_LOG_FORMAT);
  restoreEnv("REPO_READER_LOG_COLOR", originalEnv.REPO_READER_LOG_COLOR);
  restoreEnv("NO_COLOR", originalEnv.NO_COLOR);
});

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];
    return;
  }
  process.env[name] = value;
}

describe("telemetry log formatting", () => {
  test("json mode remains the default and emits valid JSON", () => {
    delete process.env.REPO_READER_LOG_FORMAT;

    const line = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_start",
        request_id: "fb946167-1234",
        http_method: "POST",
        route: "/mcp",
        mcp_session: "present",
        mcp_method: "tools/list"
      });
    });

    const parsed = JSON.parse(line) as { level?: string; event?: string };
    expect(parsed).toMatchObject({
      timestamp,
      level: "audit",
      event: "mcp_request_start"
    });
  });

  test("pretty mode emits compact request and tool audit lines", () => {
    process.env.REPO_READER_LOG_FORMAT = "pretty";
    process.env.REPO_READER_LOG_COLOR = "never";

    const start = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_start",
        request_id: "fb946167-1234",
        http_method: "POST",
        route: "/mcp",
        mcp_session: "present",
        mcp_method: "tools/list"
      });
    });
    const finish = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_finish",
        request_id: "fb946167-1234",
        http_method: "POST",
        route: "/mcp",
        status_code: 200,
        duration_ms: 11,
        mcp_method: "tools/list"
      });
    });
    const tool = captureAuditLine(() => {
      audit({
        tool: "repo_git_status",
        repo_id: "chatgpt-mcp-oss",
        request_id: "dacdc91d-5678"
      });
    });

    expect(start).toBe(`${timestamp} -> POST /mcp tools/list session=present req=fb946167`);
    expect(finish).toBe(`${timestamp} <- 200 POST /mcp 11ms tools/list req=fb946167`);
    expect(tool).toBe(`${timestamp} * repo_git_status repo=chatgpt-mcp-oss req=dacdc91d`);
  });

  test.for(["json", "pretty"])("run detail audit is queryable by time and run ID in %s mode", async (format, { onTestFinished }) => {
    process.env.GPT_REPO_LOG_FORMAT = format;
    process.env.GPT_REPO_LOG_COLOR = "never";
    const root = await createTempDirectory("bridge-audit-");
    onTestFinished(() => rm(root, { recursive: true, force: true }));
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "fixture", display_name: "Fixture", root }] });
    const run_id = "2026-07-13T090000Z-audit";
    await writeQueuedV3Run(root, run_id);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    for (const args of [{ repo_id: "fixture" }, { repo_id: "fixture", run_id }]) {
      expect((await agentRunsHandler(args, { registry })).isError).toBeUndefined();
    }
    expect(log.mock.calls).toHaveLength(2);
    await writeFile(join(root, "mcp.stderr.log"), log.mock.calls.map(([line]) => line + "\r\n").join(""));
    const service = new ServiceLogsService(createWindowsSource({ runtimeDirectory: root }));
    const page = await service.read({ service: "bridge", run_id, since: timestamp, until: timestamp });
    expect(page.lines).toEqual([{ timestamp, message: expect.stringContaining(run_id) }]);
    if (format === "json") {
      expect(JSON.parse(page.lines[0]!.message)).toMatchObject({ timestamp, tool: "repo_agent_runs", run_id });
    } else {
      expect(page.lines[0]!.message).toBe(`${timestamp} * repo_agent_runs repo=fixture run_id=${run_id}`);
    }
  });

  test("failed repository actions correlate only validated run IDs", async ({ onTestFinished }) => {
    process.env.GPT_REPO_LOG_FORMAT = "json";
    const registry = await RootRegistry.fromConfig({});
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => log.mockRestore());
    const run_id = "2026-07-13T090000Z-missing";
    for (const id of [run_id, "invalid\nlog content"]) {
      expect((await agentRunsHandler({ repo_id: "missing", run_id: id }, { registry })).isError).toBe(true);
    }
    const [valid, invalid] = log.mock.calls.map(([line]) => JSON.parse(line));
    expect(valid).toMatchObject({ timestamp, tool: "repo_agent_runs", run_id, warnings: ["UNKNOWN_REPO"] });
    expect(invalid).toMatchObject({ warnings: ["VALIDATION_ERROR"] });
    expect(invalid).not.toHaveProperty("run_id");
  });

  test("GPT_REPO log env vars are preferred over legacy aliases", () => {
    process.env.GPT_REPO_LOG_FORMAT = "pretty";
    process.env.GPT_REPO_LOG_COLOR = "never";
    process.env.REPO_READER_LOG_FORMAT = "json";
    process.env.REPO_READER_LOG_COLOR = "always";

    const line = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_start",
        request_id: "fb946167-1234",
        http_method: "POST",
        route: "/mcp",
        mcp_session: "present",
        mcp_method: "tools/list"
      });
    });

    expect(line).toBe(`${timestamp} -> POST /mcp tools/list session=present req=fb946167`);
    expect(line).not.toContain("\u001b[");
  });

  test("pretty error lines include status, request id, method, and tool", () => {
    process.env.REPO_READER_LOG_FORMAT = "pretty";
    process.env.REPO_READER_LOG_COLOR = "never";

    const line = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_error",
        request_id: "a91f0c2b-1234",
        http_method: "POST",
        route: "/mcp",
        status_code: 500,
        duration_ms: 4,
        error_category: "transport_request",
        mcp_method: "tools/call",
        mcp_tool: "repo_write_stage"
      });
    });

    expect(line).toBe(`${timestamp} x 500 POST /mcp 4ms category=transport_request tools/call repo_write_stage req=a91f0c2b`);
  });

  test("pretty mode redacts and caps malicious MCP labels", () => {
    process.env.REPO_READER_LOG_FORMAT = "pretty";
    process.env.REPO_READER_LOG_COLOR = "never";

    const line = captureAuditLine(() => {
      requestAudit({
        event: "mcp_request_start",
        request_id: "fb946167-1234",
        http_method: "POST",
        route: "/mcp",
        mcp_session: "present",
        mcp_method: `/Users/example/project/.env-${"m".repeat(200)}`,
        mcp_tool: `OPENAI_API_KEY=sk-secret-${"t".repeat(200)}`
      });
    });

    expect(line).not.toContain("/Users/example");
    expect(line).not.toContain("sk-secret");
    expect(line).not.toContain("arguments");
    expect(line).not.toContain("content");
    expect(line.length).toBeLessThan(360);
  });

  test("color can be disabled and NO_COLOR disables forced color", () => {
    process.env.REPO_READER_LOG_FORMAT = "pretty";
    process.env.REPO_READER_LOG_COLOR = "always";
    process.env.NO_COLOR = "1";

    const noColorLine = captureAuditLine(() => {
      audit({ tool: "repo_git_status", request_id: "dacdc91d-5678" });
    });
    expect(noColorLine).not.toContain("\u001b[");

    delete process.env.NO_COLOR;
    const colorLine = captureAuditLine(() => {
      audit({ tool: "repo_git_status", request_id: "dacdc91d-5678" });
    });
    expect(colorLine).toContain("\u001b[");
  });
});
