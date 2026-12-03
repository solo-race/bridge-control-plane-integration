import { describe, expect, it } from "vitest";
import { renderPlaneUnits } from "../scripts/plane.mjs";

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
      expect(unit).toContain('EnvironmentFile="/home/user/.config/plane/runtime.env"');
      expect(unit).toContain('WorkingDirectory="/home/user/repo with spaces"');
      expect(unit).toContain("Restart=on-failure");
      expect(unit).toContain("ExecStartPre=");
      expect(unit).not.toContain("Requires=");
      expect(unit).not.toContain("PartOf=");
    }
    expect(worker).toContain('"CODEX_MCP_EXECUTION_MODE=worker"');
    expect(runner).toContain('"/home/user/repo with spaces/dist/runner/main.js" "--config" "/home/user/repo with spaces/config.local.json"');
    expect(runner).toContain("After=gpt-repo-plane-worker.service");
  });

  it("escapes unit specifiers and command substitution syntax", () => {
    const units = renderPlaneUnits({
      root: "/home/user/%name/$project", node: "/usr/bin/node", worker: "/worker",
      config: "/config", envFile: "/runtime.env", path: "/usr/bin"
    });
    expect(units["gpt-repo-plane-runner.service"]).toContain('"/home/user/%%name/$$project/dist/runner/main.js"');
    expect(() => renderPlaneUnits({
      root: "/path\nbad", node: "/node", worker: "/worker", config: "/config", envFile: "/env", path: "/usr/bin"
    })).toThrow("newline");
  });
});
