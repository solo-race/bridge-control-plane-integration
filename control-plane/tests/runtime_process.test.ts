import type { ChildProcess } from "node:child_process";
import { win32 } from "node:path";
import { expect, it, vi } from "vitest";
import { force_stop_runtime, WINDOWS_CMD } from "../src/runtime_process.js";

const exec = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: exec }));

it.each(["success", "nonzero", "throw"])("requires successful Windows tree termination: %s", async outcome => {
  const child = { spawnfile: WINDOWS_CMD, pid: 42, exitCode: null, signalCode: null, kill: vi.fn() };
  const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    exec.mockImplementationOnce((_file, _args, _options, callback) => {
      if (outcome === "throw") throw new Error("spawn failed");
      callback(outcome === "success" ? null : new Error("taskkill failed"));
    });
    expect(await force_stop_runtime(child as unknown as ChildProcess)).toBe(outcome === "success");
    expect(exec).toHaveBeenLastCalledWith(win32.join(win32.dirname(WINDOWS_CMD), "taskkill.exe"),
      ["/pid", "42", "/T", "/F"], { windowsHide: true, timeout: 2000 }, expect.any(Function));
    expect(warn).toHaveBeenCalledTimes(outcome === "success" ? 0 : 1);
    expect(child.kill).toHaveBeenCalledTimes(outcome === "success" ? 0 : 1);
  } finally {
    warn.mockRestore();
  }
});
