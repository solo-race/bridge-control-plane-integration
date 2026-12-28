import child_process from "node:child_process";
import { once } from "node:events";
import { syncBuiltinESMExports } from "node:module";
import { expect, onTestFinished, vi } from "vitest";

export function windows_stdout_eof() {
  if (process.platform !== "win32") return undefined;
  const spawn = vi.spyOn(child_process, "spawn");
  syncBuiltinESMExports();
  onTestFinished(() => {
    spawn.mockRestore();
    syncBuiltinESMExports();
  });
  return async () => {
    // The Windows .cmd launcher retains its inherited stdout until exit.
    // Deliver EOF to the reader while keeping the real subprocess alive.
    const child = spawn.mock.results[0]?.value as child_process.ChildProcess | undefined;
    expect(child?.exitCode).toBeNull();
    expect(child?.signalCode).toBeNull();
    const stdout = child!.stdout!;
    const ended = once(stdout, "end");
    stdout.push(null);
    stdout.read(0);
    await ended;
  };
}
