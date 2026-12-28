import { execFile, type ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { promisify } from "node:util";

// A runtime's cwd may be a task checkout. Never search it for system tools.
const system32 = win32.join(process.env.SystemRoot || "C:\\Windows", "System32");
export const WINDOWS_CMD = win32.join(system32, "cmd.exe");
const run = promisify(execFile);

// Callers also wait for the child handle. False means that handle alone is
// insufficient evidence of runtime exit: keep outstanding claims in recovery.
export async function force_stop_runtime(child: ChildProcess): Promise<boolean> {
  if (!child.pid || child.exitCode != null || child.signalCode != null) return true;
  if (child.spawnfile !== WINDOWS_CMD) {
    child.kill("SIGKILL");
    return true;
  }
  const taskkill = win32.join(system32, "taskkill.exe");
  const args = ["/pid", String(child.pid), "/T", "/F"];
  try {
    await run(taskkill, args, { windowsHide: true, timeout: 2000 });
    return true;
  } catch {
    process.emitWarning("Windows runtime tree exit unconfirmed. Verify the runtime before retrying.");
    if (child.exitCode == null && child.signalCode == null) child.kill("SIGKILL");
    return false;
  }
}
