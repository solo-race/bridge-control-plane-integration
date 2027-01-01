import { spawnSync } from "node:child_process";
import { chmodSync, symlinkSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import process from "node:process";
import { URL } from "node:url";
import { describe, expect, it } from "vitest";
import { planeMain, renderPlaneUnits } from "../scripts/plane.mjs";

describe("plane user units", () => {
  it("keeps worker and runner independent while sharing runtime configuration", () => {
    const units = renderPlaneUnits({
      root: "/home/user/repo with spaces",
      node: "/usr/bin/node",
      worker: "/home/user/.local/bin/codex-control-plane-mcp-worker",
      config: "/home/user/repo with spaces/config.local.json",
      envFile: "/home/user/.config/plane/runtime.env",
      path: "/home/user/.local/bin:/usr/bin"
    });
    const worker = units["gpt-repo-plane-worker.service"];
    const runner = units["gpt-repo-plane-runner.service"];
    for (const unit of [worker, runner]) {
      expect(unit).toContain("EnvironmentFile=/home/user/.config/plane/runtime.env");
      expect(unit).toContain('ExecStart="/usr/bin/env" "CODEX_WORKSPACE_BRIDGE_CONFIG=/home/user/repo with spaces/config.local.json"');
      expect(unit).toContain("WorkingDirectory=/home/user/repo with spaces");
      expect(unit).toContain("Restart=on-failure");
      expect(unit).toContain('ExecStartPre="/usr/bin/node" "/home/user/repo with spaces/scripts/plane.mjs" "check-runtime"');
      expect(unit).not.toContain("Requires=");
      expect(unit).not.toContain("PartOf=");
    }
    expect(worker).toContain("KillSignal=SIGINT");
    expect(runner).not.toContain("KillSignal=");
    expect(worker).toContain('"CODEX_MCP_EXECUTION_MODE=worker"');
    expect(runner).toContain('"/home/user/repo with spaces/dist/runner/main.js" "--config" "/home/user/repo with spaces/config.local.json"');
    expect(runner).toContain("After=gpt-repo-plane-worker.service");
  });

  it("rejects Windows-only paths even when rendering on Windows", () => {
    const input = { root: "/repo", node: "/node", worker: "/worker", config: "/config", envFile: "/env", path: "/bin" };
    expect(() => renderPlaneUnits({ ...input, root: "C:\\repo" })).toThrow("Invalid absolute service path");
    expect(() => renderPlaneUnits({ ...input, envFile: "\\\\server\\share\\runtime.env" })).toThrow("Invalid absolute service path");
  });

  it("pins the same config for the unified worker and runner after loading the service env file", () => {
    const units = renderPlaneUnits({
      root: "/opt/bridge", node: "/bin/node", worker: "/opt/control plane/dist/worker.js",
      config: "/repo config/bridge.json", envFile: "/runtime.env", path: "/usr/bin"
    });
    for (const unit of Object.values(units)) {
      expect(unit).toContain('ExecStart="/usr/bin/env" "CODEX_WORKSPACE_BRIDGE_CONFIG=/repo config/bridge.json"');
    }
    expect(units["gpt-repo-plane-runner.service"]).toContain('"--config" "/repo config/bridge.json"');
    expect(units["gpt-repo-plane-worker.service"]).toContain('"CODEX_MCP_EXECUTION_MODE=worker" "/bin/node" "/opt/control plane/dist/worker.js"');
  });

  it("escapes unit specifiers and command substitution syntax", () => {
    const units = renderPlaneUnits({
      root: "/home/user/%name/$project", node: "/opt/$version/node", worker: "/opt/$version/worker",
      config: "/config", envFile: "/runtime.env", path: "/usr/bin"
    });
    expect(units["gpt-repo-plane-runner.service"]).toContain('ExecStart="/usr/bin/env" "CODEX_WORKSPACE_BRIDGE_CONFIG=/config" "/opt/$$version/node" "/home/user/%%name/$$project/dist/runner/main.js"');
    expect(units["gpt-repo-plane-worker.service"]).toContain('ExecStart="/usr/bin/env" "CODEX_WORKSPACE_BRIDGE_CONFIG=/config" "CODEX_MCP_EXECUTION_MODE=worker" "/opt/$$version/worker"');
    expect(() => renderPlaneUnits({
      root: "/path\nbad", node: "/node", worker: "/worker", config: "/config", envFile: "/env", path: "/usr/bin"
    })).toThrow("newline");
  });
});

it.skipIf(process.platform === "linux")("rejects the service CLI on non-Linux hosts", () => {
  expect(() => planeMain(["check-runtime"])).toThrow("Linux systemd");
});

it.skipIf(process.platform !== "linux")("installs against executable files and controls the user units in order", () => {
  const root = mkdtempSync(join(tmpdir(), "plane fixture "));
  try {
    const script = join(root, "scripts/plane.mjs");
    mkdirSync(dirname(script));
    copyFileSync(new URL("../scripts/plane.mjs", import.meta.url), script);
    symlinkSync(join(process.cwd(), "..", "node_modules"), join(root, "node_modules"));
    symlinkSync(join(process.cwd(), "src"), join(root, "src"));
    chmodSync(script, 0o755);
    mkdirSync(join(root, "dist/runner"), { recursive: true });
    writeFileSync(join(root, "dist/runner/main.js"), "");
    const config = join(root, "config.local.json");
    const runtime = join(root, "runtime env");
    const worker = join(root, "codex-control-plane-mcp-worker");
    const log = join(root, "calls");
    const unitDir = join(root, ".config/systemd/user");
    writeFileSync(runtime, "");
    writeFileSync(join(root, "systemctl"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$PLANE_FIXTURE_LOG"\n[ "$3" != "${PLANE_FIXTURE_FAIL:-never}" ]\n', { mode: 0o755 });
    const plane = (args, extra = {}) => spawnSync(process.execPath, [script, ...args], {
      env: { HOME: root, PATH: root + ":/usr/bin", GPT_REPO_CONFIG: config, PLANE_FIXTURE_LOG: log, ...extra },
      encoding: "utf8"
    });
    const setClient = (executable, provider = "codex_app_server") => writeFileSync(config, JSON.stringify({
      delegation_runner: { enabled: true, provider, repos: ["fixture"], control_plane: { executable } }
    }));

    setClient(root);
    expect(plane(["install", runtime]).stderr).toContain("Not an executable file");
    setClient(process.execPath, "pi_rpc");
    mkdirSync(worker);
    expect(plane(["install", runtime]).stderr).toContain("codex-control-plane-mcp-worker not found");
    rmSync(worker, { recursive: true });
    writeFileSync(worker, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    expect(plane(["install", runtime]).status).toBe(0);
    expect(readFileSync(join(unitDir, "gpt-repo-plane-worker.service"), "utf8")).toContain('"' + worker + '"');
    expect(readFileSync(log, "utf8").trim()).toBe("--user daemon-reload");
    expect(plane(["start"], { PLANE_FIXTURE_FAIL: "gpt-repo-plane-worker.service" }).status).toBe(1);
    expect(plane(["start"]).status).toBe(0);
    expect(plane(["start"]).status).toBe(0);
    expect(plane(["stop"]).status).toBe(0);
    expect(readFileSync(log, "utf8").trim().split("\n")).toEqual([
      "--user daemon-reload",
      "--user start gpt-repo-plane-worker.service",
      "--user start gpt-repo-plane-worker.service",
      "--user start gpt-repo-plane-runner.service",
      "--user start gpt-repo-plane-worker.service",
      "--user start gpt-repo-plane-runner.service",
      "--user stop gpt-repo-plane-runner.service",
      "--user stop gpt-repo-plane-worker.service"
    ]);

    // TypeScript outputs are ordinary readable files, not executable shims.
    const serverEntry = join(root, "server.js");
    const workerEntry = join(root, "worker.js");
    writeFileSync(serverEntry, "", { mode: 0o644 });
    writeFileSync(workerEntry, "", { mode: 0o644 });
    const toml = join(root, "config.local.toml");
    writeFileSync(toml, '\uFEFF[delegation_runner]\r\nenabled = true\r\nrepos = ["fixture"]\r\n[delegation_runner.control_plane]\r\nexecutable = ' + JSON.stringify(serverEntry));
    expect(plane(["install", runtime], { GPT_REPO_CONFIG: undefined }).stderr).toContain("Both config.local");
    rmSync(unitDir, { recursive: true });
    expect(plane(["install", runtime], { GPT_REPO_PLANE_WORKER: workerEntry, GPT_REPO_CONFIG: toml }).status).toBe(0);
    expect(readFileSync(join(unitDir, "gpt-repo-plane-worker.service"), "utf8"))
      .toContain('"' + process.execPath + '" "' + workerEntry + '"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
