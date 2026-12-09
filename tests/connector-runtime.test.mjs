import { EventEmitter, once } from "node:events";
import process from "node:process";
import { PassThrough } from "node:stream";
import { describe, expect, test } from "vitest";
import { createConnectorRuntime } from "../scripts/connector-runtime.mjs";

describe("connector runtime", () => {
  test("prefixes complete and trailing output lines and exposes each line", async () => {
    const output = new PassThrough();
    let rendered = "";
    output.on("data", (chunk) => {
      rendered += chunk.toString();
    });
    const lines = [];
    const runtime = createConnectorRuntime({
      output,
      reportError: () => undefined,
      exit: () => undefined,
      schedule: () => undefined
    });
    const child = fakeChild();

    runtime.track(child, "mcp", { onLine: (line) => lines.push(line) });
    child.stdout.write("first\npart");
    child.stdout.end("ial");
    await once(child.stdout, "end");

    expect(rendered).toBe("[mcp] first\n[mcp] partial\n");
    expect(lines).toEqual(["first", "partial"]);
  });

  test("an unexpected child exit terminates every child before exiting after the grace period", () => {
    const errors = [];
    const exits = [];
    const scheduled = [];
    const runtime = createConnectorRuntime({
      output: new PassThrough(),
      reportError: (message) => errors.push(message),
      exit: (code) => exits.push(code),
      schedule: (callback, delay) => scheduled.push({ callback, delay })
    });
    const mcp = fakeChild();
    const tunnel = fakeChild();
    runtime.track(mcp, "mcp");
    runtime.track(tunnel, "tunnel");

    mcp.emit("exit", 7, null);

    expect(mcp.kills).toEqual([]);
    expect(tunnel.kills).toEqual(["SIGTERM"]);
    expect(errors).toEqual(["[mcp] exited (code=7, signal=null). Stopping other process."]);
    expect(scheduled.map(({ delay }) => delay)).toEqual([1500, 1700]);
    expect(exits).toEqual([]);

    scheduled.find(({ delay }) => delay === 1500).callback();
    scheduled.find(({ delay }) => delay === 1700).callback();

    expect(mcp.kills).toEqual([]);
    expect(tunnel.kills).toEqual(["SIGTERM", "SIGKILL"]);
    expect(exits).toEqual([7]);
  });

  test("shutdown is idempotent and exits cleanly after terminating children", () => {
    const exits = [];
    const scheduled = [];
    const runtime = createConnectorRuntime({
      output: new PassThrough(),
      reportError: () => undefined,
      exit: (code) => exits.push(code),
      schedule: (callback, delay) => scheduled.push({ callback, delay })
    });
    const child = fakeChild();
    runtime.track(child, "mcp");

    runtime.shutdown("SIGINT", "Shutting down connector.");
    runtime.shutdown("SIGTERM", "Ignored duplicate.");

    expect(child.kills).toEqual(["SIGTERM"]);
    expect(scheduled.map(({ delay }) => delay)).toEqual([1500, 1700]);
    scheduled.find(({ delay }) => delay === 1700).callback();
    expect(exits).toEqual([0]);
  });

  test.skipIf(process.platform === "win32")("shutdown signals the server behind its launcher", async () => {
    const output = new PassThrough();
    const errors = [];
    let rendered = "";
    output.on("data", (chunk) => { rendered += chunk.toString(); });
    const runtime = createConnectorRuntime({ output, reportError: (message) => errors.push(message), schedule: () => undefined });
    const worker = `
      process.on("SIGTERM", () => { console.log("worker stopped"); process.exitCode = 0; clearInterval(timer); });
      const timer = setInterval(() => {}, 1_000);
      console.log("worker ready");
    `;
    const child = runtime.start(process.execPath, ["-e", `
      process.on("SIGTERM", () => {});
      require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(worker)}], { stdio: "inherit" });
    `], "mcp", { stdio: ["ignore", "pipe", "pipe"] });
    try {
      await once(child.stdout, "data", { signal: globalThis.AbortSignal.timeout(3_000) });
      expect(rendered).toContain("[mcp] worker ready");
      const closed = once(child, "close", { signal: globalThis.AbortSignal.timeout(3_000) });
      runtime.shutdown("SIGTERM", "Stopping connector.");
      expect(await closed).toEqual([0, null]);
      expect(rendered).toContain("[mcp] worker stopped");
      expect(errors).toEqual([]);
      expect(runtime.start(process.execPath, ["--version"], "late tunnel")).toBeUndefined();
    } finally {
      if (child.exitCode === null && child.signalCode === null) process.kill(-child.pid, "SIGKILL");
    }
  });

  test.skipIf(process.platform === "win32")("reports an executable permission failure as a startup error", async () => {
    const errors = [];
    const runtime = createConnectorRuntime({
      output: new PassThrough(),
      reportError: (message) => errors.push(message),
      schedule: () => undefined
    });
    const child = runtime.start("/", [], "tunnel", { stdio: "ignore" });
    const [error] = await once(child, "error");
    expect(error.code).toBe("EACCES");
    expect(errors).toEqual(["[tunnel] failed to start: spawn / EACCES"]);
  });
});

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.killed = false;
  child.kills = [];
  child.kill = (signal) => {
    child.kills.push(signal);
  };
  return child;
}
