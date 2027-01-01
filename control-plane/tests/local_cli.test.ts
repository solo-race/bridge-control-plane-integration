import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Payload } from "../src/common.js";
import { project_id_for_path } from "../src/config.js";

const root = realpathSync.native(mkdtempSync(join(tmpdir(), "plane-cli-")));
const build = join(root, "build");
const cli = join(build, "local_cli.js");
const windows = process.platform === "win32";
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  !/^(GIT_|CODEX_|GPT_REPO_|OPENAI_|WORKER_SMOKE_)/i.test(name)));
let repo: string, home: string, state: string, remote: string;
let env: NodeJS.ProcessEnv;

beforeAll(() => {
  // Exercise the real compiled entrypoint without requiring a previous build,
  // or letting this test import stale files left behind in dist.
  const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");
  execFileSync(process.execPath, [tsc, "-p", "tsconfig.build.json", "--noCheck", "--outDir", build], {
    cwd: join(import.meta.dirname, ".."), timeout: 30_000,
  });
  writeFileSync(join(build, "package.json"), '{"type":"module"}');
}, 35_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

function git(...args: string[]) {
  execFileSync("git", args, { cwd: home, env: { ...cleanEnv, HOME: home, USERPROFILE: home } });
}

beforeEach(() => {
  home = mkdtempSync(join(root, "workspace-"));
  repo = join(home, "repo with spaces");
  state = join(home, "state");
  remote = join(home, "remote");
  mkdirSync(remote);
  git("init", "-q", repo);
  const script = join(import.meta.dirname, "fixtures", "local_runtime.ts");
  const fixture = windows ? join(home, "runtime.cmd") : script;
  if (windows) writeFileSync(fixture, `@echo off\n"${process.execPath}" "${script}" %*\n`);
  env = {
    ...cleanEnv, HOME: home, USERPROFILE: home, XDG_STATE_HOME: state, CODEX_HOME: join(home, ".codex"),
    CODEX_BINARY_PATH: fixture, CODEX_MCP_PI_BINARY: fixture, CODEX_PROJECTS_ROOT: remote, CODEX_ALLOWED_ROOTS: remote,
    CODEX_MCP_STATE_DB: join(remote, "central.sqlite"), CODEX_WORKSPACE_BRIDGE_CONFIG: join(remote, "not-a-config"),
    CODEX_CONTROL_PLANE_MCP_CONFIG: join(remote, "not-a-config"), GPT_REPO_CONFIG: join(remote, "not-a-config"),
    CODEX_MCP_PERMISSION_MODE: "inherit", CODEX_MCP_EXECUTION_MODE: "inline", CODEX_MCP_ALLOW_CROSS_CONFIG_RECOVERY: "1",
    CODEX_MCP_DEFAULT_SANDBOX: "danger-full-access", GIT_DIR: remote, GIT_WORK_TREE: remote,
  };
});

interface Options { cwd?: string; stdin?: string; code?: number }

function call(args: string[], { cwd = repo, stdin = "", code = 0 }: Options = {}): Payload {
  const result = spawnSync(process.execPath, [cli, ...args], { env, cwd, input: stdin, encoding: "utf8", timeout: 20_000 });
  expect(result.error).toBeUndefined();
  expect(result.status, args + ": " + result.stdout + result.stderr).toBe(code);
  return JSON.parse(result.stdout);
}

async function poll(args: string[], matches: (payload: Payload) => boolean, foreground?: Background): Promise<Payload> {
  const deadline = performance.now() + 10_000;
  for (;;) {
    if (foreground && (foreground.child.exitCode !== null || foreground.child.signalCode !== null)) {
      const { code, stdout, stderr } = await foreground.done;
      throw new Error(`Foreground exited (${code}) while waiting for ${args[0]}: ${stderr}${stdout}`);
    }
    const payload = call(args);
    if (matches(payload)) return payload;
    if (performance.now() >= deadline) throw new Error("Did not reach requested state: " + JSON.stringify(payload));
    await sleep(50);
  }
}

interface Background {
  child: ChildProcess;
  done: Promise<{ stdout: string; stderr: string; code: number | null }>;
}
const running = new Set<Background>();
function start(...args: string[]) {
  const child = spawn(process.execPath, [cli, ...args], { cwd: repo, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "", stderr = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
  child.stderr.setEncoding("utf8").on("data", chunk => { stderr += chunk; });
  const done: Background["done"] = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", code => resolve({ stdout, stderr, code }));
  });
  const processInfo = { child, done };
  running.add(processInfo);
  return processInfo;
}

afterEach(async () => {
  for (const { child, done } of running) {
    if (child.exitCode === null && child.signalCode === null) {
      if (windows) spawnSync("taskkill", ["/pid", String(child.pid), "/t", "/f"], { timeout: 10_000 });
      else child.kill("SIGTERM");
    }
    await done;
  }
  running.clear();
  rmSync(home, { recursive: true, force: true });
});

function databasePath(): string {
  const directory = join(state, "codex-workspace");
  return join(directory, readdirSync(directory)[0], "operations.sqlite3");
}

function operation(operationId: string): Payload {
  const database = new DatabaseSync(databasePath(), { readOnly: true });
  try {
    return database.prepare(`SELECT request_json, attempt_count, lease_owner,
      (SELECT count(*) FROM codex_resource_locks l WHERE l.operation_id = o.operation_id) AS locks
      FROM codex_operations o WHERE operation_id = ?`).get(operationId)!;
  } finally { database.close(); }
}

function request(operationId: string): Payload {
  return JSON.parse(operation(operationId).request_json);
}

async function runBehindWriter(unlock: "before deadline" | "after exit"): Promise<Payload> {
  const recover = unlock === "before deadline";
  const foreground = start("run", "handled behind writer", "--runner", "pi_rpc", "--timeout", recover ? "10" : "6");
  const prompts = join(state, "pi-prompts");
  await expect.poll(() => existsSync(prompts), { timeout: 5000 }).toBe(true);
  // The writer must outlive the Pi child, or closing that child would free
  // SQLite before the CLI's final attempt to commit the observed outcome.
  const writer = new DatabaseSync(databasePath());
  try {
    writer.exec("BEGIN IMMEDIATE");
    writeFileSync(join(state, "writer-ready"), "");
    if (recover) {
      await sleep(8200);
      writer.exec("ROLLBACK");
    }
    const { stdout, stderr, code } = await foreground.done;
    expect(code, stderr + stdout).toBe(recover ? 0 : 124);
    expect(readFileSync(prompts, "utf8")).toBe("prompt\n");
    return JSON.parse(stdout);
  } finally { writer.close(); }
}

describe("worktree-bound local delegation", { timeout: 30_000 }, () => {
  it("offers help without touching the current directory or loading remote config", () => {
    for (const args of [["--help"], ["run", "-h"], ["worker", "--help"]]) {
      const result = execFileSync(process.execPath, [cli, ...args], { env, cwd: remote, encoding: "utf8" });
      expect(result).toContain("gpt-repo delegate");
      if (args[0] === "run") expect(result).toContain("not sandboxed by Codex");
    }
    expect(readdirSync(remote)).toEqual([]);
  });

  it("runs from a subdirectory without inheriting ambient registry, root, Git or permission settings", () => {
    const nested = join(repo, "nested");
    mkdirSync(nested);
    writeFileSync(join(nested, "projects.json"), "not a registry");
    const receipt = call(["run", "-", "--timeout", "10"], { cwd: nested, stdin: "plain response 🦆" });
    expect(receipt).toMatchObject({
      ok: true, status: "completed", result: "readOnly: plain response 🦆", projectId: project_id_for_path(repo),
      sessionResult: { source: "assistant", produced: true }, runner: "codex_app_server",
      executionObservation: { state: "terminal" }, reconciliationState: { trustedTerminal: true },
      interruptState: null, executionEvidence: null,
      runtimePolicy: { source: "configured", requestedSandbox: null, effectiveSandbox: "read-only", appliedSandbox: "read-only" },
    });
    const { operationId } = receipt;
    expect(call(["status", operationId])).toEqual(receipt);
    expect(call(["wait", operationId])).toEqual(receipt);
    expect(call(["list"])).toEqual({ ok: true, operations: [{
      operationId, operationType: "start_chat", status: "completed", createdAt: receipt.createdAt,
    }] });
    expect(readdirSync(remote)).toEqual([]);
    expect(readdirSync(repo).sort()).toEqual([".git", "nested"]);
    const other = join(home, "other", "repo with spaces");
    git("init", "-q", other);
    expect(call(["list"], { cwd: other }).operations).toEqual([]);
    for (const action of ["status", "cancel", "wait", "pending"]) {
      expect(call([action, operationId], { cwd: other, code: 2 }).ok).toBe(false);
    }
  });

  it("keeps a queue through branch changes but not through Git directory or linked-worktree replacement", () => {
    const { operationId } = call(["submit", "from checkout A", "--sandbox", "workspace-write"]);
    git("-C", repo, "-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "--allow-empty", "-qm", "fixture");
    git("-C", repo, "checkout", "-q", "-b", "new-branch");
    expect(call(["status", operationId]).status).toBe("queued");
    const linked = join(home, "linked");
    git("-C", repo, "worktree", "add", "--detach", "-q", linked);
    expect(call(["list"], { cwd: linked }).operations).toEqual([]);
    const task = call(["submit", "linked", "--runner", "pi_rpc"], { cwd: linked });
    renameSync(linked, join(home, "old-linked"));
    git("init", "-q", linked);
    expect(call(["list"], { cwd: linked }).operations).toEqual([]);
    expect(call(["wait", task.operationId], { cwd: linked, code: 2 }).ok).toBe(false);
    renameSync(join(repo, ".git"), join(home, "previous-git"));
    git("init", "-q", repo);
    expect(call(["list"]).operations).toEqual([]);
    expect(call(["status", operationId], { code: 2 }).ok).toBe(false);
  });

  it("preserves explicit Codex permissions, model selection, and long foreground deadlines", () => {
    const run = call(["run", "explicit", "--sandbox", "danger-full-access", "--timeout", "10800",
      "--model", "test-model", "--reasoning-effort", "high"]);
    expect(run.result).toBe("dangerFullAccess: explicit");
    expect(run.runtimePolicy).toMatchObject({
      requestedSandbox: "danger-full-access", effectiveSandbox: "danger-full-access", appliedSandbox: "danger-full-access",
      appliedSource: "thread/start", appliedApprovalPolicy: "on-request",
    });
    expect(request(run.operationId)).toMatchObject({ model: "test-model", reasoning_effort: "high" });
    expect(call(["wait", run.operationId, "--timeout", "10800"])).toEqual(run);
  });

  it("passes Pi execution deadlines and selection separately from wait deadlines", () => {
    const run = call(["run", "no JSON", "--runner", "pi_rpc", "--timeout", "10800"]);
    expect(run).toMatchObject({
      status: "completed", runner: "pi_rpc", result: "Pi: no JSON", sessionResult: { source: "assistant", produced: true },
    });
    expect(request(run.operationId).timeout_seconds).toBe(10800);
    expect(call(["status", run.operationId])).toEqual(run);
    const task = call(["submit", "--runner=pi_rpc", "--provider", "fixture", "--model-id", "model", "--thinking-level",
      "low", "--timeout", "10800", "deferred"]);
    expect(request(task.operationId)).toMatchObject({
      provider: "fixture", model_id: "model", thinking_level: "low", timeout_seconds: 10800,
    });
    expect(readdirSync(remote)).toEqual([]);
  });

  it("uses settlement evidence instead of report wording, including plans, artifacts and command-only Pi prompts", () => {
    for (const [source, result] of [["plan", "Only a plan"], ["artifact", null]] as const) {
      const receipt = call(["run", source, "--timeout", "5"]);
      expect(receipt).toMatchObject({ sessionResult: { source, produced: true }, result });
      if (source === "artifact") {
        expect(receipt.executionEvidence).toMatchObject({ actions: [{ kind: "write", outcome: "succeeded" }] });
        expect(call(["status", receipt.operationId]).executionEvidence).toEqual(receipt.executionEvidence);
      }
    }
    for (const runner of ["codex_app_server", "pi_rpc"]) {
      expect(call(["run", "empty", "--runner", runner, "--timeout", "5"], { code: 1 })).toMatchObject({
        ok: false, lastError: "no_session_result", sessionResult: { produced: false },
      });
    }
    expect(call(["run", "failed", "--runner", "pi_rpc", "--timeout", "5"], { code: 1 })).toMatchObject({
      status: "failed", sessionResult: { produced: true },
    });
    expect(call(["run", "handled", "--runner", "pi_rpc", "--timeout", "5"])).toMatchObject({
      promptDisposition: "handled", sessionResult: null,
    });
  });

  it("settles the foreground Pi result when a writer outlasts the receipt deadline", async () => {
    const queued = call(["submit", "later", "--runner", "pi_rpc"]);
    const task = await runBehindWriter("before deadline");
    expect(task).toMatchObject({ status: "completed", promptDisposition: "handled", result: null });
    expect(call(["status", task.operationId])).toMatchObject({ status: "completed", promptDisposition: "handled" });
    expect(call(["status", queued.operationId]).status).toBe("queued");
    expect(operation(task.operationId)).toMatchObject({ attempt_count: 1, lease_owner: null, locks: 0 });
    expect(operation(queued.operationId)).toMatchObject({ attempt_count: 0, lease_owner: null, locks: 0 });
  });

  it("keeps the operation id and deadline when the writer outlasts foreground Pi", async () => {
    const task = await runBehindWriter("after exit");
    expect(task).toMatchObject({
      ok: false, operationId: expect.any(String), status: "starting_turn", runner: "pi_rpc",
      error: { code: "CODEX_TIMEOUT", details: { operationId: task.operationId } },
    });
    expect(operation(task.operationId)).toMatchObject({ attempt_count: 1, lease_owner: expect.any(String), locks: 1 });
  });

  it("does not launch on submit/wait, or drain unrelated work during foreground execution", () => {
    const { operationId, status } = call(["submit", "later"]);
    expect(status).toBe("queued");
    expect(call(["wait", operationId, "--timeout", "1"], { code: 124 })).toMatchObject({
      ok: false, status: "queued", error: { code: "CODEX_TIMEOUT", details: { operationId } },
    });
    expect(call(["run", "now", "--sandbox", "workspace-write"]).result).toBe("workspaceWrite: now");
    expect(call(["status", operationId]).status).toBe("queued");
    expect(call(["pending", operationId]).interactions).toEqual([]);
    expect(call(["list", "--limit=1"]).operations).toHaveLength(1);
    expect(call(["cancel", operationId])).toMatchObject({ interrupted: true, status: "interrupted" });
    expect(call(["wait", operationId], { code: 1 }).ok).toBe(false);
    expect(call(["cancel", operationId], { code: 2 }).ok).toBe(false);
    const pi = call(["submit", "--runner", "pi_rpc", "later"]);
    expect(call(["cancel", pi.operationId])).toMatchObject({ interrupted: true, status: "interrupted", runner: "pi_rpc" });
  });

  it("dispatches only its own steering messages during foreground execution", async () => {
    const waiting = call(["submit", "unrelated"]);
    const foreground = start("run", "hold", "--timeout", "15");
    const list = await poll(["list"], state => state.operations.some((op: Payload) => op.status === "running"));
    const active = list.operations.find((op: Payload) => op.status === "running");
    expect(call(["steer", active.operationId, "foreground adjustment"]).operationType).toBe("steer_turn");
    const { stdout, stderr, code } = await foreground.done;
    expect(code, stderr + stdout).toBe(0);
    expect(JSON.parse(stdout).result).toBe("foreground adjustment");
    expect(call(["status", waiting.operationId]).status).toBe("queued");
  });

  it("opens the foreground and pending reader through a competing migration without replaying the task", async () => {
    call(["list"]);
    const writer = new DatabaseSync(databasePath());
    try {
      writer.exec("DROP INDEX idx_codex_workers_status; BEGIN IMMEDIATE");
      const foreground = start("run", "now", "--timeout", "5");
      const reader = start("pending");
      const executor = join(dirname(databasePath()), "executor.sqlite3");
      await expect.poll(() => existsSync(executor), { timeout: 5000 }).toBe(true);
      // Hold through the first native lock budget, not through dispatch.
      await sleep(600);
      writer.exec("ROLLBACK");
      const [run, pending] = await Promise.all([foreground.done, reader.done]);
      expect(run.code, run.stdout + run.stderr).toBe(0);
      expect(pending.code, pending.stdout + pending.stderr).toBe(0);
      expect(JSON.parse(pending.stdout).interactions).toEqual([]);
      expect(writer.prepare("SELECT status, attempt_count FROM codex_operations").all())
        .toEqual([{ status: "completed", attempt_count: 1 }]);
    } finally { writer.close(); }
  });

  it("reports bounded startup contention without dispatch or a false empty pending list", () => {
    call(["list"]);
    const writer = new DatabaseSync(databasePath());
    try {
      writer.exec("DROP INDEX idx_codex_workers_status; BEGIN IMMEDIATE");
      for (const args of [["pending"], ["run", "never submitted"]]) {
        const result = call(args, { code: 1 });
        expect(result).toMatchObject({ ok: false, error: {
          code: "CODEX_STATE_BUSY", retryable: true, details: {
            category: "sqlite_busy", lockWaitMs: expect.any(Number), retryCount: expect.any(Number),
            startupRetries: expect.any(Number), startupMs: expect.any(Number),
          },
        } });
        expect(result.error.details.startupRetries).toBeGreaterThan(0);
        expect(result.error.details.startupMs).toBeLessThan(2500);
        expect(result).not.toHaveProperty("interactions");
      }
      expect(writer.prepare("SELECT * FROM codex_operations").all()).toEqual([]);
    } finally { writer.close(); }
  });

  it.each(["ask", "approve"])("validates %s replies before forwarding them to the foreground executor", async prompt => {
    const foreground = start("run", prompt, "--timeout", "15");
    const pending = await poll(["pending"], state => state.interactions.length > 0, foreground);
    const id = pending.interactions[0].interactionId;
    const task = call(["list"]).operations[0];
    expect(call(["pending", task.operationId]).interactions[0].interactionId).toBe(id);
    for (const answer of ['{"interaction_id":"other"}', "no JSON", "{}", "null"]) {
      expect(call(["reply", id, answer], { code: 2 }).error.code).toBe("INVALID_ARGUMENT");
    }
    const answer = prompt === "ask" ? { answers: { q: ["work.txt"] } } : { decision: "decline" };
    expect(call(["reply", id, "-"], { stdin: JSON.stringify(answer) })).toMatchObject({
      answered: true, interactionId: id, status: "completed",
    });
    const { stdout, stderr, code } = await foreground.done;
    expect(code, stderr + stdout).toBe(0);
    expect(JSON.parse(stdout).result).toBe(prompt === "ask" ? "work.txt" : "decline");
    expect(call(["reply", id, JSON.stringify(answer)], { code: 2 }).ok).toBe(false);
  });

  it("serves steering and cancellation while excluding a second executor", async () => {
    const queued = call(["submit", "hold"]);
    start("worker");
    await poll(["status", queued.operationId], state => !!state.turnId);
    for (const args of [["run", "busy"], ["worker"]]) {
      expect(call(args, { code: 1 }).error.code).toBe("CODEX_STATE_BUSY");
    }
    expect(call(["steer", queued.operationId, "-"], { stdin: "adjust" }).operationType).toBe("steer_turn");
    expect(call(["wait", queued.operationId, "--timeout", "10"]).result).toBe("adjust");
    const active = call(["submit", "hold"]);
    await poll(["status", active.operationId], state => !!state.turnId);
    expect(call(["cancel", active.operationId]).interrupted).toBe(true);
    expect(call(["wait", active.operationId, "--timeout", "5"], { code: 1 })).toMatchObject({
      status: "interrupted", executionObservation: { state: "terminal" },
      reconciliationState: { trustedTerminal: true }, interruptState: { confirmedAt: expect.any(String) },
    });
  });

  it("forwards cancellation but rejects steering for a live Pi turn", async () => {
    const foreground = start("run", "hold", "--runner", "pi_rpc", "--timeout", "15");
    const list = await poll(["list"], state => state.operations[0]?.status === "running");
    const id = list.operations[0].operationId;
    expect(call(["steer", id, "adjust"], { code: 2 }).ok).toBe(false);
    expect(call(["cancel", id])).toMatchObject({ interrupted: true, status: "interrupted" });
    const { stdout, stderr, code } = await foreground.done;
    expect(code, stderr + stdout).toBe(1);
    expect(JSON.parse(stdout).status).toBe("interrupted");
  });

  it("only reports confirmed foreground interruptions and never replays stalled startup", () => {
    for (const [prompt, status] of [["stall before acceptance", "unknown_after_app_server_exit"], ["hold", "interrupted"]]) {
      const result = call(["run", prompt, "--timeout", "1"], { code: 124 });
      expect(result).toMatchObject({ ok: false, status, error: { code: "CODEX_TIMEOUT" } });
      expect(call(["status", result.operationId])).toMatchObject({ status, executionObservation: status === "interrupted"
        ? { state: "terminal" } : { state: "unknown", process: { state: "exited" } } });
    }
  });

  it.skipIf(windows).each([["SIGTERM", 143], ["SIGINT", 130]] as const)(
    "settles the foreground operation and releases ownership on %s", async (signal, expected) => {
      const foreground = start("run", "hold");
      const list = await poll(["list"], state => state.operations[0]?.status === "running");
      foreground.child.kill(signal);
      const { code, stdout } = await foreground.done;
      expect(code).toBe(expected);
      expect(stdout).toBe("");
      expect(call(["status", list.operations[0].operationId]).status).toBe("interrupted");
      expect(call(["run", "after"]).status).toBe("completed");
    },
  );

  it.skipIf(windows)("stops the worker when its Git checkout is replaced and leaves queued work untouched", async () => {
    const active = call(["submit", "hold", "--sandbox", "workspace-write"]);
    const worker = start("worker");
    await poll(["status", active.operationId], state => !!state.turnId);
    const queued = call(["submit", "queued in checkout A", "--sandbox", "workspace-write"]);
    expect(call(["status", queued.operationId]).status).toBe("queued");
    const old = join(home, "old");
    renameSync(repo, old);
    git("init", "-q", repo);
    const { code, stdout, stderr } = await worker.done;
    expect(code, stderr + stdout).toBe(1);
    expect(JSON.parse(stdout).error.message).toContain("worktree changed");
    expect(call(["list"]).operations).toEqual([]);
    expect(call(["status", queued.operationId], { code: 2 }).ok).toBe(false);
    renameSync(repo, join(home, "replacement"));
    renameSync(old, repo);
    expect(call(["status", queued.operationId]).status).toBe("queued");
  });

  it("rejects malformed or foreign inputs before queueing", () => {
    for (const args of [
      [], ["submit", " "], ["run", "--cwd", remote], ["run", "--runner", "unknown"],
      ["submit", "--runner", "pi_rpc", "--sandbox", "workspace-write", "no"],
      ["submit", "--runner", "pi_rpc", "--provider", "no-model", "no"],
      ["submit", "no", "--timeout", "10"], ["run", "no", "--timeout", "-1"], ["submit", "--model-id", "not-Codex", "no"],
      ["reply", "missing", "[1]"], ["list", "--limit", "1000"], ["status"], ["wait", "a", "--timeout", "0"],
      ["run", "prompt", "--sand", "workspace-write"], ["run", "no", "--sandbox", "invalid"], ["list", "--limit", "1.5"],
      ["submit", "first", "second"], ["steer"], ["worker", "--observe"], ["toString"],
    ]) expect(call(args, { code: 2 }).error.code).toBe("INVALID_ARGUMENT");
    expect(call(["run", "no repo"], { cwd: remote, code: 2 }).ok).toBe(false);
    expect(call(["submit", "-"], { stdin: "🦆".repeat(200_001), code: 2 }).ok).toBe(false);
    expect(call(["list"]).operations).toEqual([]);
  });

  it("accepts exactly 200,000 Unicode code points over stdin, not just 200,000 bytes", () => {
    const prompt = "🦆".repeat(200_000);
    const task = call(["submit"], { stdin: prompt });
    expect(request(task.operationId).message).toBe(prompt);
  });
});
