#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import type { Payload } from "../../src/common.js";

const [, , ...args] = process.argv;
const path = args[3];
const root = dirname(dirname(dirname(path)));
const cwd = process.cwd();
assert.deepEqual(args, ["--mode", "rpc", "--session", path]);
assert.equal(cwd, join(root, "Project"));
let model = { provider: "fixture", id: "default" };
let thinkingLevel = "low";
let history: string[] = [];
if (existsSync(path)) {
  const [header, ...entries] = readFileSync(path, "utf8").trimEnd().split("\n");
  ({ model, thinkingLevel } = JSON.parse(header));
  history = entries;
}
appendFileSync(join(root, "launches"), process.pid + "\n");

function emit(type: string, data: Payload = {}) {
  process.stdout.write(JSON.stringify({ type, ...data }) + "\n");
}
function assistant(text: string, fields: Payload = {}) {
  emit("message_end", { message: { role: "assistant", content: [{ type: "text", text }], ...fields } });
}
function interaction(method: string) {
  emit("extension_ui_request", { id: "ui", method, title: "Allow command?" });
}
async function gate(started: string, finish: string) {
  writeFileSync(join(root, started), "");
  while (!existsSync(join(root, finish))) await delay(10);
}

if (existsSync(join(root, "startup-approval"))) interaction("select");
let boundPath = path;
let quiet = "";
let abortMode = "";
let lastIdleId: string | undefined;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, type: command, message, provider, modelId, level } = JSON.parse(line);
  appendFileSync(join(root, "commands"), line + "\n");
  const respond = (data: Payload = {}) => emit("response", { id, command, success: true, data });
  const reject = (error: string) => emit("response", { id, command, success: false, error });
  if (command === "get_state") {
    if (existsSync(join(root, "hold-setup"))) await gate("setup-sent", "release-setup");
    if (lastIdleId && existsSync(join(root, "duplicate-idle"))) {
      emit("response", { id: lastIdleId, command, success: true, data: {
        sessionFile: path, isStreaming: false, isCompacting: false, pendingMessageCount: 0,
      } });
      boundPath = "another-session";
    }
    lastIdleId = id;
    if (quiet === "timeout") continue;
    if (quiet === "late") await gate("probe-sent", "release-probe");
    if (quiet === "out-of-order") {
      emit("tool_execution_start", { toolCallId: "busy" });
      respond({ sessionFile: boundPath, isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
      continue;
    }
    if (quiet === "unsupported") {
      reject("get_state not supported during streaming");
      continue;
    }
    respond({ sessionFile: quiet === "foreign" ? "another-session" : boundPath,
      isStreaming: !!quiet && quiet !== "idle", isCompacting: quiet === "background", pendingMessageCount: 0, model, thinkingLevel });
  } else if (command === "set_model") {
    if (provider !== "fixture" || !["chosen", "limited", "mismatch"].includes(modelId)) {
      reject("Synthetic model not found");
      continue;
    }
    if (modelId !== "mismatch") model = { provider, id: modelId };
    respond({ provider, id: modelId });
  } else if (command === "set_thinking_level") {
    if (level === "max") {
      reject("Synthetic thinking level not supported");
      continue;
    }
    thinkingLevel = model.id === "limited" && level === "xhigh" ? "medium" : level;
    respond();
  } else if (command === "abort") {
    if (abortMode === "exit without ack") process.exit(23);
    if (abortMode === "invalid ack") {
      emit("response", { id: id + "-old", command, success: true });
      emit("response", { id, command: "prompt", success: true });
      emit("response", { id, command });
      emit("message_start");
      await gate("invalid-ack-sent", "allow-valid-ack");
    }
    if (abortMode === "lost ack") {
      emit("agent_settled", { aborted: true });
      await gate("settled-without-ack", "release-settlement");
      continue;
    }
    if (abortMode === "late" || abortMode === "rejected") {
      if (abortMode === "rejected") reject("No longer running");
      else { respond(); respond(); }
      assistant("won the race");
      emit("agent_settled", { aborted: false });
      emit("agent_settled", { aborted: true });
      assistant("after settlement");
      respond();
      continue;
    }
    if (abortMode === "ack only") {
      respond();
      continue;
    }
    if (abortMode === "exit") {
      respond();
      process.exit(23);
    }
    if (abortMode === "gated") await gate("abort-ready", "finish-ack");
    respond();
    await gate("abort-received", "finish-abort");
    emit("agent_end");
    emit("agent_settled", { aborted: true });
  } else if (command === "prompt") {
    if (message === "exit before ack") process.exit(17);
    if (message === "late ack" || message === "cancel delayed") await gate("prompt-sent", "release-ack");
    if (message === "early settlement") {
      assistant("original result");
      emit("agent_settled", { aborted: false });
      assistant("wrong result");
      emit("agent_settled", { aborted: true });
      await gate("early-terminal", "release-ack");
      respond({ disposition: "started" });
      continue;
    }
    if (message.startsWith("handled")) {
      interaction("setStatus");
      if (message === "handled error") emit("extension_error", { error: "Synthetic command failure" });
      if (message === "handled rebind") boundPath = "different-session.jsonl";
      respond({ disposition: "handled" });
      continue;
    }
    respond({ disposition: "started" });
    if (message === "truncated settlement") {
      await new Promise<void>(resolve => process.stdout.end('{"type":"agent_settled","aborted":', resolve));
      process.exit(0);
    }
    if (message === "invalid") {
      process.stdout.write("not JSON\n");
      break;
    }
    if (message === "oversized") {
      process.stdout.write("x".repeat(8 * 1024 * 1024 + 1));
      continue;
    }
    if (message === "approval" || message === "unknown interaction") {
      interaction(message === "approval" ? "confirm" : "futurePermission");
      continue;
    }
    emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: "fixture progress" } });
    if (message === "gated exit") {
      await gate("exit-ready", "finish-exit");
      process.exit(19);
    }
    if (message.startsWith("cancel ")) {
      abortMode = message.slice(7);
      continue;
    }
    if (message.startsWith("quiet ")) {
      quiet = message.slice(6);
      if (quiet === "tool") emit("tool_execution_start", { toolCallId: "long-render" });
      if (quiet === "idle") {
        assistant("deferred answer");
        emit("agent_end");
      }
      void gate("quiet-started", "finish-quiet").then(() => {
        if (quiet === "tool") emit("tool_execution_end", { toolCallId: "long-render", isError: false });
        if (quiet !== "idle") assistant("deferred answer");
        quiet = "";
        emit("agent_settled", { aborted: false });
      });
      continue;
    }
    if (message === "kill with inherited pipe" || message === "short tool") {
      emit("tool_execution_start", { toolCallId: "worker-tool" });
      const tool = spawn(process.execPath, ["-e", message === "short tool" ? "process.exit(0)" : "setTimeout(()=>{}, 6000)"],
        { stdio: ["ignore", "inherit", "ignore"] });
      if (message === "kill with inherited pipe") {
        tool.unref();
        process.kill(process.pid, "SIGKILL");
        continue;
      }
      await new Promise(resolve => tool.once("exit", resolve));
      emit("tool_execution_end", { toolCallId: "worker-tool", result: { content: [{ text: "ok" }] }, isError: false });
    }
    if (message === "close pipe") {
      process.stdout.end();
      await gate("pipe-closed", "exit-pi");
      process.exit(19);
    }
    if (message === "cancel") continue;
    if (message === "provider error") assistant("", { stopReason: "error", errorMessage: "Synthetic provider failure" });
    else if (message.startsWith("receipt ")) {
      switch (message) {
        case "receipt blank": assistant(" \t "); break;
        case "receipt empty": assistant("", { content: [] }); break;
        case "receipt no response": emit("message_end", { message: { role: "user", content: message } }); break;
        case "receipt ignored":
          assistant("", { content: [{ type: "thinking", thinking: "thought" }, { type: "toolCall", name: "read" }] });
          emit("tool_execution_end", { result: { content: [] }, isError: false });
          emit("tool_execution_end", { result: { content: [{ text: "Oops" }] }, isError: true });
          break;
        case "receipt earlier": assistant("Not JSON, but a result."); assistant("   "); break;
        case "receipt tests":
          emit("tool_execution_start", { toolCallId: "tool1", toolName: "bash", args: { command: "node --test private-file" } });
          emit("tool_execution_end", { toolCallId: "tool1", toolName: "bash", result: { details: { exitCode: 1 } }, isError: true });
          emit("tool_execution_start", { toolCallId: "tool2", toolName: "bash", args: { command: "pytest private-file" } });
          assistant("Reported completion");
          break;
        case "receipt tool": emit("tool_execution_end", { result: { content: [{ text: "ok" }] }, isError: false }); break;
        case "receipt tool result": emit("message_end", { message: { role: "toolResult", content: [{ type: "image", data: "ok" }] } }); break;
        case "receipt failed": assistant("partial", { stopReason: "error", errorMessage: "model failed" }); assistant("more"); break;
        case "receipt aborted": assistant("partial", { stopReason: "aborted" }); break;
        case "receipt declared failure": assistant('{"status":"failed","ok":false}'); break;
        default: throw new Error("unexpected receipt");
      }
    } else {
      let text: string | undefined;
      if (message === "edit and test") {
        interaction("notify");
        const target = "sample.cjs";
        const observed = readFileSync(target, "utf8");
        assert.equal(observed, "module.exports = 1;\n");
        writeFileSync(target, observed.replace("1", "2"));
        execFileSync(process.execPath, ["--test", "test_sample.cjs"]);
        text = "read VALUE = 1; changed VALUE = 2; focused test passed";
      } else if (message === "verify edit") {
        assert.deepEqual(history, ["edit and test"]);
        text = readFileSync("sample.cjs", "utf8").trim();
      } else if (message === "long result") text = "x".repeat(200_000) + "fixture end";
      history.push(message);
      const header = { type: "session", id: basename(path, ".jsonl"), cwd, model, thinkingLevel };
      writeFileSync(path, [JSON.stringify(header), ...history, ""].join("\n"));
      assistant(text ?? process.pid + ":" + history.join("|"), { stopReason: "stop" });
    }
    emit("agent_end", { messages: [{ role: "assistant", content: [{ text: "old output" }] }] });
    if (message === "first") await gate("agent-ended", "finish-first");
    emit("agent_settled", { aborted: false });
    if (message === "exit after settlement") {
      process.stdout.end();
      await delay(30);
      writeFileSync(join(root, "idle-pipe-closed"), "");
      continue;
    }
  } else throw new Error("unexpected command");
}
