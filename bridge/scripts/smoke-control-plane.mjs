import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { clearTimeout, setTimeout } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, URL } from "node:url";
import { planeBinary } from "../src/cli/plane-path.ts";
import { CodexControlPlaneAdapter } from "../src/runner/codex-control-plane-adapter.ts";
import { DelegationConsumer } from "../src/runner/delegation-consumer.ts";
import { resolveRunnerStartup } from "../src/runner/runner-config.ts";

const executablePath = planeBinary("codex-control-plane-mcp", {});
const cli = fileURLToPath(new URL("../dist/cli/connect-gpt.js", import.meta.url));
const fixture = fileURLToPath(new URL("../../control-plane/tests/fixtures/local_runtime.ts", import.meta.url));
const home = await realpath(await mkdtemp(join(tmpdir(), "codex-contract-")));
const windows = process.platform === "win32";
const runtime = windows ? join(home, "runtime.cmd") : fixture;
const configPath = join(home, "bridge.json");
const workerCwd = join(home, "worker");
const questionRun = "2026-12-16T120001Z-contract-question";
const steerRun = "2026-12-16T120002Z-contract-steer";
const cancelRun = "2026-12-16T120003Z-contract-cancel";
const repos = ["approved", "exposed-only"].map(repo_id => ({
  repo_id, display_name: repo_id, root: join(home, repo_id), allow_non_git: true,
  writes: { enabled: true, allowed_globs: ["README.md", ".chatgpt/codex-runs/**"] },
  ...(repo_id === "approved" && { operations: { enabled: true, git_stage_enabled: true, git_commit_enabled: true } })
}));

try {
  // No real credentials, runtime, config or state. Exercise the implicit
  // per-config DB with the MCP client and worker in different directories.
  for (const key of Object.keys(process.env)) {
    if (key.startsWith("CODEX_") || key.startsWith("PI_")) delete process.env[key];
  }
  const environment = {
    PATH: dirname(process.execPath) + delimiter + process.env.PATH,
    ...(windows ? { SYSTEMROOT: process.env.SYSTEMROOT, COMSPEC: process.env.COMSPEC } : {}),
    HOME: home, USERPROFILE: home, TMPDIR: home, TEMP: home, TMP: home,
    CODEX_CONTROL_PLANE_MCP_LOG: join(home, "server.log"),
    // Even a broader standalone allowlist must not expand Bridge's runner grant.
    CODEX_ALLOWED_ROOTS: home,
    CODEX_BINARY_PATH: runtime, CODEX_MCP_PI_BINARY: runtime
  };
  Object.assign(process.env, environment, { CODEX_WORKSPACE_BRIDGE_CONFIG: configPath });
  await mkdir(workerCwd);
  await mkdir(join(home, ".codex"));
  if (windows) await writeFile(runtime, `@echo off\r\n"${process.execPath}" "${fixture}" %*\r\n`);
  // Passive preflight only checks for this file's existence.
  await writeFile(join(home, ".codex", "auth.json"), "{}");
  for (const repo of repos) await mkdir(repo.root);
  await writeFile(configPath, JSON.stringify({
    repos,
    delegation_runner: {
      enabled: true, repos: ["approved"], control_plane: { executable: executablePath }
    }
  }));

  const startup = await resolveRunnerStartup({ configPath });
  assert.equal(startup.enabled, true);
  assert.deepEqual(startup.settings.repoIds, ["approved"]);
  assert.deepEqual(startup.registry.list().map(repo => repo.repo_id), ["approved", "exposed-only"]);
  await verifyPermissionPreflight();
  const queued = [];
  for (const [runner, label] of [["codex_app_server", "codex"], ["pi_rpc", "pi"]]) {
    const runId = `2026-12-16T120000Z-contract-${label}`;
    for (const { repo_id: repoId, root } of startup.registry.list()) {
      const adapter = new CodexControlPlaneAdapter({ executablePath, runner, repository: { repoId, root } });
      try {
        await adapter.connect();
        if (repoId === "exposed-only") {
          // A Bridge write grant alone never grants remote execution.
          await assert.rejects(adapter.preflight(), rejectedByPolicy);
          await assert.rejects(adapter.submit(runId), rejectedByPolicy);
          if (runner === "pi_rpc") {
            await assert.rejects(adapter.submit(runId, { piProjectId: "approved" }), rejectedByPolicy);
          }
          continue;
        }
        const health = await adapter.health();
        assert.notEqual(health.overallStatus, "broken");
        const preflight = await adapter.preflight();
        assert.equal(preflight.ok, true);
        assert.equal(preflight.projectId, repoId);
        assert.deepEqual(await adapter.workerAdmission(3000), { ready: false, reason: "no_live_worker" });
        await assert.rejects(adapter.submit(runId, { workerAdmission: "require_compatible" }),
          error => error.diagnostics?.category === "worker_admission" && error.diagnostics.worker_reason === "no_live_worker");
        await assert.rejects(adapter.submit(runId, { workerAdmission: "existing_only" }),
          error => error.diagnostics?.upstream_code === "CODEX_SUBMISSION_UNCONFIRMED");
        // Explicitly exercise the lower-level offline queue, not Runner admission.
        const operation = await adapter.submit(runId);
        assert.equal(operation.status, "queued");
        assert.equal(operation.projectId, repoId);
        if (runner === "pi_rpc") {
          // Pi receives cwd only: the server must attest the exact approved root.
          assert.equal(operation.acceptedCwdSha256, createHash("sha256").update(root).digest("hex"));
        }
        await adapter.close();
        await adapter.connect();
        const status = await adapter.getStatus(operation.operationId);
        assert.equal(status.status, "queued");
        assert.equal(status.clientRequestId, operation.clientRequestId);
        assert.equal((await adapter.submit(runId)).operationId, operation.operationId);
        assert.equal((await adapter.submit(runId, { workerAdmission: "existing_only" })).operationId, operation.operationId);
        queued.push({ adapter, operation });
        process.stdout.write(`Verified MCP contract ${health.contractVersion}, ${health.serverName} ${health.serverVersion}: ${runner} preflight and durable submission.\n`);
      } finally {
        await adapter.close();
      }
    }
  }
  const configId = createHash("sha256").update(windows ? configPath.toLowerCase() : configPath).digest("hex");
  const db = join(home, ".local", "state", "codex-workspace", "bridge", configId, "operations.sqlite3");
  assert.ok((await stat(db)).isFile());
  assert.equal(queued.length, 2);
  await verifyWorker(queued, environment);
  await verifyWorker([], { ...environment, CODEX_MCP_STATE_DB: join(dirname(db), "service.sqlite3") });
} finally {
  await rm(home, { recursive: true, force: true, maxRetries: windows ? 5 : 0 });
}

function rejectedByPolicy(error) {
  return ["CODEX_PROJECT_NOT_FOUND", "INVALID_ARGUMENT"].includes(error.diagnostics?.upstream_code);
}

// Implicit configured defaults (read-only / on-request) are both disallowed.
// Exercise real Plane validation without scheduling work on the shared worker.
async function verifyPermissionPreflight() {
  const adapter = new CodexControlPlaneAdapter({
    executablePath, runner: "codex_app_server", repository: { repoId: "approved", root: repos[0].root },
    routing: {
      CODEX_WORKSPACE_BRIDGE_CONFIG: configPath, CODEX_MCP_STATE_DB: join(home, "permissions.sqlite3"),
      CODEX_MCP_PERMISSION_MODE: "configured", CODEX_MCP_ALLOWED_SANDBOXES: "workspace-write",
      CODEX_MCP_ALLOWED_APPROVAL_POLICIES: "never"
    }
  });
  const denied = field => error => error.diagnostics?.upstream_code === "CODEX_PERMISSION_DENIED"
    && error.diagnostics.field === field && !error.retryable;
  const request = { sandbox: "workspace-write", approval_policy: "never" };
  const runId = "2026-12-16T120000Z-contract-permission";
  try {
    await adapter.connect();
    await assert.rejects(adapter.preflight(), denied("sandbox"));
    await assert.rejects(adapter.preflight({ sandbox: request.sandbox }), denied("approval_policy"));
    await assert.rejects(adapter.submit(runId), denied("sandbox"));
    assert.equal((await adapter.preflight(request)).ok, true);
    const queued = await adapter.submit(runId, request);
    assert.equal(queued.status, "queued");
    assert.equal(queued.runtimePolicy.effectiveSandbox, request.sandbox);
    assert.equal(queued.runtimePolicy.effectiveApprovalPolicy, request.approval_policy);
    assert.equal(queued.runtimePolicy.appliedSandbox, null);
    assert.equal(queued.runtimePolicy.appliedApprovalPolicy, null);
    process.stdout.write("Verified explicit permission overrides and definitive preflight/submit denials.\n");
  } finally {
    await adapter.close();
  }
}

async function verifyWorker(queued, environment) {
  // The CLI must resolve --config itself, without inheriting the MCP client's
  // CODEX_WORKSPACE_BRIDGE_CONFIG or a CODEX_MCP_STATE_DB override.
  const worker = spawn(process.execPath, [cli, "plane", "worker", "--config", "../bridge.json", "--interval-seconds", "0.25"], {
    cwd: workerCwd, detached: !windows, stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...environment, WORKER_SMOKE_REPO: repos[0].root, WORKER_SMOKE_QUESTION_RUN: questionRun,
      WORKER_SMOKE_STEER_RUN: steerRun, WORKER_SMOKE_CANCEL_RUN: cancelRun
    }
  });
  await once(worker, "spawn");
  const closed = once(worker, "close");
  let stderr = "";
  worker.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-4000); });
  try {
    if (!queued.length) {
      await verifySteering(environment);
      return;
    }
    const workers = new Set();
    for (const { adapter, operation } of queued) {
      try {
        await adapter.connect();
        const deadline = Date.now() + 30_000;
        let status;
        do {
          assert.equal(worker.exitCode ?? worker.signalCode, null, "worker exited before settlement");
          status = await adapter.getStatus(operation.operationId);
          assert.notEqual(status.queueState?.queuedReason, "config_fingerprint_mismatch");
          if (!status.pollRecommended || status.status === "completed") break;
          await delay(200);
        } while (Date.now() < deadline);
        assert.equal(status.status, "completed", JSON.stringify(status));
        assert.equal((await adapter.workerAdmission(3000)).ready, true);
        assert.equal(status.clientRequestId, operation.clientRequestId);
        assert.equal(status.projectId, "approved");
        assert.ok(status.threadId && status.turnId && status.queueState?.workerId);
        workers.add(status.queueState.workerId);
      } finally {
        await adapter.close();
      }
    }
    assert.equal(workers.size, 1, "both tasks must be delivered by the same central worker");
    for (const { routing, reason } of [
      { routing: { CODEX_MCP_PERMISSION_MODE: "configured" }, reason: "config_fingerprint_mismatch" },
      { routing: { CODEX_MCP_STATE_DB: join(home, "empty.sqlite3") }, reason: "no_live_worker" }
    ]) {
      const other = new CodexControlPlaneAdapter({
        executablePath, runner: "codex_app_server", repository: { repoId: "approved", root: repos[0].root },
        routing: { CODEX_WORKSPACE_BRIDGE_CONFIG: configPath, ...routing }
      });
      try {
        await other.connect();
        assert.deepEqual(await other.workerAdmission(3000), { ready: false, reason });
        if (reason === "config_fingerprint_mismatch") {
          const status = await other.getStatus(queued[0].operation.operationId);
          assert.equal(status.configRecoveryState?.state, "mismatch");
          assert.equal(status.queueState.workerCompatibility.compatibleWorkerAvailable, true);
        } else {
          await assert.rejects(other.submit("2026-12-16T120000Z-contract-codex", { workerAdmission: "existing_only" }),
            error => error.diagnostics?.upstream_code === "CODEX_SUBMISSION_UNCONFIRMED");
        }
      } finally {
        await other.close();
      }
    }
    process.stdout.write("Verified central worker delivery for Codex and Pi with the shared default database.\n");
    await verifyQuestionRoundTrip(environment);
  } catch (error) {
    process.stderr.write(stderr);
    throw error;
  } finally {
    if (windows) {
      // Windows signals stop the CLI alone, not its worker child.
      if (worker.exitCode === null && worker.signalCode === null) {
        const taskkill = join(process.env.SystemRoot, "System32", "taskkill.exe");
        execFileSync(taskkill, ["/pid", String(worker.pid), "/t", "/f"], {
          stdio: "ignore", timeout: 10_000, windowsHide: true
        });
      }
      await closed;
    } else {
      // Let the worker shut down the runtimes. Bound the wait even on a failed test.
      worker.kill("SIGINT");
      const kill = setTimeout(() => process.kill(-worker.pid, "SIGKILL"), 10_000);
      try {
        const [code] = await closed;
        assert.ok(code === 0 || code === 130, `worker exit ${code}: ${stderr}`);
        assert.doesNotMatch(stderr, /Uncaught|UnhandledPromiseRejection|^Error:/m);
      } finally {
        clearTimeout(kill);
      }
    }
  }
}

async function verifySteering(environment) {
  const { repo_id, root } = repos[0];
  const ref = { repo_id, run_id: steerRun };
  const selection = { repoId: repo_id, runId: steerRun };
  // A separately launched Bridge has the same config, not the systemd
  // worker/runner EnvironmentFile. Only the runner has the DB override.
  const clientEnv = { ...environment };
  delete clientEnv.CODEX_MCP_STATE_DB;
  const invoke = (name, payload) => {
    const result = spawnSync(process.execPath, [cli, "tools", "invoke", name, "--config", configPath], {
      cwd: home, env: clientEnv, input: JSON.stringify(payload), encoding: "utf8", timeout: 45_000
    });
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout).structuredContent;
  };
  invoke("repo_write_codex_task", {
    ...ref, prompt: "Wait for the next message.", authorization_scope: ["README.md"],
    runner: { mode: "queued", requested_runner: "codex_app_server" }
  });
  process.env.CODEX_MCP_STATE_DB = environment.CODEX_MCP_STATE_DB;
  delete process.env.CODEX_WORKSPACE_BRIDGE_CONFIG;
  const { registry, settings } = await resolveRunnerStartup({ configPath });
  // Neither provider may re-select an ambient DB after resolving --config.
  process.env.CODEX_WORKSPACE_BRIDGE_CONFIG = configPath;
  delete process.env.CODEX_MCP_STATE_DB;
  const consumer = new DelegationConsumer({ registry, controlPlane: settings.controlPlane });
  try {
    await consumer.claim(selection);
    const submitted = await consumer.submitClaimed(selection);
    const deadline = Date.now() + 30_000;
    let observed = submitted;
    while (observed.operation.status !== "running" && Date.now() < deadline) {
      await delay(300);
      observed = await consumer.reconcileSubmission(selection);
    }
    assert.equal(invoke("repo_agent_runs", ref).run.control_plane_status, "running");
    const receipt = invoke("repo_steer_codex_turn", { ...ref, message: "Finish now." });
    assert.notEqual(receipt.operationId, submitted.operation.operationId);
    const adapter = new CodexControlPlaneAdapter({
      executablePath, runner: "codex_app_server", repository: { repoId: repo_id, root }, routing: settings.controlPlane.routing
    });
    try {
      await adapter.connect();
      let steer;
      do {
        steer = await adapter.getStatus(receipt.operationId);
        if (steer.steerState?.accepted) break;
        await delay(200);
      } while (Date.now() < deadline);
      assert.equal(steer.steerState?.accepted, true, JSON.stringify(steer));
      assert.equal(steer.steerState.targetTurnId, observed.operation.turnId);
      const selected = invoke("repo_agent_operation", { ...ref, operation_id: receipt.operationId });
      assert.equal(selected.operation_id, submitted.operation.operationId);
      assert.equal(selected.controls.steers.length, 1);
      const [delivery] = selected.controls.steers;
      assert.equal(delivery.operationId, receipt.operationId);
      assert.ok(delivery.claimedAt && delivery.steerState.dispatchingAt && delivery.steerState.sentAt);
      assert.ok(delivery.steerState.accepted && delivery.steerState.acknowledgedAt);
      assert.equal(delivery.steerState.targetTurnId, observed.operation.turnId);
      assert.doesNotMatch(JSON.stringify(selected), /Finish now|agent_id|request_json/);
    } finally {
      await adapter.close();
    }
    process.stdout.write("Verified separate Bridge steering reaches the runner's live Codex turn.\n");
    await verifyCancellation(invoke, consumer, "codex_app_server");
    await verifyCancellation(invoke, consumer, "pi_rpc");
    await verifyPiReceipt(invoke, consumer, environment.CODEX_MCP_STATE_DB);
  } finally {
    await consumer.close();
    delete process.env.CODEX_MCP_STATE_DB;
  }
}

async function verifyPiReceipt(invoke, consumer, path) {
  const ref = { repo_id: repos[0].repo_id, run_id: "2026-12-16T120004Z-contract-pi-receipt" };
  const selection = { repoId: ref.repo_id, runId: ref.run_id };
  invoke("repo_write_codex_task", {
    ...ref, prompt: "Report the result.", authorization_scope: ["README.md"],
    runner: { mode: "queued", requested_runner: "pi_rpc" }
  });
  await consumer.claim(selection);
  const db = new DatabaseSync(path);
  try {
    db.exec(`PRAGMA busy_timeout=5000;
      CREATE TRIGGER reject_pi BEFORE UPDATE ON codex_operations
      WHEN NEW.request_json ->> 'runner' = 'pi_rpc' AND NEW.completed_at IS NOT NULL
      BEGIN SELECT RAISE(ROLLBACK, 'reject final receipt'); END`);
    const { operation } = await consumer.submitClaimed(selection);
    // Synchronize on executor release, not elapsed time. Keep rejecting the
    // receipt until the real Runner has made a lifecycle decision.
    const released = db.prepare("SELECT 1 FROM codex_operations WHERE operation_id = ? AND attempt_count > 0 AND lease_owner IS NULL");
    const deadline = Date.now() + 30_000;
    while (!released.get(operation.operationId)) {
      assert.ok(Date.now() < deadline, "Pi did not release its claim");
      await delay(100);
    }
    const pending = await consumer.reconcileSubmission(selection);
    assert.equal(pending.operation.status, "running");
    assert.equal(pending.operation.pollRecommended, true);
    assert.equal(pending.status.status, "running");
  } finally {
    db.exec("DROP TRIGGER IF EXISTS reject_pi");
    db.close();
  }
  const result = await consumer.pollSubmitted(selection, { signal: globalThis.AbortSignal.timeout(30_000) });
  assert.equal(result.operation.reconciliationState.trustedTerminal, true);
  assert.match(result.operation.finalReport.text, /^Pi: /);
  assert.equal(result.status.status, "completed");
  process.stdout.write("Verified Runner waits for the trusted Pi receipt across SQLite rollback.\n");
}

async function verifyCancellation(invoke, consumer, runner) {
  const pi = runner === "pi_rpc";
  const ref = { repo_id: repos[0].repo_id, run_id: cancelRun + (pi ? "-pi" : "") };
  const selection = { repoId: ref.repo_id, runId: ref.run_id };
  invoke("repo_write_codex_task", {
    ...ref, prompt: "Wait for the operator.", authorization_scope: ["README.md"],
    runner: { mode: "queued", requested_runner: runner, ...(pi ? {} : { approval_policy: "on-request" }) }
  });
  await consumer.claim(selection);
  const submitted = await consumer.submitClaimed(selection);
  const awaitStatus = async (status) => {
    const deadline = Date.now() + 30_000;
    do {
      const observed = await consumer.reconcileSubmission(selection);
      assert.equal(observed.operation.operationId, submitted.operation.operationId);
      if (observed.operation.status === status) return observed;
      await delay(300);
    } while (Date.now() < deadline);
    assert.fail("Timed out waiting for " + status);
  };
  await awaitStatus(pi ? "running" : "waiting_for_approval");
  const waiting = invoke("repo_agent_runs", ref).run;
  assert.equal(waiting.control_plane.activity, pi ? "waiting_for_model" : "waiting_for_approval");
  assert.equal(waiting.interaction, undefined);
  assert.equal(invoke("repo_cancel_codex_task", ref).cancel_state, "requested");
  const stopped = await awaitStatus("interrupted");
  assert.equal(stopped.status.status, "interrupted");
  const { run } = invoke("repo_agent_runs", ref);
  assert.equal(run.status.execution.outcome, "interrupted");
  assert.equal(run.cancel.state, "acked");
  assert.equal(run.cancel.interrupt_attempts, 1);
  assert.equal(run.control_plane.reconciliationState.trustedTerminal, true);
  assert.ok(run.control_plane.interruptState.confirmedAt);
  const observed = invoke("repo_agent_operation", { ...ref, operation_id: run.operation_id });
  assert.equal(observed.status, "interrupted");
  assert.equal(observed.reconciliationState.trustedTerminal, true);
  assert.ok(observed.interruptState.confirmedAt);
  assert.equal(observed.controls.commands.length, 1);
  const [command] = observed.controls.commands;
  assert.equal(command.commandType, "codex_interrupt_turn");
  assert.ok(command.delivery.claimedAt && command.delivery.dispatchingAt && command.delivery.sentAt);
  assert.ok(command.delivery.acknowledgedAt);
  assert.equal(invoke("repo_cancel_codex_task", ref).cancel_state, "already_terminal");
  process.stdout.write(`Verified ${runner} Bridge cancellation during ${waiting.control_plane.activity} and Plane interrupt confirmation.\n`);
}

async function verifyQuestionRoundTrip(env) {
  const { root, repo_id } = repos[0];
  const git = (...args) => execFileSync("git", args, { cwd: root, env });
  git("init", "-q");
  await writeFile(join(root, "README.md"), "# Fixture\n");
  git("add", "README.md");
  git("-c", "user.name=fixture", "-c", "user.email=fixture@example.org", "commit", "-qm", "base");
  const head = () => git("rev-parse", "HEAD").toString().trim();
  const initial = head();

  const ref = { repo_id, run_id: questionRun };
  const call = (args, payload, expectedExit = 0) => {
    const result = spawnSync(process.execPath, [cli, ...args, "--config", configPath], {
      cwd: home, env, input: JSON.stringify(payload), encoding: "utf8", timeout: 45_000
    });
    if (result.error) throw result.error;
    assert.equal(result.status, expectedExit, `${args.join(" ")}: ${result.stderr}\n${result.stdout}`);
    return JSON.parse(result.stdout);
  };
  const invoke = (name, payload) => call(["tools", "invoke", name], payload).structuredContent;
  const run = ["runner", "run", "--repo", repo_id, "--run", questionRun];
  const queued = invoke("repo_write_codex_task", {
    ...ref, prompt: "Ask which file to update, append the answer and commit that file only.",
    authorization_scope: ["README.md"], git_commit: true,
    runner: { mode: "queued", requested_runner: "codex_app_server", sandbox: "danger-full-access", approval_policy: "never" }
  });
  assert.equal(queued.authorization.git.commit, true);
  assert.equal(queued.authorization.git.push, false);
  assert.equal(call(run).status, "awaiting_input");
  const { interaction, control_plane } = invoke("repo_agent_runs", ref).run;
  const policy = control_plane.runtimePolicy;
  assert.equal(policy.source, "codex");
  assert.equal(policy.appliedSource, "thread/start");
  for (const stage of ["requested", "effective", "applied"]) {
    assert.equal(policy[stage + "Sandbox"], "danger-full-access");
    assert.equal(policy[stage + "ApprovalPolicy"], "never");
  }
  assert.equal(head(), initial);
  assert.deepEqual(interaction.questions, [{ question_id: "q-1", prompt: "Which file?" }]);
  const reply = invoke("repo_write_agent_reply", {
    ...ref, turn_index: interaction.turn_index, expected_question_sha256: interaction.question_sha256,
    answers: [{ question_id: "q-1", answer: "README.md" }]
  });
  // The agent replies in prose; the runner records the observed test and
  // freezes it with the trusted terminal, without asserting acceptance.
  const settled = call(run);
  assert.equal(settled.upstreamStatus, "completed");
  assert.equal(settled.status, "completed");
  const completed = invoke("repo_agent_runs", ref).run;
  const { execution, commit, head_before, head_after } = completed.status;
  assert.deepEqual(completed.control_plane.runtimePolicy, policy);
  assert.equal(head_before, initial);
  assert.notEqual(head_after, initial);
  assert.equal(head_after, head());
  assert.equal(git("diff", "--name-only", initial, head_after).toString().trim(), "README.md");
  assert.equal(execution.report, "README.md");
  assert.equal(execution.tests, "passed");
  assert.equal(execution.evidence.actions[0].exitCode, 0);
  assert.equal(commit, undefined);
  assert.equal(execution.trusted_terminal, true);
  assert.deepEqual(invoke("repo_codex_review", ref).execution, execution);
  const { operation_id } = completed;
  assert.deepEqual(reply.next_tool_payloads.repo_agent_operation, { ...ref, operation_id });
  const observed = invoke("repo_agent_operation", reply.next_tool_payloads.repo_agent_operation);
  assert.deepEqual(observed.runtimePolicy, policy);
  assert.equal(observed.controls.commands.length, 1);
  const [command] = observed.controls.commands;
  assert.equal(command.commandType, "codex_answer_pending_interaction");
  assert.ok(command.delivery.claimedAt && command.delivery.dispatchingAt && command.delivery.sentAt);
  assert.equal(command.interactionStatus, "answered");
  assert.equal(command.result.answered, true);
  assert.doesNotMatch(JSON.stringify(observed), /README\.md|Which file|raw_response/);
  process.stdout.write("Verified remote Codex question, worker reply and frozen execution evidence.\n");

  // Each invoke starts a separate Bridge process. A failed delivery must
  // leave both the completed operation and the real commit untouched.
  const file = { ...ref, path: "README.md" };
  const original = "# Fixture\nREADME.md\n";
  const sha256 = createHash("sha256").update(original).digest("hex");
  assert.deepEqual(execution.artifacts, [{ path: file.path, sha256 }]);
  await writeFile(join(root, file.path), "different bytes\n");
  assert.equal(call(["tools", "invoke", "repo_download_file"], file, 1).isError, true);
  const missing = invoke("repo_download_file", { ...file, max_bytes: 0 });
  assert.equal(missing.delivery.last_error.code, "FILE_CHANGED");
  assert.equal(missing.sha256, sha256);
  await writeFile(join(root, file.path), original);
  const sent = invoke("repo_download_file", file);
  assert.equal(Buffer.from(sent.data_base64, "base64").toString(), original);
  assert.equal(invoke("repo_download_file", { ...file, max_bytes: 0 }).delivery.last_prepared_chunk.chunk_sha256, sha256);
  assert.deepEqual(invoke("repo_agent_runs", ref).run.status, completed.status);
  assert.equal(head(), head_after);
  process.stdout.write("Verified explicit Full Access receipt, scoped Git commit and independent file retry.\n");
}
