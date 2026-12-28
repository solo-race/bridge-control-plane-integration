import { spawn, type ChildProcess } from "node:child_process";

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
      if (windows) windowsKill = killWindowsProcessTree(child);
      else terminatePosixProcessGroup(child, "SIGKILL");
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
      }, windows ? WINDOWS_FORCE_SETTLE_GRACE_MS : FORCE_SETTLE_GRACE_MS);
    };

    const terminate = (cause: "abort" | "timeout") => {
      if (termination || settled) return;
      termination = cause;
      // On Windows SIGTERM immediately removes the parent PID that taskkill /T needs.
      if (windows) return forceKill();
      terminatePosixProcessGroup(child, "SIGTERM");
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
      finish({
        ...(typeof code === "number" ? { exit_code: code } : {}),
        ...(signal ? { signal } : forced ? { signal: "SIGKILL" } : {})
      });
    });
  });
}

function killWindowsProcessTree(child: ChildProcess): { helper: ChildProcess; done: Promise<void> } | undefined {
  if (!child.pid) return;
  const taskkill = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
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

function terminatePosixProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}
