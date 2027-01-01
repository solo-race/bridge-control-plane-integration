import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PiRpcRunner, type PiRunOptions } from "../src/pi_rpc.js";
import { fixture_executable, remove_fixture } from "./service_fixture.js";
import { fixture_directory } from "./temp_fixture.js";
import { windows_stdout_eof } from "./windows_stdout_fixture.js";

let runner: PiRpcRunner, root: string, cwd: string;
let count = 0;
const on_accepted = vi.fn(), on_selection = vi.fn(), on_progress = vi.fn(), before_prompt = vi.fn();
beforeEach(() => {
  root = fixture_directory("pi rpc ");
  cwd = join(root, "Project");
  mkdirSync(cwd);
  runner = new PiRpcRunner(fixture_executable(root, "pi_rpc"), root, { capacity: 1 });
  vi.clearAllMocks();
});
afterEach(async () => {
  await runner.close();
  await remove_fixture(root);
});
function run(message: string, options: Partial<PiRunOptions> = {}) {
  return runner.run({
    message, session_id: "s", operation_id: String(++count), cwd, resume: false,
    timeout: 5, on_accepted, on_selection, on_progress, before_prompt, ...options,
  });
}
function contents(file: string) { return readFileSync(join(root, file), "utf8").trimEnd().split("\n"); }
function commands() { return contents("commands").map(line => JSON.parse(line).type); }
function touch(file: string) { writeFileSync(join(root, file), ""); }
function wait(file: string) { return vi.waitFor(() => expect(existsSync(join(root, file))).toBe(true), { timeout: 3000 }); }

it("checks effective model and effort, reuses live processes and resumes evicted sessions", async () => {
  const result = await run("one", { provider: "fixture", model_id: "chosen", thinking_level: "high" });
  expect(commands()).toEqual(["get_state", "set_model", "set_thinking_level", "get_state", "prompt"]);
  expect(on_selection).toHaveBeenCalledWith({ provider: "fixture", modelId: "chosen", thinkingLevel: "high" });
  expect(on_progress).toHaveBeenCalledWith("fixture progress");
  expect(on_accepted).toHaveBeenCalledWith("started");
  expect(result).toMatchObject({ status: "completed", settled: true, result_source: "assistant" });
  expect((await run("two", { resume: true })).text).toEqual(result.text + "|two");
  expect(contents("launches")).toHaveLength(1);
  await run("other", { session_id: "other" });
  expect((await run("three", { resume: true })).text).toMatch(/:one\|two\|three$/);
  expect(contents("launches")).toHaveLength(3);
  expect(on_selection).toHaveBeenLastCalledWith({ provider: "fixture", modelId: "chosen", thinkingLevel: "high" });
});

it("rejects mismatched, clamped or rejected selections before sending a prompt", async () => {
  const opts = { provider: "fixture", model_id: "limited" };
  await expect(run("no", { ...opts, model_id: "mismatch" })).rejects.toThrow("confirm the requested");
  await expect(run("no", { ...opts, thinking_level: "xhigh" })).rejects.toThrow("did not apply");
  await expect(run("no", { ...opts, thinking_level: "max" })).rejects.toThrow("not supported");
  await expect(run("no", { ...opts, model_id: "not a model" })).rejects.toThrow("not found");
  expect(before_prompt).not.toHaveBeenCalled();
  expect(commands()).not.toContain("prompt");
});

it("refuses foreign, missing and truncated sessions without sending another prompt", async () => {
  await run("one");
  const path = runner.session_file("s");
  unlinkSync(path);
  await expect(run("no", { resume: true })).rejects.toThrow("missing");
  writeFileSync(path, JSON.stringify({ type: "session", id: "s", cwd: root }));
  await expect(run("no", { resume: true })).rejects.toThrow("not bound");
  writeFileSync(path, '{"type":');
  await expect(run("no", { resume: true })).rejects.toThrow("could not validate");
  expect(contents("launches")).toHaveLength(1);
  expect(commands()).toEqual(["get_state", "prompt"]);
});

it("never treats age, previous history, reasoning or a failed tool as a result", async () => {
  for (const label of ["blank", "empty", "ignored", "no response"]) {
    expect(await run("receipt " + label)).toEqual({ status: "failed", error: "no_session_result", text: "", settled: true, result_source: null });
  }
  for (const label of ["tool", "tool result"]) {
    expect(await run("receipt " + label)).toEqual({ status: "completed", error: null, text: "", settled: true, result_source: "tool" });
  }
  expect(await run("receipt earlier")).toMatchObject({ status: "completed", text: "Not JSON, but a result." });
  expect(await run("receipt declared failure")).toMatchObject({ status: "completed", text: '{"status":"failed","ok":false}' });
  expect(await run("receipt failed")).toMatchObject({ status: "failed", text: "more", error: "model failed" });
  expect(await run("receipt aborted")).toMatchObject({ status: "interrupted", text: "partial" });
  expect(await run("provider error")).toMatchObject({ status: "failed", settled: true, error: "Synthetic provider failure" });
});

it("does not release the slot on agent_end until settlement", async () => {
  const first = run("first");
  await wait("agent-ended");
  await expect(run("busy")).rejects.toThrow("already active");
  await expect(run("busy", { session_id: "other" })).rejects.toThrow("slots are busy");
  touch("finish-first");
  await expect(first).resolves.toMatchObject({ settled: true });
});

it("keeps a settlement delivered just before EOF but never sends another prompt on the disconnected session", async () => {
  await expect(run("exit after settlement")).resolves.toMatchObject({ status: "completed", settled: true });
  await wait("idle-pipe-closed");
  if (process.platform === "win32") await windows_stdout_eof(runner["sessions"].get("s")!.child!);
  await expect(run("follow-up", { resume: true })).resolves.toMatchObject({
    status: "completed", text: expect.stringMatching(/:exit after settlement\|follow-up$/),
  });
  expect(contents("launches")).toHaveLength(2);
  expect(commands()).toEqual(["get_state", "prompt", "get_state", "prompt"]);
});

it("waits for settlement after abort ACK, sends abort once, and cancels before dispatch", async () => {
  const on_interrupt = vi.fn();
  const active = run("cancel", { operation_id: "op", on_interrupt });
  await vi.waitFor(() => expect(on_progress).toHaveBeenCalled(), { timeout: 3000 });
  expect(runner.interrupt("other")).toBe(false);
  expect(runner.interrupt("op")).toBe(true);
  expect(runner.interrupt("op")).toBe(true);
  await wait("abort-received");
  await vi.waitFor(() => expect(on_interrupt.mock.calls).toEqual([["requested"], ["acknowledged"]]));
  expect(runner.interrupt("op")).toBe(true);
  await expect(run("busy")).rejects.toThrow("already active");
  touch("finish-abort");
  await expect(active).resolves.toMatchObject({ status: "interrupted", settled: true });
  const upcoming = run("no prompt", { operation_id: "next" });
  expect(runner.interrupt("next")).toBe(true);
  await expect(upcoming).resolves.toMatchObject({ status: "interrupted", settled: false });
  expect(commands()).toEqual(["get_state", "prompt", "abort", "get_state"]);
});

function delivery() {
  return { check: vi.fn(), before_send: vi.fn(), mark: vi.fn() };
}

it.each(["setup", "prompt", "reservation", "early settlement"])(
  "does not apply a deferred Pi interrupt after %s invalidates it or to a reused session", async mode => {
    const control = delivery();
    const message = mode === "early settlement" ? mode : "late ack";
    const setup = mode === "setup";
    if (setup) touch("hold-setup");
    const active = run(message, { operation_id: "op", provider: "fixture", model_id: "chosen" });
    try {
      await wait(setup ? "setup-sent" : mode === "early settlement" ? "early-terminal" : "prompt-sent");
      expect(runner.interrupt("op", control)).toBe(true);
      expect(control.before_send).not.toHaveBeenCalled();
      const expired = () => { throw new DOMException("expired", "TimeoutError"); };
      if (mode === "reservation") control.before_send.mockImplementation(expired);
      else if (mode !== "early settlement") control.check.mockImplementation(expired);
    } finally {
      touch("release-setup");
      touch("release-ack");
    }
    await expect(active).resolves.toMatchObject({ status: "completed", settled: true });
    expect(on_selection).toHaveBeenCalledWith(expect.objectContaining({ modelId: "chosen" }));
    expect(control.before_send).toHaveBeenCalledTimes(mode === "reservation" ? 1 : 0);
    expect(control.mark).not.toHaveBeenCalled();
    await expect(run("next", { resume: true })).resolves.toMatchObject({ status: "completed" });
    expect(contents("launches")).toHaveLength(1);
    expect(commands()).not.toContain("abort");
  },
);

it.each(["delayed", "invalid ack", "late", "rejected"])(
  "attributes only the actual Pi write and the first matching %s response to its own command", async mode => {
    const first = delivery(), duplicate = delivery(), on_observation = vi.fn();
    const active = run("cancel " + mode, { operation_id: "op", on_observation });
    let result;
    try {
      if (mode === "delayed") await wait("prompt-sent");
      else await vi.waitFor(() => expect(on_progress).toHaveBeenCalled(), { timeout: 3000 });
      expect(runner.interrupt("op", first)).toBe(true);
      expect(runner.interrupt("op", duplicate)).toEqual({ alreadyRequested: true });
      if (mode === "delayed") {
        expect(first.before_send).not.toHaveBeenCalled();
        touch("release-ack");
      }
      if (mode === "invalid ack") {
        // The child can create its marker before either the write callback
        // or our read loop runs. Verify both before allowing the valid ACK.
        await vi.waitFor(() => {
          expect(on_observation).toHaveBeenCalledWith(expect.objectContaining({ method: "message_start" }));
          expect(first.mark.mock.calls).toEqual([["sent"]]);
        });
        touch("allow-valid-ack");
      }
      if (mode === "delayed" || mode === "invalid ack") {
        await wait("abort-received");
        expect(runner.interrupt("op", duplicate)).toEqual({ alreadyRequested: true });
      }
    } finally {
      touch("release-ack");
      touch("allow-valid-ack");
      touch("finish-abort");
      result = await active;
    }
    expect(result).toMatchObject({
      status: mode === "late" || mode === "rejected" ? "completed" : "interrupted", settled: true,
    });
    expect(first.before_send).toHaveBeenCalledTimes(1);
    expect(first.mark.mock.calls).toEqual([["sent"], [mode === "rejected" ? "rejected" : "acknowledged"]]);
    expect(duplicate.before_send).not.toHaveBeenCalled();
    expect(duplicate.mark).not.toHaveBeenCalled();
    expect(commands()).toEqual(["get_state", "prompt", "abort"]);
  },
);

it("records Pi handoff once even if the matching abort reply beats the stream callback", async () => {
  const control = delivery();
  const active = run("cancel gated", { operation_id: "op" });
  const release = Promise.withResolvers<void>();
  try {
    await vi.waitFor(() => expect(on_progress).toHaveBeenCalled(), { timeout: 3000 });
    const stdin = runner["sessions"].get("s")!.child!.stdin;
    const write = stdin.write.bind(stdin);
    vi.spyOn(stdin, "write").mockImplementationOnce((chunk, callback: BufferEncoding | ((error?: Error | null) => void)) => {
      if (typeof callback !== "function") throw new Error("Expected the write callback.");
      return write(chunk, error => { void release.promise.then(() => callback(error)); });
    });
    expect(runner.interrupt("op", control)).toBe(true);
    touch("finish-ack");
    await vi.waitFor(() => expect(control.mark).toHaveBeenCalledWith("acknowledged"));
    expect(control.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
  } finally {
    release.resolve();
    touch("finish-ack");
    touch("finish-abort");
    await active;
  }
  expect(control.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
});

it("accepts a fresh Pi command in place of an expired, never-dispatched intent", async () => {
  const stale = delivery(), fresh = delivery();
  const active = run("cancel delayed", { operation_id: "op" });
  try {
    await wait("prompt-sent");
    expect(runner.interrupt("op", stale)).toBe(true);
    stale.check.mockImplementation(() => { throw new DOMException("expired", "TimeoutError"); });
    expect(runner.interrupt("op", fresh)).toBe(true);
  } finally {
    touch("release-ack");
    touch("finish-abort");
  }
  await expect(active).resolves.toMatchObject({ status: "interrupted", settled: true });
  expect(stale.before_send).not.toHaveBeenCalled();
  expect(stale.mark).not.toHaveBeenCalled();
  expect(fresh.before_send).toHaveBeenCalledTimes(1);
  expect(fresh.mark.mock.calls).toEqual([["sent"], ["acknowledged"]]);
  expect(commands()).toEqual(["get_state", "prompt", "abort"]);
});

it("stops accepting aborts as soon as Pi settles, before publishing the receipt", async () => {
  const command = delivery();
  let accepted: unknown;
  touch("finish-abort");
  await expect(run("done", {
    operation_id: "op",
    on_settled() { accepted = runner.interrupt("op", command); },
  })).resolves.toMatchObject({ status: "completed" });
  expect(accepted).toBe(false);
  expect(command.before_send).not.toHaveBeenCalled();
  expect(command.mark).not.toHaveBeenCalled();
  await run("next", { resume: true });
  expect(commands()).toEqual(["get_state", "prompt", "get_state", "prompt"]);
});

it("checks handled command binding and reports extension errors without a fake settlement", async () => {
  expect(await run("handled")).toMatchObject({ status: "completed", settled: false, text: "" });
  expect(await run("handled error", { resume: true })).toMatchObject({ status: "failed", settled: false, error: "Pi extension failed: Synthetic command failure" });
  await expect(run("handled rebind", { resume: true })).rejects.toThrow("not bound");
});

it("does not reuse an unpersisted Pi process across checkouts", async () => {
  await run("handled");
  expect(existsSync(runner.session_file("s"))).toBe(false);
  await expect(run("cross-checkout", { cwd: root, resume: true })).rejects.toThrow("not bound");
  expect(commands()).toEqual(["get_state", "prompt", "get_state"]);
  expect(await run("first turn", { resume: true })).toMatchObject({ status: "completed" });
  expect(contents("launches")).toHaveLength(1);
});

it("requires a fresh idle reply before reusing a Pi session", async () => {
  await run("one");
  touch("duplicate-idle");
  await expect(run("no prompt", { resume: true })).rejects.toThrow("not bound");
  expect(commands()).toEqual(["get_state", "prompt", "get_state"]);
});

it("blocks startup and turn interactions without responding to them", async () => {
  touch("startup-approval");
  await expect(run("no prompt")).rejects.toThrow("blocked (select)");
  expect(commands()).toEqual(["get_state"]);
  unlinkSync(join(root, "startup-approval"));
  await expect(run("approval")).rejects.toThrow("blocked (confirm)");
  await expect(run("unknown interaction")).rejects.toThrow("blocked (unsupported request)");
  expect(commands()).not.toContain("extension_ui_response");
});

it("bounds JSONL, accepts long complete results and reaps a timed-out process", async () => {
  expect((await run("long result")).text).toHaveLength(200_011);
  await expect(run("cancel", { timeout: 0.1 })).rejects.toMatchObject({ name: "TimeoutError" });
  await expect(run("invalid")).rejects.toThrow("invalid or oversized");
  await expect(run("oversized")).rejects.toThrow("invalid or oversized");
  expect(contents("launches")).toHaveLength(3);
});

it("reaps the Pi process, not just its launcher, when setup cannot consume EOF", async () => {
  touch("hold-setup");
  const controller = new AbortController();
  const active = run("no prompt", { signal: controller.signal });
  // Observe early startup errors and join the child even if the setup assertion fails.
  const settled = Promise.allSettled([active]);
  try {
    await wait("setup-sent");
    const pid = Number(contents("launches")[0]);
    expect(process.kill(pid, 0)).toBe(true);
    controller.abort();
    await expect(active).rejects.toMatchObject({ name: "AbortError" });
    expect(() => process.kill(pid, 0)).toThrow();
  } finally {
    touch("release-setup");
    controller.abort();
    await settled;
  }
}, 10_000);

it("runs a fixture with a 30-day timeout instead of overflowing Node's timer", async () => {
  await expect(run("long deadline", { timeout: 2_592_000 })).resolves.toMatchObject({ status: "completed" });
});

it("rearms long deadlines until expiry and clears their timers on cancellation", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const timeout = 2_592_000;
    for (const cancel of [false, true]) {
      const abort = new AbortController();
      const ready = Promise.withResolvers<void>();
      const active = run("cancel", { timeout, signal: abort.signal, on_progress: () => ready.resolve() });
      await Promise.race([ready.promise, active]);
      vi.advanceTimersByTime(timeout * 1000 - 1);
      expect(vi.getTimerCount()).toBe(1);
      if (cancel) abort.abort();
      else vi.advanceTimersByTime(1);
      await expect(active).rejects.toMatchObject({ name: cancel ? "AbortError" : "TimeoutError" });
      expect(vi.getTimerCount()).toBe(0);
    }
  } finally {
    vi.useRealTimers();
  }
});

it("honors a worker stop and prevents prompt submission after project revalidation fails", async () => {
  const abort = new AbortController();
  const active = run("cancel", { signal: abort.signal });
  await vi.waitFor(() => expect(on_progress).toHaveBeenCalled(), { timeout: 3000 });
  abort.abort();
  await expect(active).rejects.toMatchObject({ name: "AbortError" });
  await expect(run("rebound", { before_prompt() { throw new Error("binding changed"); } })).rejects.toThrow("binding changed");
  expect(commands()).toEqual(["get_state", "prompt", "get_state"]);
});

it("reports a missing executable as a launch failure", async () => {
  runner = new PiRpcRunner(join(root, "missing"), root, { capacity: 1 });
  await expect(run("no prompt")).rejects.toMatchObject({ code: "ENOENT" });
});

it("closes while a replacement session is waiting for eviction without launching it", async () => {
  await run("one");
  const next = run("no prompt", { session_id: "another" });
  await Promise.all([runner.close(), expect(next).rejects.toMatchObject({ name: "AbortError" })]);
  expect(contents("launches")).toHaveLength(1);
});
