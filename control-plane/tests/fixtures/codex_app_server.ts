#!/usr/bin/env node
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { closeSync, existsSync } from "node:fs";
import { createInterface } from "node:readline";
import type { Payload } from "../../src/common.js";

assert.deepEqual(process.argv.slice(2), ["app-server"]);
let initialized = false;
let questionId = "";
let answers = 0;
let lastAnswer: Payload | null = null;
const errors: Payload[] = [];
let turnId = "";
let lateReceipt: (() => void) | undefined;
let lateProbe: (() => void) | undefined;
let prompt = "";
let cwd = "";
function emit(data: Payload) {
  process.stdout.write(JSON.stringify(data) + "\n");
}
function event(method: string, params: Payload = {}) {
  emit({ method, params: { threadId: "thread", turnId, ...params } });
}
function finish(text: string) {
  event("item/completed", { item: { type: "agentMessage", text } });
  event("turn/completed", { turn: { id: turnId, status: "completed" } });
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params, result, error, jsonrpc } = JSON.parse(line);
  assert.equal(jsonrpc, "2.0");
  const reply = (value: unknown = {}) => emit({ id, result: value });
  if (method === "initialize") {
    assert.equal(initialized, false);
    if (!existsSync("no-handshake")) reply({
      params, home: process.env.CODEX_HOME, database: process.env.CODEX_MCP_STATE_DB, cwd: process.cwd(),
    });
    continue;
  }
  if (method === "initialized") {
    initialized = true;
    continue;
  }
  assert(initialized);
  switch (method) {
    case "fail": emit({ id, error: { code: 400, message: "bad request" } }); break;
    case "timeout": break;
    case "exit": process.exit(2); break;
    case "drop stdout":
      // Signal pipe loss first, but deliberately keep the actual owner alive.
      process.on("SIGTERM", () => {});
      setTimeout(() => process.exit(17), 500);
      if (process.platform === "win32") process.stdout.end();
      else closeSync(1);
      break;
    case "exit after finish":
      finish("delivered before exit");
      process.stdout.write("", () => process.exit(0));
      break;
    case "run tool":
      spawn(process.execPath, ["-e", "process.exit(8)"], { stdio: "ignore" }).once("exit", exitCode => {
        event("item/completed", { item: { type: "commandExecution", exitCode } });
        reply({ exitCode });
      });
      break;
    case "large": {
      process.stdout.write("not-json\nfalse\nnull\n");
      process.stderr.write("diagnostic".repeat(20_000));
      reply({ text: "Σ".repeat(150_000) }); break;
    }
    case "thread/start":
    case "thread/resume":
    case "thread/fork": {
      assert(!("sandboxPolicy" in params));
      if (params.model === "reject-permissions") {
        emit({ id, error: { code: -32602, message: "Managed sandbox denies Full Access." } });
        break;
      }
      if (params.model === "untyped-error" || params.model === "conflicting-error") {
        emit({ id, error: { message: "CODEX_PERMISSION_DENIED",
          ...(params.model === "conflicting-error" && { code: -32602 }) },
          ...(params.model === "conflicting-error" && { result: { thread: { id: "thread" } } }) });
        break;
      }
      const type = params.sandbox === "danger-full-access" ? "dangerFullAccess"
        : params.sandbox === "read-only" ? "readOnly" : "workspaceWrite";
      const thread = { id: method === "thread/fork" ? "branch" : params.threadId ?? "thread" };
      reply({ method, params, thread, sandbox: { type }, approvalPolicy: params.approvalPolicy ?? "on-request" });
      break;
    }
    case "review/start": {
      if (params.target.instructions === "hold review receipt") {
        const receipt = { reviewThreadId: "detached", turn: { id: "review-turn", status: "completed",
          items: [{ type: "agentMessage", text: "No findings." }] } };
        lateReceipt = () => reply(receipt);
      } else if (params.target.instructions === "reject review") {
        emit({ id, error: { code: -32602, message: "invalid review target" } });
      } else reply({ method, params, turn: { id: "review" } });
      break;
    }
    case "release/receipt": lateReceipt?.(); reply(); break;
    case "finish detached review":
      emit({ method: "turn/completed", params: { threadId: "detached", turn: {
        id: "review", status: "completed", items: [{ type: "agentMessage", text: "Detached report" }],
      } } });
      reply(); break;
    case "release/probe": lateProbe?.(); reply(); break;
    case "finish": finish("late completion"); reply(); break;
    case "turn progress": event("turn/updated", { status: "inProgress", ...params }); reply(); break;
    case "progress burst": {
      const delta = { method: "item/agentMessage/delta", params: { threadId: "thread", turnId, delta: "x" } };
      process.stdout.write((JSON.stringify(delta) + "\n").repeat(6));
      finish("after burst");
      reply();
      break;
    }
    case "clear question":
      emit({ method: "serverRequest/resolved", params: { threadId: "thread", requestId: questionId, ...params } });
      reply(); break;
    case "answer count": reply({ answers, errors, lastAnswer }); break;
    case "repeat question":
      emit({ id: params.id ?? questionId, method: "item/commandExecution/requestApproval",
        params: { threadId: params.threadId ?? "thread", turnId: params.turnId ?? turnId } });
      reply(); break;
    case "confirm interrupt":
      event("turn/interrupted");
      reply(); break;
    case "turn/interrupt": {
      if (prompt === "interrupt exit") process.exit(19);
      if (prompt === "interrupt rejected") { emit({ id, error: { message: "not interruptible" } }); break; }
      if (prompt === "interrupt late ack") {
        emit({ id, error: {} }); // Malformed response must not authorize a retry.
        emit({ id, result: null });
        lateReceipt = () => {
          reply();
          emit({ id, error: { message: "duplicate contradicts first reply" } });
        };
        break;
      }
      if (prompt === "interrupt empty completion" || prompt === "interrupt tool completion") {
        if (prompt === "interrupt tool completion") {
          event("item/completed", { item: { type: "commandExecution", exitCode: 0, aggregatedOutput: "render complete" } });
        }
        emit({ method: "turn/completed", params: { ...params, turn: { id: params.turnId, status: "completed" } } });
        break;
      }
      if (prompt === "interrupt race") finish("completed before interrupt");
      if (prompt !== "interrupt ack" && prompt !== "interrupt timeout") {
        emit({ method: "turn/completed", params: { ...params, turn: { id: params.turnId, status: "interrupted" } } });
      }
      if (prompt !== "interrupt timeout" && prompt !== "interrupt lost ack") reply({ method, params });
      break;
    }
    case "turn/start": {
      turnId = "turn-" + id;
      prompt = params.input[0].text;
      cwd = params.cwd;
      const turn = { id: turnId };
      if (prompt === "hold start receipt") {
        lateReceipt = () => {
          reply({ turn });
          finish("late receipt, one turn");
        };
      } else if (prompt === "terminal receipt") {
        // No notification follows; the receipt itself settles this attempt.
        reply({ turn: { ...turn, status: "completed", items: [{ type: "agentMessage", text: "one answer" }] } });
        process.stdout.write("", () => process.exit(0));
      } else if (prompt === "contradictory receipt") {
        reply({ turnId, turn: { id: "other", status: "completed" } });
      } else if (prompt === "prior receipt") {
        reply({ turn: { id: "turn-" + (id - 1), status: "completed" } });
      } else if (prompt === "reject start") {
        emit({ id, error: { code: -32602, message: "Rejected prompt." } });
      } else if (prompt === "tool holds stdout") {
        // The app-server can die while a tool still owns its output pipe.
        spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", "inherit", "ignore"] }).unref();
        reply({ turn, params });
      } else if (prompt === "render" || prompt === "background") {
        event("item/started", { item: { id: "render", type: "commandExecution", background: prompt === "background" } });
        reply({ turn });
      } else if (prompt === "immediate") {
        // Adjacent frames can arrive together, before register_turn.
        finish("already done");
        reply({ turn, params });
      } else if (prompt.startsWith("approval:") || prompt === "ask" || prompt === "approve" || prompt === "silent approval" || prompt === "approval before start") {
        questionId = "q-" + id;
        const { method, params: details } = prompt.startsWith("approval:") ? JSON.parse(prompt.slice("approval:".length)) : {
          method: prompt === "ask" ? "item/tool/requestUserInput" : "item/commandExecution/requestApproval",
          params: { questions: [{ id: "q", isSecret: true, question: "Code?" }] },
        };
        const question = { id: questionId, method, params: { threadId: "thread", turnId, ...details } };
        if (prompt === "approval before start") {
          emit(question);
          event("turn/started");
          reply({ turn });
        } else process.stdout.write(JSON.stringify({ id, result: { turn } }) + "\n" + JSON.stringify(question) + "\n");
      } else reply({ turn, params });
      break;
    }
    case "turn/steer":
      if (params.input[0].text === "refuse steering") {
        emit({ id, error: { code: -32602, message: "Target turn is no longer steerable." } });
      } else if (params.input[0].text === "null steer error") {
        emit({ id, error: null });
      } else if (params.input[0].text === "conflicting steer reply") {
        emit({ id, result: { turnId: params.expectedTurnId }, error: { code: -32602, message: "refused" } });
      } else if (params.input[0].text === "untyped steer error") {
        emit({ id, error: { message: "refused" } });
      } else {
        reply({ turnId, params });
        finish(params.input[0].text);
      }
      break;
    case "thread/read": {
      if (!params.includeTurns) {
        reply({ thread: { id: "thread", turns: [
          { id: "snapshot", status: "completed", items: [{ type: "agentMessage", text: "restored" }] },
        ] } });
        break;
      }
      assert.deepEqual(params, { threadId: "thread", includeTurns: true });
      if (prompt === "unsupported") { emit({ id, error: { message: "not supported" } }); break; }
      const completed = { id: turnId, status: "completed", items: [{ type: "agentMessage", text: "restored answer" }] };
      const turns: Payload[] = [{ id: "other", status: "completed", items: [{ type: "agentMessage", text: "private history" }] }];
      const thread = { id: prompt === "foreign thread" ? "other" : "thread", cwd: prompt === "foreign cwd" ? "/" : cwd, turns };
      if (prompt === "late probe") {
        lateProbe = () => { turns.push(completed); reply({ thread }); reply({ thread }); };
        break;
      }
      if (prompt === "bad method") {
        emit({ method: 42, params: { threadId: "thread", turnId } });
        emit({ id: "bad-request", method: 42, params: { threadId: "thread", turnId } });
      }
      if (prompt === "out of order") event("item/started", { item: { type: "commandExecution" } });
      if (prompt === "foreign progress") event("item/started", { item: { type: "commandExecution", threadId: "other" } });
      if (["render", "background", "ask", "approve"].includes(prompt)) turns.push({ id: turnId, status: "inProgress" });
      else if (prompt === "unrecognized") turns.push({ ...completed, status: "unknownFutureState" });
      else if (prompt === "idle") turns.push({ ...completed, status: { type: "idle" } });
      else if (prompt === "probe error") turns.push({ ...completed, status: "error" });
      else if (prompt === "probe canceled") turns.push({ ...completed, status: { state: "canceled" } });
      else if (prompt === "duplicate turns") turns.push(completed, completed);
      else if (prompt === "foreign item") turns.push({ ...completed, threadId: "other" });
      else if (prompt !== "missing") turns.push(completed);
      reply({ thread });
      break;
    }
    case "custom": emit({ id: "unknown", method: "other", params: {} }); reply(); break;
    case "slow": setTimeout(() => reply({ params }), 60); break;
    case "thread/goal/clear": reply(true); break;
    case "model/list": reply([{ id: "fixture" }]); break;
    case undefined: {
      if (error) {
        assert.equal(result, undefined);
        errors.push({ id, ...error });
        break;
      }
      assert.equal(id, questionId);
      answers++;
      lastAnswer = result;
      if (prompt === "silent approval") break;
      const answer = result.answers?.q.answers[0];
      finish(answer === "hidden-value" ? "verified" : result.decision || "no match");
      break;
    }
    default: reply({ method, params });
  }
}
