import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test, vi } from "vitest";
import { runProcessWithTail } from "../src/services/process-exec.js";

const baseInput = {
  cwd: process.cwd(),
  env: process.env,
  tail_bytes: 1_024
};

// Windows terminates processes immediately for every signal; there is no catchable
// SIGTERM/SIGKILL pair, so the posix grace-then-escalate cases are win32-inapplicable.
const windowsSignalSemantics = process.platform === "win32";

describe("runProcessWithTail", () => {
  test("captures bounded output from a normal exit", async () => {
    const { signal } = new AbortController();
    const result = await runProcessWithTail({
      ...baseInput,
      signal,
      executable: process.execPath,
      args: ["-e", "process.stdout.write('before-after'); process.stderr.write('warning');"],
      timeout_ms: 2_000,
      tail_bytes: 5
    });

    expect(result).toMatchObject({
      exit_code: 0,
      timed_out: false,
      stdout_tail: "after",
      stderr_tail: "rning"
    });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  test("rejects a pre-aborted request before spawning", async () => {
    const signal = AbortSignal.abort();
    await expect(runProcessWithTail({
      ...baseInput,
      signal,
      executable: process.execPath,
      // Node would throw ERR_INVALID_ARG_VALUE if this reached spawn.
      args: ["\0"],
      timeout_ms: 2_000
    })).rejects.toMatchObject({ name: "AbortError" });
    expect(getEventListeners(signal, "abort")).toHaveLength(0);
  });

  test("stops a running process tree before rejecting with the cancellation reason", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "bridge-abort-"));
    const controller = new AbortController();
    const grandchild = [
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => { fs.writeFileSync('stopped', 'yes'); process.exit(0); });",
      "fs.writeFileSync('ready', String(process.ppid));",
      "setTimeout(() => process.exit(0), 5000);"
    ].join(" ");
    const parent = [
      "process.on('SIGTERM', () => {});",
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' });`,
      "setTimeout(() => process.exit(0), 5000);"
    ].join(" ");
    const running = runProcessWithTail({
      ...baseInput,
      cwd,
      signal: controller.signal,
      executable: process.execPath,
      args: ["-e", parent],
      timeout_ms: 3_000
    });
    onTestFinished(async () => {
      controller.abort();
      await running.catch(() => {});
      await rm(cwd, { recursive: true, force: true });
    });
    const pid = await vi.waitFor(async () => {
      const value = await readFile(join(cwd, "ready"), "utf8");
      expect(value).toMatch(/^\d+$/);
      return Number(value);
    }, { timeout: 2_000 });
    const reason = new Error("Request cancelled");
    controller.abort(reason);
    await expect(running).rejects.toBe(reason);
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(() => process.kill(pid, 0)).toThrow();
    if (!windowsSignalSemantics) expect(await readFile(join(cwd, "stopped"), "utf8")).toBe("yes");
  });

  test("returns spawn failures without waiting for the timeout", async () => {
    const result = await runProcessWithTail({
      ...baseInput,
      executable: join(process.cwd(), "__missing_process_executable__"),
      args: [],
      timeout_ms: 2_000
    });

    expect(result.timed_out).toBe(false);
    expect(result.duration_ms).toBeLessThan(1_000);
    expect(result.stderr_tail).toMatch(/ENOENT|not found/i);
  });

  test.skipIf(windowsSignalSemantics)("allows a process to exit during the SIGTERM grace period", async () => {
    const result = await runProcessWithTail({
      ...baseInput,
      executable: process.execPath,
      args: [
        "-e",
        "process.on('SIGTERM', () => { process.stderr.write('terminated'); process.exit(0); }); process.stdout.write('ready'); setInterval(() => {}, 1000);"
      ],
      timeout_ms: 100
    });

    expect(result.timed_out).toBe(true);
    expect(result.exit_code).toBe(0);
    expect(result.stdout_tail).toContain("ready");
    expect(result.stderr_tail).toContain("terminated");
  });

  test.skipIf(windowsSignalSemantics)("escalates to a forced kill when SIGTERM is ignored", async () => {
    const result = await runProcessWithTail({
      ...baseInput,
      executable: process.execPath,
      args: [
        "-e",
        "process.on('SIGTERM', () => {}); process.stdout.write('ready'); setTimeout(() => process.exit(0), 1200);"
      ],
      timeout_ms: 100
    });

    expect(result.timed_out).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(result.duration_ms).toBeLessThan(900);
    expect(result.stdout_tail).toContain("ready");
  }, 3_000);

  test.skipIf(windowsSignalSemantics)("forces an inherited child-process tree to release captured pipes", async () => {
    const grandchildScript =
      "process.on('SIGTERM', () => {}); setTimeout(() => process.exit(0), 1200);";
    const parentScript = [
      "const { spawn } = require('node:child_process');",
      `spawn(${JSON.stringify(process.execPath)}, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'inherit' });`,
      "process.on('SIGTERM', () => {});",
      "process.stdout.write('tree-ready');",
      "setTimeout(() => process.exit(0), 1200);"
    ].join(" ");

    const result = await runProcessWithTail({
      ...baseInput,
      executable: process.execPath,
      args: ["-e", parentScript],
      timeout_ms: 100
    });

    expect(result.timed_out).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(result.duration_ms).toBeLessThan(900);
    expect(result.stdout_tail).toContain("tree-ready");
  }, 3_000);
});
