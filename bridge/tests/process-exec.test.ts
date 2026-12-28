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

  test.for(windowsSignalSemantics ? ["abort", "timeout"] : ["abort"])("stops a running process tree on %s", async (cause, { onTestFinished }) => {
    const cwd = await mkdtemp(join(tmpdir(), "bridge-abort-"));
    const controller = new AbortController();
    const grandchild = [
      "const fs = require('node:fs');",
      "process.on('SIGTERM', () => { fs.writeFileSync('stopped', 'yes'); process.exit(0); });",
      "fs.writeFileSync('ready', process.ppid + ':' + process.pid);",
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
