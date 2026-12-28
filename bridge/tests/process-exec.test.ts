import { spawn, type ChildProcess } from "node:child_process";
import { getEventListeners } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { describe, expect, test, vi } from "vitest";
import { runProcessWithTail } from "../src/services/process-exec.js";

vi.mock("node:child_process", { spy: true });

const baseInput = {
  cwd: process.cwd(),
  env: process.env,
  tail_bytes: 1_024
};

// Windows terminates processes immediately for every signal; there is no catchable
// SIGTERM/SIGKILL pair, so the posix grace-then-escalate cases are win32-inapplicable.
const windowsSignalSemantics = process.platform === "win32";

// The platform is selected synchronously at spawn time. Keep the override
// local to this invocation; subsequent timers and real children use the host.
function runAsWindows(script: string, timeout_ms: number, signal?: AbortSignal) {
  vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
  try {
    return runProcessWithTail({ ...baseInput, executable: process.execPath, args: ["-e", script], timeout_ms, signal });
  } finally {
    vi.unstubAllGlobals();
  }
}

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

  test.for(["abort", "timeout"])("stops a running process tree on %s", { timeout: 8_000 }, async (cause, { onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "bridge-abort-"));
    const controller = new AbortController();
    const grandchild = [
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => { fs.writeFileSync('stopped', 'yes'); process.exit(0); });",
      "fs.writeFileSync('ready', process.ppid + ':' + process.pid);",
      "setTimeout(() => process.exit(0), 7000);"
    ].join(" ");
    const parent = [
      "process.on('SIGTERM', () => {});",
      `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'inherit' });`,
      "setTimeout(() => process.exit(0), 7000);"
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
    const [parentPid, grandchildPid] = await vi.waitFor(async () => {
      const value = await readFile(join(cwd, "ready"), "utf8");
      expect(value).toMatch(/^\d+:\d+$/);
      return value.split(":").map(Number);
    }, { timeout: 2_000 });
    if (cause === "abort") {
      const reason = new Error("Request cancelled");
      controller.abort(reason);
      await expect(running).rejects.toBe(reason);
    } else {
      await expect(running).resolves.toMatchObject({ timed_out: true, signal: "SIGKILL" });
    }
    expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
    expect(() => process.kill(parentPid, 0)).toThrow();
    if (windowsSignalSemantics) {
      expect(() => process.kill(grandchildPid, 0)).toThrow();
    } else {
      expect(await readFile(join(cwd, "stopped"), "utf8")).toBe("yes");
    }
  });

  test.for(["missing", "nonzero", "spawn error", "hung", "parent closed"])("handles a Windows taskkill helper: %s", async (scenario, { onTestFinished }) => {
    // Use real, bounded subprocesses and substitute only the Windows utility.
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const calls = vi.mocked(spawn).mockClear().mockImplementationOnce(real.spawn);
    calls.mockImplementationOnce(() => {
      if (scenario === "spawn error") throw Object.assign(new Error("spawn E2BIG"), { code: "E2BIG" });
      if (scenario === "missing") return real.spawn(join(baseInput.cwd, "__missing_taskkill__"));
      if (scenario === "parent closed") (calls.mock.results[0].value as ChildProcess).kill("SIGKILL");
      const script = scenario === "nonzero" ? "process.exit(1)" : scenario === "hung"
        ? "setTimeout(() => {}, 6000)" : "setTimeout(() => {}, 300)";
      return real.spawn(process.execPath, ["-e", script], { stdio: "ignore" });
    });
    onTestFinished(() => {
      for (const call of calls.mock.results) if (call.type === "return") call.value.kill();
      calls.mockReset();
    });
    const result = await runAsWindows("setTimeout(() => {}, 6000)", 50);
    const [child, helper] = calls.mock.results.map(({ value }) => value as ChildProcess);
    expect(result).toMatchObject({ timed_out: true, signal: "SIGKILL" });
    expect(calls).toHaveBeenNthCalledWith(2,
      win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"),
      ["/pid", String(child.pid), "/T", "/F"], expect.objectContaining({ stdio: "ignore", windowsHide: true }));
    if (scenario === "missing" || scenario === "nonzero") expect(result.duration_ms).toBeLessThan(2_000);
    if (scenario === "spawn error") expect(result.stderr_tail).toContain("spawn E2BIG");
    if (scenario === "parent closed") expect(helper.exitCode).toBe(0);
    if (scenario === "hung") expect(helper.killed).toBe(true);
    expect(child.killed).toBe(true);
  });

  test("never launches taskkill for a PID after exit but before close", async ({ onTestFinished }) => {
    const controller = new AbortController();
    const real = await vi.importActual<typeof import("node:child_process")>("node:child_process");
    const calls = vi.mocked(spawn).mockClear().mockImplementationOnce(real.spawn)
      .mockImplementationOnce(() => real.spawn(process.execPath, ["-e", "process.exit(1)"]));
    onTestFinished(() => { calls.mockReset(); });
    const reason = new Error("Cancel at exit");
    const running = runAsWindows("process.exit(0)", 3_000, controller.signal);
    const child = calls.mock.results[0].value as ChildProcess;
    child.once("exit", () => controller.abort(reason));
    await expect(running).rejects.toBe(reason);
    expect(calls).toHaveBeenCalledTimes(1);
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

  // Install the signal handlers before the short timeout: starting a Node
  // runtime can itself take longer than 100 ms on a busy host.
  test.skipIf(windowsSignalSemantics)("allows a process to exit during the SIGTERM grace period", async () => {
    const result = await runProcessWithTail({
      ...baseInput,
      executable: "/bin/sh",
      args: ["-c", "trap 'printf terminated >&2; exit 0' TERM; printf ready; sleep 2"],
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
      executable: "/bin/sh",
      args: ["-c", "trap '' TERM; printf ready; exec sleep 2"],
      timeout_ms: 100
    });

    expect(result.timed_out).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(result.duration_ms).toBeLessThan(900);
    expect(result.stdout_tail).toContain("ready");
  }, 3_000);

  test.skipIf(windowsSignalSemantics)("still stops descendants that closed their pipes when the parent exits on TERM", async ({ onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "bridge-group-"));
    onTestFinished(() => rm(cwd, { recursive: true, force: true }));
    const result = await runProcessWithTail({
      ...baseInput,
      cwd,
      executable: "/bin/sh",
      args: ["-c", "trap 'exit 0' TERM; (trap '' TERM; printf ready > ready; sleep 0.7; printf late > late) >/dev/null 2>&1 & wait"],
      timeout_ms: 100
    });
    expect(result).toMatchObject({ timed_out: true, exit_code: 0 });
    expect(await readFile(join(cwd, "ready"), "utf8")).toBe("ready");
    await delay(800);
    await expect(readFile(join(cwd, "late"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.skipIf(windowsSignalSemantics)("forces an inherited child-process tree to release captured pipes", async () => {
    const result = await runProcessWithTail({
      ...baseInput,
      executable: "/bin/sh",
      // The grandchild inherits both pipes and the ignored signal.
      args: ["-c", "trap '' TERM; (printf tree-ready; exec sleep 2) & wait"],
      timeout_ms: 100
    });

    expect(result.timed_out).toBe(true);
    expect(result.signal).toBe("SIGKILL");
    expect(result.duration_ms).toBeLessThan(900);
    expect(result.stdout_tail).toContain("tree-ready");
  }, 3_000);
});
