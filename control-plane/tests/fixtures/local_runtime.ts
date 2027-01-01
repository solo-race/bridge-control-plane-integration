#!/usr/bin/env node
// Minimal Codex/Pi child for the local CLI and Bridge smokes. Not an MCP server.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import type { Payload } from "../../src/common.js";

function under(path: string, parent: string): boolean {
  const child = relative(parent, path);
  return !isAbsolute(child) && child !== ".." && !child.startsWith(".." + sep);
}

function emit(payload: Payload) {
  process.stdout.write(JSON.stringify(payload) + "\n");
}

async function codex(workspace: string) {
  let ids = { threadId: "", turnId: "" };
  let sandbox = { type: "readOnly" };
  const { WORKER_SMOKE_QUESTION_RUN: ask, WORKER_SMOKE_STEER_RUN: steer, WORKER_SMOKE_CANCEL_RUN: cancel } = process.env;
  function item(item: Payload) { emit({ method: "item/completed", params: { ...ids, item } }); }
  function finish(text?: string) {
    if (text != null) item({ type: "agentMessage", text });
    emit({ method: "turn/completed", params: { ...ids, turn: { id: ids.turnId, status: "completed" } } });
  }
  for await (const line of createInterface({ input: process.stdin })) {
    const { method, id, params, result } = JSON.parse(line);
    const reply = (result: Payload = {}) => emit({ id, result });
    if (method === "initialize") reply({ userAgent: "fixture" });
    else if (method === "initialized") continue;
    else if (method === "thread/start") {
      assert.equal(params.cwd, workspace);
      ids = { threadId: randomUUID(), turnId: randomUUID() };
      assert(!("sandboxPolicy" in params));
      sandbox = { type: params.sandbox === "danger-full-access" ? "dangerFullAccess"
        : params.sandbox === "workspace-write" ? "workspaceWrite" : "readOnly" };
      reply({ thread: { id: ids.threadId }, sandbox, approvalPolicy: params.approvalPolicy ?? "on-request" });
    } else if (method === "thread/name/set") {
      assert.equal(params.threadId, ids.threadId);
      reply();
    } else if (method === "turn/start") {
      assert.equal(params.cwd, workspace);
      assert.equal(params.threadId, ids.threadId);
      const prompt = params.input[0].text;
      if (prompt === "stall before acceptance") continue;
      const scopedCommit = ask && prompt.includes("/" + ask + "/PROMPT.md");
      if (scopedCommit) {
        assert.deepEqual(sandbox, { type: "dangerFullAccess" });
        assert.deepEqual(params.sandboxPolicy, sandbox);
        assert.equal(params.approvalPolicy, "never");
        const task = readFileSync(join(workspace, ".chatgpt", "codex-runs", ask, "PROMPT.md"), "utf8");
        assert.match(task, /Allowed changes: \["README\.md"\]/);
        assert.match(task, /Git writes: only ordinary commits/);
      }
      reply({ turn: { id: ids.turnId } });
      if (prompt === "ask" || scopedCommit) {
        emit({ id: scopedCommit ? "commit-question" : "question", method: "item/tool/requestUserInput",
          params: { ...ids, questions: [{ id: "q", question: "Which file?" }] } });
      } else if (prompt === "approve" || (cancel && prompt.includes("/" + cancel + "/PROMPT.md"))) {
        emit({ id: "approval", method: "item/commandExecution/requestApproval", params: ids });
      } else if (prompt === "hold" || (steer && prompt.includes("/" + steer + "/PROMPT.md"))) continue;
      else if (prompt === "empty") finish();
      else if (prompt === "artifact" || prompt === "plan") {
        item(prompt === "artifact"
          ? { type: "fileChange", changes: [{ path: "output.txt" }], status: "completed" }
          : { type: "plan", id: "one", text: "Only a plan" });
        finish();
      } else finish((params.sandboxPolicy ?? sandbox).type + ": " + prompt);
    } else if (method === "turn/steer") {
      assert.equal(params.expectedTurnId, ids.turnId);
      reply(ids);
      finish(params.input[0].text);
    } else if (method === "turn/interrupt") {
      assert.equal(params.turnId, ids.turnId);
      emit({ method: "turn/completed", params: { ...ids, turn: { id: ids.turnId, status: "interrupted" } } });
      reply();
    } else if (id === "question" || id === "commit-question") {
      if (id === "commit-question") {
        assert.deepEqual(result.answers, { q: { answers: ["README.md"] } });
        // This fixture stands in for the agent, not for Git or the Runner.
        const readme = join(workspace, "README.md");
        assert.equal(readFileSync(readme, "utf8"), "# Fixture\n");
        appendFileSync(readme, "README.md\n");
        const git = (...args: string[]) => execFileSync("git", args, { cwd: workspace });
        git("add", "--", "README.md");
        git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "scoped update", "--", "README.md");
        item({ type: "commandExecution", id: "test-1", command: "node --test", status: "completed", exitCode: 0 });
      }
      finish(result.answers.q.answers[0]);
    } else if (id === "approval") finish(result.decision);
    else assert.fail("Unexpected Codex request: " + method);
  }
}

async function pi(path: string) {
  assert(!under(path, process.cwd()));
  for await (const line of createInterface({ input: process.stdin })) {
    const { type: command, id, message } = JSON.parse(line);
    const respond = (data: Payload) => emit({ type: "response", id, command, success: true, data });
    if (command === "get_state") {
      respond({ sessionFile: path, isStreaming: false, isCompacting: false, pendingMessageCount: 0 });
    } else if (command === "abort") {
      respond({});
      emit({ type: "agent_settled", aborted: true });
    } else if (command === "prompt") {
      if (message === "handled behind writer") {
        appendFileSync(join(env.XDG_STATE_HOME!, "pi-prompts"), "prompt\n");
        while (!existsSync(join(env.XDG_STATE_HOME!, "writer-ready"))) await sleep(10);
        respond({ disposition: "handled" });
        continue;
      }
      respond({ disposition: message === "handled" ? "handled" : "started" });
      if (message === "handled") continue;
      const header = { type: "session", id: basename(path, ".jsonl"), cwd: process.cwd() };
      writeFileSync(path, JSON.stringify(header) + "\n");
      const cancel = process.env.WORKER_SMOKE_CANCEL_RUN;
      if (message === "hold" || (cancel && message.includes("/" + cancel + "-pi/PROMPT.md"))) continue;
      if (message !== "empty") emit({ type: "message_end", message: {
        role: "assistant", content: [{ type: "text", text: "Pi: " + message }],
        stopReason: message === "failed" ? "error" : "stop",
      } });
      emit({ type: "agent_settled", aborted: false });
    } else assert.fail("Unexpected Pi request: " + command);
  }
}

const env = process.env;
const args = process.argv.slice(2);
const workspace = env.WORKER_SMOKE_REPO || process.cwd();
for (const key of ["GIT_DIR", "GIT_WORK_TREE", "CODEX_MCP_PERMISSION_MODE"]) assert(!(key in env));
if (env.WORKER_SMOKE_REPO) {
  assert.equal(homedir(), dirname(workspace));
  assert.equal(env.CODEX_WORKSPACE_BRIDGE_CONFIG, join(homedir(), "bridge.json"));
  if (args[0] === "app-server") {
    assert(under(env.CODEX_MCP_STATE_DB!, join(homedir(), ".local", "state", "codex-workspace", "bridge")));
  }
  assert(!("OPENAI_API_KEY" in env || "CODEX_API_KEY" in env));
} else {
  for (const key of ["CODEX_WORKSPACE_BRIDGE_CONFIG", "CODEX_PROJECTS_ROOT", "CODEX_ALLOWED_ROOTS",
    "CODEX_CONTROL_PLANE_MCP_CONFIG", "CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY", "GPT_REPO_CONFIG"]) assert(!(key in env));
  assert(under(env.CODEX_MCP_STATE_DB!, env.XDG_STATE_HOME!));
}
if (args[0] === "app-server") {
  assert.deepEqual(args, ["app-server"]);
  await codex(workspace);
} else {
  assert.deepEqual(args, ["--mode", "rpc", "--session", args[3]]);
  assert.equal(process.cwd(), workspace);
  await pi(args[3]);
}
