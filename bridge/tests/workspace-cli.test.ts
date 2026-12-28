import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "vitest";
import { runConnectGptCli } from "../src/cli/connect-gpt.js";
import { planeBinary } from "../src/cli/plane-path.js";
import { configuredAction, delegateActions, directPlaneAction } from "../src/cli/workspace-actions.js";

const roots: string[] = [];
const loader = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
const cli = ["--import", loader, resolve("src/cli/connect-gpt.ts")];

afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

describe("unified CLI", () => {
  test("routes every local action to one fixed executable outside the checkout", () => {
    const env = { GPT_REPO_CONFIG: "untrusted.json", CODEX_WORKSPACE_BRIDGE_CONFIG: "remote.json", CODEX_MCP_STATE_DB: "remote.db" };
    const expected = resolve("../control-plane/dist/local_cli.js");
    for (const action of delegateActions) {
      const plan = directPlaneAction(["delegate", action, "--", "--config", "literal"], env);
      expect(plan).toEqual({ executable: process.execPath, args: [expected, action, "--", "--config", "literal"], env: {} });
    }
    expect(env.GPT_REPO_CONFIG).toBe("untrusted.json");
    expect(() => directPlaneAction(["delegate", "../../bin/command"], env)).toThrow("Usage:");
    expect(() => planeBinary("codex-control-plane-mcp-local", { CODEX_WORKSPACE_PLANE_BIN: "." })).toThrow("absolute");
  });

  test("keeps an explicit native bin directory independent of the bundled scripts", () => {
    const bin = resolve("custom bin");
    const env = { CODEX_WORKSPACE_PLANE_BIN: bin };
    const native = (entry: string) => join(bin, entry + (process.platform === "win32" ? ".exe" : ""));
    expect(directPlaneAction(["delegate", "run", "literal prompt"], env)).toMatchObject({
      executable: native("codex-control-plane-mcp-local"), args: ["run", "literal prompt"]
    });
    expect(configuredAction(["plane", "worker", "--observe"], resolve("remote.json"), env)).toMatchObject({
      executable: native("codex-control-plane-mcp-worker"), args: ["--observe"]
    });
    expect(planeBinary("codex-control-plane-mcp", env)).toBe(native("codex-control-plane-mcp"));
  });

  test("does not bind a Windows executable to the caller's current drive", () => {
    const binary = (path: string) => planeBinary("codex-control-plane-mcp", { CODEX_WORKSPACE_PLANE_BIN: path });
    if (process.platform === "win32") {
      for (const path of ["/tools", "\\tools", "C:tools"]) expect(() => binary(path)).toThrow("absolute");
      expect(binary("\\\\host\\share\\tools")).toBe("\\\\host\\share\\tools\\codex-control-plane-mcp.exe");
    } else {
      expect(binary("/tools")).toBe("/tools/codex-control-plane-mcp");
    }
  });

  test("preserves hooks options and only selects named Bridge and control-plane actions", () => {
    expect(directPlaneAction(["plane", "hooks", "install", "--config", "hooks.toml"], {})).toMatchObject({
      executable: process.execPath,
      args: [resolve("../control-plane/dist/hook_installer.js"), "install", "--config", "hooks.toml"]
    });
    expect(directPlaneAction(["plane", "admin", "doctor"], {})).toBeUndefined();
    const config = resolve("remote.json");
    const env = { CODEX_WORKSPACE_BRIDGE_CONFIG: "stale" };
    expect(configuredAction(["plane", "admin", "doctor"], config, env)).toMatchObject({
      executable: process.execPath, args: [resolve("../control-plane/dist/admin.js"), "doctor"],
      env: { GPT_REPO_CONFIG: config, CODEX_WORKSPACE_BRIDGE_CONFIG: config }
    });
    expect(configuredAction(["plane", "worker", "--observe"], config, env)).toMatchObject({
      executable: process.execPath, args: [resolve("../control-plane/dist/worker.js"), "--observe"],
      env: { GPT_REPO_CONFIG: config, CODEX_WORKSPACE_BRIDGE_CONFIG: config }
    });
    for (const [group, action, path] of [
      ["mcp", "http", "server"], ["mcp", "stdio", "cli/stdio-mcp"], ["tools", "catalog", "cli/local-tool"],
      ["tools", "invoke", "cli/local-tool"], ["runner", "start", "runner/main"], ["runner", "run", "cli/run-codex-task"],
      ["runner", "cancel", "cli/run-codex-cancel"]
    ]) {
      const plan = configuredAction([group, action], config, env);
      expect(plan?.executable).toBe(process.execPath);
      expect(plan?.args).toContain(resolve("src", path + ".ts"));
      expect(plan?.env).toMatchObject({ GPT_REPO_CONFIG: config, CODEX_WORKSPACE_BRIDGE_CONFIG: config });
    }
    expect(configuredAction(["plane", "service", "install", "/env"], config, env)).toMatchObject({
      executable: process.execPath, args: [resolve("scripts/plane.mjs"), "install", "/env"],
      env: { GPT_REPO_PLANE_WORKER: resolve("../control-plane/dist/worker.js") }
    });
    expect(configuredAction(["mcp", "worker"], config, env)).toBeUndefined();
    expect(configuredAction(["plane", "../worker"], config, env)).toBeUndefined();
    expect(configuredAction(["runner", "shell"], config, env)).toBeUndefined();
  });

  test("prefers the installation config over caller files unless explicitly overridden", async () => {
    const cwd = await temporaryRoot();
    const installationRoot = join(cwd, "bridge");
    await mkdir(installationRoot);
    const configPath = join(cwd, "config.local.json");
    await writeFile(configPath, "not config");
    const output: string[] = [];
    const errors: string[] = [];
    const io = {
      cwd, installationRoot, env: {},
      stdout: (line: string) => output.push(line), stderr: (line: string) => errors.push(line)
    };
    expect(await runConnectGptCli(["--help"], io)).toBe(0);
    for (const group of ["delegate", "mcp", "plane", "tools", "runner"]) expect(output[0]).toContain("gpt-repo " + group);
    expect(await runConnectGptCli(["mcp", "list"], io)).toBe(0);
    expect(await runConnectGptCli(["mcp", "list", "--config", "config.local.json"], io)).toBe(1);
    expect(await runConnectGptCli(["mcp", "list", "--config", "a", "--config=b"], io)).toBe(1);
    expect(errors.at(-1)).toContain("Duplicate option");
    expect(await readFile(configPath, "utf8")).toBe("not config");
  });

  test("never exposes the caller directory via a relative root in the remote allowlist", async () => {
    const cwd = await temporaryRoot();
    const configPath = join(cwd, "remote.json");
    await writeFile(configPath, JSON.stringify({ repos: [{ repo_id: "caller", display_name: "Caller", root: "." }] }));
    const run = (...args: string[]) => spawnSync(process.execPath, [...cli, ...args, "--config", configPath], {
      cwd, input: "{}", encoding: "utf8", timeout: 15_000
    });
    const check = run("mcp", "check");
    expect(check.status).toBe(1);
    expect(check.stderr).toContain("ROOT_NOT_ABSOLUTE");
    const invocation = run("tools", "invoke", "repo_list_roots");
    expect(invocation.status, invocation.stderr).toBe(2);
    expect(invocation.stderr).toContain("absolute repository roots");
    expect(invocation.stdout).not.toContain(cwd);
  });

  test.skipIf(process.platform === "win32")("preserves stdin, argv, cwd, streams and exit code without a shell or a Bridge config", async () => {
    const { cwd, env } = await fixture("local");
    const prompt = "quoted ' $HOME ; echo not-a-command";
    const result = spawnSync(process.execPath, [...cli, "delegate", "run", prompt], {
      cwd, env, input: "literal stdin\n", encoding: "utf8", timeout: 15_000
    });
    expect(result.status, result.stderr).toBe(17);
    expect(result.stderr).toBe("fixture diagnostic\n");
    expect(JSON.parse(result.stdout)).toEqual({ args: ["run", prompt], cwd, stdin: "literal stdin\n" });
  });

  test.skipIf(process.platform === "win32").each(["worker", "admin"] as const)(
    "binds plane %s to the same absolute operator config as Bridge", async (action) => {
      const { cwd, env } = await fixture(action);
      const option = action === "worker" ? "--observe" : "print-config";
      const result = spawnSync(process.execPath, [...cli, "plane", action, "--config=selected config.json", option], {
        cwd, env, input: "", encoding: "utf8", timeout: 15_000
      });
      expect(result.status, result.stderr).toBe(17);
      const configPath = join(cwd, "selected config.json");
      expect(JSON.parse(result.stdout)).toEqual({ args: [option], cwd, stdin: "", config: configPath, bridge: configPath });
    }
  );

  test.skipIf(process.platform === "win32")("forwards operator signals and waits for the worker's exit code", async () => {
    const { cwd, env } = await fixture("local");
    const child = spawn(process.execPath, [...cli, "delegate", "worker"], { cwd, env });
    try {
      const exited = once(child, "exit");
      const ready = await Promise.race([once(child.stdout, "data"), exited]);
      expect(String(ready[0])).toBe("ready\n");
      child.kill("SIGTERM");
      expect(await exited).toEqual([18, null]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  });
});

async function temporaryRoot() {
  const root = await mkdtemp(join(tmpdir(), "gpt-repo workspace "));
  roots.push(root);
  return root;
}

async function fixture(kind: "worker" | "local" | "admin") {
  const cwd = await temporaryRoot();
  const bin = join(cwd, "installed bin");
  await mkdir(bin);
  await writeFile(join(cwd, "config.local.json"), "unreadable by design");
  await writeFile(join(bin, "codex-control-plane-mcp-" + kind), `#!/usr/bin/env node
if (process.argv[2] === "worker") {
  process.on("SIGTERM", () => process.exit(18));
  setTimeout(() => process.exit(99), 10000);
  process.stdout.write("ready\\n");
} else {
  const env = process.env;
  console.error("fixture diagnostic");
  console.log(JSON.stringify({
    args: process.argv.slice(2), cwd: process.cwd(), stdin: require("node:fs").readFileSync(0, "utf8"),
    config: env.GPT_REPO_CONFIG, bridge: env.CODEX_WORKSPACE_BRIDGE_CONFIG
  }));
  process.exitCode = 17;
}
`, { mode: 0o755 });
  return {
    cwd,
    env: { PATH: process.env.PATH, CODEX_WORKSPACE_PLANE_BIN: bin, GPT_REPO_CONFIG: "wrong.json", CODEX_WORKSPACE_BRIDGE_CONFIG: "wrong.json" }
  };
}
