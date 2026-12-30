import { appendFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import { ServiceLogsInputSchema, ServiceLogsResultSchema } from "../src/contracts/service-logs.contract.js";
import { ServiceLogsService } from "../src/services/service-logs-service.js";
import { createWindowsSource } from "../src/services/service-logs/windows.js";
import type { LogSource } from "../src/services/service-logs/source.js";

const run_id = "2026-12-29T120100Z-fix-tests";
const range = {
  service: "runner" as const, run_id,
  since: "2026-12-29T20:01:00+08:00", until: "2026-12-29T12:02:00Z"
};

async function runnerLog(messages: string[]) {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "bridge-logs-"));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const path = join(runtimeDirectory, "runner.stderr.log");
  await writeFile(path, messages.join("\n") + "\n");
  return { path, service: new ServiceLogsService(createWindowsSource({ runtimeDirectory })) };
}

describe("repo_service_logs", () => {
  test("accepts only fixed services, explicit zones, ordered ranges and bounded filters", () => {
    expect(ServiceLogsInputSchema.parse(range)).toEqual(range);
    for (const patch of [
      { service: "ssh" }, { file: "worker.log" }, { path: "somewhere" }, { unit: "--help" },
      { command: "tail" }, { repo_id: "example" }, { limit: 0 }, { limit: 101 }, { limit: 1.1 },
      { run_id: ".*" }, { operation_id: ".*" }, { operation_id: "--unit" }, { operation_id: "x".repeat(129) }, { since: "last week" }, { since: "2026-12-29T11:59:59" },
      { until: "2026-12-29T12:00:59.999Z" }, { cursor: "" }, { cursor: "x".repeat(2049) }
    ]) {
      expect(ServiceLogsInputSchema.safeParse({ ...range, ...patch }).success).toBe(false);
    }
  });

  test("matches exact IDs and inclusive times before limiting, then polls past EOF", async () => {
    const { path, service } = await runnerLog([
      run_id + " missing timestamp",
      "2026-12-29T12:00:59Z " + run_id,
      "2026-12-29T12:01:00Z run_id=" + run_id + "-more",
      "2026-12-29T12:01:00Z prefix_" + run_id,
      JSON.stringify({ timestamp: "2026-12-29T12:01:00Z", run_id, code: "START" }),
      "2026-12-29T12:02:00Z run_id=" + run_id + " DONE",
      "2026-12-29T12:02:00.001Z " + run_id
    ]);
    const first = ServiceLogsResultSchema.parse(await service.read({ ...range, limit: 1 }));
    expect(first).toMatchObject({
      service: "runner", backend: "windows", returned_count: 1, truncated: true,
      lines: [{ timestamp: "2026-12-29T12:01:00.000Z", message: expect.stringContaining("START") }]
    });
    const query = { ...range, since: "2026-12-29T12:01:00Z", cursor: first.next_cursor };
    const last = await service.read(query);
    expect(last).toMatchObject({ returned_count: 1, truncated: false, lines: [{ message: expect.stringContaining("DONE") }] });
    const poll = { ...range, cursor: last.next_cursor };
    expect(await service.read(poll)).toMatchObject({ lines: [], truncated: false, next_cursor: poll.cursor });
    await appendFile(path, "2026-12-29T12:02:00Z " + run_id + " later\n");
    expect((await service.read(poll)).lines).toEqual([{ timestamp: "2026-12-29T12:02:00.000Z", message: expect.stringContaining("later") }]);
  });

  test("combines complete operation and run IDs and never matches a hidden credential", async () => {
    const operation_id = "op_82-3";
    const { service } = await runnerLog([
      JSON.stringify({ timestamp: range.until, run_id, operation_id: operation_id + "-4" }),
      JSON.stringify({ timestamp: range.until, run_id, token: operation_id }),
      JSON.stringify({ timestamp: range.until, operation_id }),
      JSON.stringify({ timestamp: range.until, run_id, operation_id })
    ]);
    const result = await service.read({ ...range, operation_id });
    expect(result.returned_count).toBe(1);
    expect(result.lines[0].message).toContain(run_id);
    expect((await service.read({ service: "runner", operation_id })).returned_count).toBe(2);
    await expect(service.read({ ...range, cursor: result.next_cursor })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  test("bounds multibyte pages without losing incremental records", async () => {
    const { service } = await runnerLog(Array.from({ length: 101 }, (_, i) =>
      "2026-12-29T12:01:00Z " + i + " " + "字".repeat(650)));
    const query = { service: "runner" as const, since: range.since, limit: 100 };
    const page = await service.read(query);
    expect(page.returned_count).toBe(100);
    expect(page.warnings).toContain("SERVICE_LOG_MESSAGE_TRUNCATED");
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThan(128 * 1024);
    const next = await service.read({ ...query, cursor: page.next_cursor });
    expect(next.lines).toHaveLength(1);
    expect(next.lines[0].message).toContain(" 100 ");
  });

  test("binds cursors to the source and normalized filters, not the page size", async () => {
    const { service } = await runnerLog(["old log"]);
    const { next_cursor: cursor } = await service.read(range);
    const read = vi.fn<LogSource["read"]>();
    const otherHost = new ServiceLogsService({ backend: "journald", read });
    await expect(otherHost.read({ ...range, cursor })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    expect(read).not.toHaveBeenCalled();
    for (const patch of [
      { service: "bridge" as const }, { since: undefined }, { until: undefined }, { run_id: run_id + "-2" },
      { cursor: "broken" }, { cursor: Buffer.from('{"v":1}').toString("base64url") }
    ]) {
      await expect(service.read({ ...range, cursor, ...patch })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
  });

  test("returns the recent tail and keeps credentials, raw arguments, paths and control characters out of the result", async () => {
    const { service } = await runnerLog([
      ...Array.from({ length: 51 }, (_, i) => "old " + i),
      "Authorization: Basic my-credential", "Bearer abc", "cookie: session=private",
      "request https://user:pass@local/t/hidden/mcp", "GET /t/hidden/mcp",
      "connection to localhost:8787/t/hidden/mcp", "cwd=/home/user/project with hidden data",
      "cwd=/opt/hidden", "path=C:\\Users\\hidden\\logs",
      "worker --api-key hidden --prompt private", "debug --token hidden",
      JSON.stringify({ error: JSON.stringify({ password: "hidden", prompt: "private" }) }),
      JSON.stringify({ token: "hidden", arguments: "private" }),
      "key: sk-hidden-example", "-----BEGIN PRIVATE KEY-----",
      "a".repeat(64), "\u001b[31mRUNNER_FAILURE\u001b[0m"
    ]);
    const result = ServiceLogsResultSchema.parse(await service.read({ service: "runner" }));
    expect(result.lines).toHaveLength(50);
    expect(result.lines.at(-1)).toEqual({ timestamp: null, message: "RUNNER_FAILURE" });
    expect(result.warnings).toContain("SERVICE_LOG_HISTORY_LIMIT");
    expect(JSON.stringify(result)).not.toMatch(/hidden|PRIVATE KEY|my-credential|user:pass|private|Bearer abc|a{48}|u001b/);
  });
});
