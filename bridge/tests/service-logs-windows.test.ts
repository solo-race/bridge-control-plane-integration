import { appendFile, mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import type { LogQuery } from "../src/services/service-logs/source.js";
import { createWindowsSource } from "../src/services/service-logs/windows.js";

async function fixture() {
  const runtimeDirectory = await mkdtemp(join(tmpdir(), "bridge service logs "));
  onTestFinished(() => rm(runtimeDirectory, { recursive: true, force: true }));
  const workerLog = join(runtimeDirectory, "worker.log");
  const source = createWindowsSource({ runtimeDirectory, workerLog });
  return {
    stderr: join(runtimeDirectory, "mcp.stderr.log"),
    stdout: join(runtimeDirectory, "mcp.stdout.log"),
    runner: join(runtimeDirectory, "runner.stderr.log"),
    workerLog,
    read: (query: Partial<LogQuery> = {}) => source.read({
      service: "bridge", limit: 2, matches: () => true, ...query
    })
  };
}

const since = "2026-01-01T00:00:00.000Z";

describe("Windows service logs", () => {
  test("merges the two fixed Bridge streams and preserves each unread position across pages", async () => {
    const { stderr, stdout, read } = await fixture();
    await writeFile(stderr, "2026-01-01T00:00:01Z 一\r\n2026-01-01T00:00:03Z 三\r\n");
    await writeFile(stdout, "2026-01-01T00:00:02Z 二\n2026-01-01T00:00:04Z 四\n");
    const first = await read({ since });
    expect(first.lines.map(line => line.message.at(-1))).toEqual(["一", "二"]);
    expect(first.truncated).toBe(true);
    const second = await read({ since, position: first.position });
    expect(second.lines.map(line => line.message.at(-1))).toEqual(["三", "四"]);
    expect(second.truncated).toBe(false);
    const tail = await read();
    expect(tail.lines).toEqual(second.lines);
    expect(tail.warnings).toEqual(["SERVICE_LOG_HISTORY_LIMIT"]);
    expect(tail.position).toBe(second.position);
    expect(await read({ position: tail.position })).toMatchObject({ lines: [], truncated: false });
    await appendFile(stdout, "2026-01-01T00:00:05Z 五\n");
    expect((await read({ position: tail.position })).lines.map(line => line.message.at(-1))).toEqual(["五"]);
  });

  test("applies the supplied filter before the line limit and reads Windows PowerShell runner JSON", async () => {
    const { runner, read } = await fixture();
    const until = "2026-01-01T00:00:02.000Z";
    const record = (timestamp: string, run_id: string) => JSON.stringify({ timestamp, run_id }) + "\r\n";
    await writeFile(runner, "\uFEFF" + record("2025-12-31T23:59:59Z", "run") + record(since, "run-2")
      + record("2026-01-01T08:00:01+08:00", "run") + record(until, "run")
      + record("2026-01-01T00:00:03Z", "run"), "utf16le");
    const query: LogQuery = {
      service: "runner", limit: 1, since, until, run_id: "run",
      matches: ({ timestamp, message }) => !!timestamp && timestamp >= since && timestamp <= until
        && JSON.parse(message).run_id === "run"
    };
    const first = await read(query);
    expect(first.lines.map(line => line.timestamp)).toEqual(["2026-01-01T00:00:01.000Z"]);
    const second = await read({ ...query, position: first.position });
    expect(second.lines.map(line => line.timestamp)).toEqual([until]);
    expect(second.truncated).toBe(false);
    expect((await read({ ...query, position: second.position })).lines).toEqual([]);
  });

  test("reads the configured Worker log in UTC and resumes even after a page with no matches", async () => {
    const { workerLog } = await fixture();
    vi.stubEnv("CODEX_CONTROL_PLANE_MCP_LOG", workerLog);
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const source = createWindowsSource();
    const query: LogQuery = {
      service: "worker", limit: 1, run_id: "run-1", matches: line => line.message.includes("run-1")
    };
    await writeFile(workerLog, "2026-01-01 00:00:02,998 INFO pid=123 worker: started\n");
    const empty = await source.read(query);
    expect(empty).toMatchObject({ lines: [], truncated: false, position: expect.any(String) });
    await appendFile(workerLog, "2026-01-01 00:00:03,456 INFO pid=123 worker: run-1\n");
    expect(await source.read({ ...query, position: empty.position })).toMatchObject({
      lines: [{ timestamp: "2026-01-01T00:00:03.456Z" }], truncated: false
    });
  });

  test("waits for complete records and picks up a previously absent Bridge stream", async () => {
    const { stderr, stdout, read } = await fixture();
    await writeFile(stderr, "legacy without time\r\npartial");
    const first = await read();
    expect(first.lines).toEqual([{ timestamp: null, message: "legacy without time" }]);
    await appendFile(stderr, " write\r\n");
    await writeFile(stdout, "new stream\n");
    const next = await read({ position: first.position });
    expect(next.lines.map(line => line.message)).toEqual(["partial write", "new stream"]);
  });

  test("bounds the initial tail and keeps making progress after oversized writes", async () => {
    const { stderr, read } = await fixture();
    const large = "x".repeat(300_000);
    await writeFile(stderr, "older\n" + large + "\nrecent\n");
    const tail = await read();
    expect(tail).toMatchObject({
      lines: [{ message: "recent" }], warnings: ["SERVICE_LOG_HISTORY_LIMIT"], truncated: false
    });
    await appendFile(stderr, large + "\nnext\n");
    const next = await read({ since, position: tail.position });
    expect(next).toMatchObject({ lines: [], truncated: true, warnings: ["SERVICE_LOG_MESSAGE_OMITTED"] });
    expect(next.position).not.toBe(tail.position);
    expect(await read({ since, position: next.position })).toMatchObject({
      lines: [{ message: "next" }], truncated: false
    });
  });

  test("starts explicit ranges before the tail window and pages through a sparse interval", async () => {
    const { runner, read } = await fixture();
    await writeFile(runner, `${since} first\n${"unrelated\n".repeat(30000)}${since} second\n`);
    const range = { service: "runner" as const, since, matches: (line: { timestamp: string | null }) => line.timestamp === since };
    const first = await read(range);
    expect(first).toMatchObject({ lines: [{ message: `${since} first` }], warnings: [], truncated: true });
    expect(await read({ ...range, position: first.position })).toMatchObject({
      lines: [{ message: `${since} second` }], warnings: [], truncated: false
    });
  });

  test("does not publish a later Bridge stream ahead of an earlier match beyond the scan window", async () => {
    const { stderr, stdout, read } = await fixture();
    await writeFile(stderr, `${since} match 1\n${"unrelated\n".repeat(30000)}2026-01-01T00:00:01Z match 2\n`);
    await writeFile(stdout, "2026-01-01T00:00:02Z match 3\n");
    const range = { since, matches: (line: { message: string }) => line.message.includes("match") };
    const first = await read(range);
    expect(first.truncated).toBe(true);
    expect(first.lines.map(line => line.message.at(-1))).toEqual(["1"]);
    const second = await read({ ...range, position: first.position });
    expect(second.lines.map(line => line.message.at(-1))).toEqual(["2", "3"]);
    expect(second.truncated).toBe(false);
    expect((await read({ ...range, position: second.position })).lines).toEqual([]);
  });

  test("omits binary and excessively long messages before filtering", async () => {
    const { stderr, read } = await fixture();
    await writeFile(stderr, "binary\0data\n" + "x".repeat(5000) + "\nusable\n");
    const matches = vi.fn(() => true);
    expect(await read({ matches })).toMatchObject({
      lines: [{ message: "usable" }], warnings: ["SERVICE_LOG_MESSAGE_OMITTED"], truncated: false
    });
    expect(matches).toHaveBeenCalledTimes(1);
  });

  test("rejects malformed, copy-truncated and rotated positions without exposing a file name or content", async () => {
    const { stderr, read } = await fixture();
    await writeFile(stderr, "private\n");
    const original = await read();
    expect(original.position).not.toMatch(/private|stderr/);
    for (const position of ["bad", "[null,null]", "[[1,\"invalid\"],null]"]) {
      await expect(read({ position })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    await writeFile(stderr, "changed\n");
    await expect(read({ position: original.position })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    const replacement = await read();
    await rename(stderr, stderr + ".1");
    await writeFile(stderr, "changed\n");
    await expect(read({ position: replacement.position })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  test("reports unavailable fixed sources without leaking filesystem errors", async () => {
    const { read, runner } = await fixture();
    await mkdir(runner);
    await expect(read()).rejects.toMatchObject({ code: "SERVICE_LOGS_UNAVAILABLE" });
    await expect(read({ service: "runner" })).rejects.toMatchObject({
      code: "SERVICE_LOGS_UNAVAILABLE", message: expect.not.stringContaining(runner)
    });
  });
});
