import { beforeEach, describe, expect, test, vi } from "vitest";
import { createJournaldSource } from "../src/services/service-logs/journald.js";
import type { LogQuery } from "../src/services/service-logs/source.js";

const execFile = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile }));

const source = createJournaldSource();
const query: LogQuery = { service: "runner", limit: 2, matches: () => true };
const since = "2026-05-01T00:00:00.123Z";
const until = "2026-05-01T00:01:00.000Z";

function cursor(n: number): string {
  return `s=${"1".repeat(32)};i=${n.toString(16)};b=${"2".repeat(32)};m=1;t=2;x=3`;
}

function record(n: number, message: unknown = `event ${n}`): string {
  return JSON.stringify({
    __CURSOR: cursor(n),
    __REALTIME_TIMESTAMP: `${Date.parse(since) + n}999`,
    MESSAGE: message,
    _EXE: "/private/path"
  }) + "\n";
}

function journal(stdout: string, error: Error | null = null) {
  execFile.mockImplementationOnce((_exe, _args, _options, done) => done(error, Buffer.from(stdout)));
}

beforeEach(() => { execFile.mockReset(); });

describe("Linux service logs", () => {
  test.each([
    ["bridge", "gpt-repo-bridge.service"],
    ["runner", "gpt-repo-plane-runner.service"],
    ["worker", "gpt-repo-plane-worker.service"]
  ] as const)("reads only the fixed %s user unit with bounded, shell-free journalctl", async (service, unit) => {
    journal(record(0));
    const page = await source.read({ ...query, service, run_id: "run-not-a-command" });
    expect(execFile).toHaveBeenCalledWith("journalctl", [
      "--user", "-u", unit, "--no-pager", "--quiet", "--output=json", "--output-fields=MESSAGE",
      "--reverse", "--lines=1025"
    ], {
      shell: false,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C" },
      timeout: 5000,
      killSignal: "SIGKILL",
      maxBuffer: 2 * 1024 * 1024,
      encoding: "buffer"
    }, expect.any(Function));
    expect(page).toEqual({
      lines: [{ timestamp: since, message: "event 0" }], position: cursor(0), truncated: false, warnings: []
    });
  });

  test("returns the latest matching tail oldest-first, and polls from the newest scanned record", async () => {
    const matches: LogQuery["matches"] = line => line.message.startsWith("run-1 ");
    journal(record(5, "run-10 no") + record(4, "run-1 yes") + record(3) + record(2, "run-1 also") + record(1, "run-1 older"));
    const tail = await source.read({ ...query, matches });
    expect(tail.lines.map(line => line.message)).toEqual(["run-1 also", "run-1 yes"]);
    expect(tail).toMatchObject({ position: cursor(5), truncated: false, warnings: ["SERVICE_LOG_HISTORY_LIMIT"] });
    journal(record(5) + record(6));
    const empty = await source.read({ ...query, matches, position: tail.position });
    expect(empty).toEqual({ lines: [], position: cursor(6), truncated: false, warnings: [] });
    journal(record(6));
    await expect(source.read({ ...query, matches, position: empty.position })).resolves.toEqual(empty);
  });

  test("uses UTC boundaries and continues forwards without skipping or replaying the anchor", async () => {
    const range = { ...query, since, until };
    const end = "--until=2026-05-01 00:01:00.000999 UTC";
    journal(record(1) + record(2) + record(3));
    const first = await source.read(range);
    expect(execFile.mock.calls[0][1].slice(7)).toEqual(["--since=2026-05-01 00:00:00.123 UTC", end]);
    expect(first.lines.map(line => line.message)).toEqual(["event 1", "event 2"]);
    expect(first).toMatchObject({ position: cursor(2), truncated: true });
    journal(record(2) + record(3));
    const second = await source.read({ ...range, position: first.position });
    expect(execFile.mock.calls[1][1].slice(7)).toEqual([`--cursor=${cursor(2)}`, end]);
    expect(second.lines.map(line => line.message)).toEqual(["event 3"]);
    expect(second).toMatchObject({ position: cursor(3), truncated: false });
  });

  test("a full page followed only by unrelated events is not truncated", async () => {
    const filtered: LogQuery = { ...query, matches: line => line.message === "wanted" };
    journal(record(3, "wanted") + record(2, "wanted") + record(1));
    await expect(source.read(filtered)).resolves.toMatchObject({
      position: cursor(3), truncated: false, warnings: []
    });
    journal(record(1, "wanted") + record(2, "wanted") + record(3));
    await expect(source.read({ ...filtered, since })).resolves.toMatchObject({
      position: cursor(3), truncated: false, warnings: []
    });
  });

  test("an initially empty journal polls forwards even if more than one page arrives", async () => {
    journal("");
    const { position } = await source.read(query);
    expect(position).toBeTruthy();
    journal(record(1) + record(2) + record(3));
    const page = await source.read({ ...query, position });
    expect(execFile.mock.calls[1][1]).not.toContain("--reverse");
    expect(page).toMatchObject({ position: cursor(2), truncated: true });
  });

  test("advances past null, binary and duplicate fields without disclosing them", async () => {
    journal(record(1, null) + record(2, [0, 1]) + record(3, ["a", "b"]));
    await expect(source.read({ ...query, since })).resolves.toEqual({
      lines: [], truncated: false, position: cursor(3), warnings: ["SERVICE_LOG_MESSAGE_OMITTED"]
    });
  });

  test("bounds sparse searches and retains the next record on continuation", async () => {
    const sparse = { ...query, since, matches: () => false };
    journal(Array.from({ length: 1025 }, (_, i) => record(i + 1)).join(""));
    const page = await source.read(sparse);
    expect(page).toEqual({ lines: [], truncated: true, position: cursor(1024), warnings: [] });
    journal(record(1024) + record(1025));
    await expect(source.read({ ...sparse, position: page.position })).resolves.toMatchObject({
      position: cursor(1025), truncated: false
    });
  });

  test("on stdout overflow only acknowledges complete records", async () => {
    const partial = (record(1) + '{"MESSAGE":"').padEnd(2 * 1024 * 1024, "x");
    const overflow = Object.assign(new Error("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });
    journal(partial, overflow);
    const page = await source.read({ ...query, since });
    expect(page).toMatchObject({ position: cursor(1), truncated: true });
    expect(page.lines.map(line => line.message)).toEqual(["event 1"]);
    journal("a".repeat(2 * 1024 * 1024), overflow);
    await expect(source.read(query)).rejects.toMatchObject({ code: "SERVICE_LOGS_UNAVAILABLE" });
  });

  test("rejects unknown units and arbitrary cursor text before launching journalctl", async () => {
    for (const service of ["__proto__", "sshd.service", "--system"]) {
      await expect(source.read({ ...query, service } as LogQuery)).rejects.toMatchObject({ code: "SERVICE_LOGS_UNAVAILABLE" });
    }
    for (const position of ["--system", "s=foo", cursor(3) + "\0", cursor(3) + " --file=other"]) {
      await expect(source.read({ ...query, position })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
    }
    expect(execFile).not.toHaveBeenCalled();
  });

  test.each(["", record(4)])("rejects a cursor lost to rotation (case %#)", async stdout => {
    journal(stdout);
    await expect(source.read({ ...query, position: cursor(3) })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  });

  test("never returns process errors or malformed raw data", async () => {
    journal(record(1), new Error("EACCES /private/path"));
    journal("bad JSON /private/path");
    journal(JSON.stringify({ __CURSOR: "bogus", __REALTIME_TIMESTAMP: "1", MESSAGE: "/private/path" }));
    journal(JSON.stringify({ __CURSOR: cursor(3), __REALTIME_TIMESTAMP: "invalid", MESSAGE: "/private/path" }));
    for (let i = 0; i < 4; i++) {
      await expect(source.read(query)).rejects.toMatchObject({
        code: "SERVICE_LOGS_UNAVAILABLE",
        message: "Cannot read this service's logs on the current host.",
        diagnostics: {}
      });
    }
  });
});
