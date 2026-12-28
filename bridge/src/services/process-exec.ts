import { spawn, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";

const TERMINATION_GRACE_MS = 250;
const FORCE_SETTLE_GRACE_MS = 250;
// taskkill enumerates the process tree before terminating it; that alone can
// take longer than the POSIX grace period.
const WINDOWS_FORCE_SETTLE_GRACE_MS = 2_000;

type ProcessTailResult = {
  exit_code?: number;
  signal?: string;
  timed_out: boolean;
  duration_ms: number;
  stdout_tail: string;
  stderr_tail: string;
};

export async function runProcessWithTail(input: {
  executable: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeout_ms: number;
  tail_bytes: number;
  signal?: AbortSignal;
}): Promise<ProcessTailResult> {
  const abortSignal = input.signal;
  abortSignal?.throwIfAborted();
  const started = Date.now();
  const windows = process.platform === "win32";
  return new Promise((resolve, reject) => {
    const child = spawn(input.executable, input.args, {
      cwd: input.cwd,
      env: input.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: !windows
    });
    let stdout = Buffer.alloc(0);
    let stderr = Buffer.alloc(0);
    const append = (current: Buffer, chunk: Buffer) => {
      const combined = Buffer.concat([current, chunk]);
      return combined.length > input.tail_bytes ? combined.subarray(combined.length - input.tail_bytes) : combined;
    };
    child.stdout.on("data", (chunk: Buffer) => { stdout = append(stdout, chunk); });
    child.stderr.on("data", (chunk: Buffer) => { stderr = append(stderr, chunk); });
    let termination: "abort" | "timeout" | undefined;
    let forced = false;
    let settled = false;
    let forceTimer: NodeJS.Timeout | undefined;
    let forceSettleTimer: NodeJS.Timeout | undefined;
    let windowsKill: ReturnType<typeof killWindowsProcessTree>;
    let parentExit: Pick<ProcessTailResult, "exit_code" | "signal"> | undefined;

    const finish = (result: Pick<ProcessTailResult, "exit_code" | "signal"> & {
      stderrSuffix?: string;
    }): void => {
      if (settled) {
        return;
      }
      settled = true;
      abortSignal?.removeEventListener("abort", onAbort);
      clearTimeout(timeoutTimer);
      if (forceTimer) clearTimeout(forceTimer);
      if (forceSettleTimer) clearTimeout(forceSettleTimer);
      if (termination === "abort") {
        reject(abortSignal?.reason);
        return;
      }
      const stderrText = result.stderrSuffix
        ? append(stderr, Buffer.from(`\n${result.stderrSuffix}`, "utf8")).toString("utf8").trim()
        : stderr.toString("utf8");
      const processResult = { ...result };
      delete processResult.stderrSuffix;
      resolve({
        ...processResult,
        timed_out: termination === "timeout",
        duration_ms: Date.now() - started,
        stdout_tail: stdout.toString("utf8"),
        stderr_tail: stderrText
      });
    };

    const forceKill = () => {
      forced = true;
      if (windows) {
        try {
          windowsKill = killWindowsProcessTree(child);
        } catch (error) {
          // spawn can also fail synchronously (e.g. E2BIG) in this timer.
          stderr = append(stderr, Buffer.from("\ntaskkill: " + String(error)));
          child.kill("SIGKILL");
        }
      } else {
        signalPosixProcessGroup(child, "SIGKILL");
      }
      if (parentExit) return finish(parentExit);
      forceSettleTimer = setTimeout(() => {
        if (windowsKill) {
          // The helper did not finish in time. Still stop the direct child.
          windowsKill.helper.kill();
          child.kill("SIGKILL");
        }
        child.stdout.destroy();
        child.stderr.destroy();
        child.unref();
        finish({ signal: "SIGKILL" });
      }, windowsKill ? WINDOWS_FORCE_SETTLE_GRACE_MS : FORCE_SETTLE_GRACE_MS);
    };

    const terminate = (cause: "abort" | "timeout") => {
      if (termination || settled) return;
      termination = cause;
      // On Windows SIGTERM immediately removes the parent PID that taskkill /T needs.
      if (windows) return forceKill();
      signalPosixProcessGroup(child, "SIGTERM");
      forceTimer = setTimeout(forceKill, TERMINATION_GRACE_MS);
    };
    const timeoutTimer = setTimeout(() => terminate("timeout"), input.timeout_ms);
    const onAbort = () => terminate("abort");
    abortSignal?.addEventListener("abort", onAbort, { once: true });

    child.once("error", (error) => {
      finish({ stderrSuffix: error.message });
    });
    child.once("close", async (code, signal) => {
      // The parent may close while taskkill is still processing descendants.
      if (windowsKill) await windowsKill.done;
      const result = {
        ...(typeof code === "number" ? { exit_code: code } : {}),
        ...(signal ? { signal } : forced ? { signal: "SIGKILL" } : {})
      };
      // A POSIX descendant can close both pipes and ignore SIGTERM. Keep
      // the escalation timer alive until the whole process group is gone.
      if (forceTimer && !forced && signalPosixProcessGroup(child, 0)) parentExit = result;
      else finish(result);
    });
  });
}

function killWindowsProcessTree(child: ChildProcess): { helper: ChildProcess; done: Promise<void> } | undefined {
  // A descendant can keep pipes open after the parent exits. Don't hand
  // a potentially recycled PID to taskkill or resolve it via the host PATH.
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  const executable = win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
  const taskkill = spawn(executable, ["/pid", String(child.pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true
  });
  taskkill.once("error", () => child.kill("SIGKILL"));
  taskkill.once("exit", (code) => {
    if (code !== 0) child.kill("SIGKILL");
  });
  const done = new Promise<void>((resolve) => taskkill.once("close", () => resolve()));
  taskkill.unref();
  return { helper: taskkill, done };
}

function signalPosixProcessGroup(child: ChildProcess, signal: NodeJS.Signals | 0): boolean {
  if (!child.pid) return false;
  try {
    return process.kill(-child.pid, signal);
  } catch {
    return child.kill(signal);
  }
}
