import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { resolveNpmInvocation } from "../src/services/npm-invocation.js";

describe("resolveNpmInvocation", () => {
  test("uses direct npm execution on non-Windows platforms", async () => {
    await expect(resolveNpmInvocation({ platform: "linux" })).resolves.toEqual({
      executable: "npm",
      args_prefix: []
    });
  });

  test("runs npm-cli.js through the colocated node.exe on Windows without a shell", async () => {
    const nodeDir = await mkdtemp(join(tmpdir(), "gpt-repo-npm-win-"));
    const npmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    const nodeExe = join(nodeDir, "node.exe");
    await mkdir(join(npmCli, ".."), { recursive: true });
    await writeFile(npmCli, "process.exit(0);\n");
    await writeFile(nodeExe, "placeholder\n");

    await expect(resolveNpmInvocation({
      platform: "win32",
      execPath: "C:\\fallback\\node.exe",
      env: { PATH: "" },
      pathPrefix: nodeDir
    })).resolves.toEqual({
      executable: nodeExe,
      args_prefix: [npmCli]
    });
  });

  test("falls back to the current node executable when npm-cli.js is found on Windows PATH", async () => {
    const nodeDir = await mkdtemp(join(tmpdir(), "gpt-repo-npm-path-"));
    const npmCli = join(nodeDir, "node_modules", "npm", "bin", "npm-cli.js");
    await mkdir(join(npmCli, ".."), { recursive: true });
    await writeFile(npmCli, "process.exit(0);\n");

    await expect(resolveNpmInvocation({
      platform: "win32",
      execPath: "C:\\runtime\\node.exe",
      env: { PATH: nodeDir }
    })).resolves.toEqual({
      executable: "C:\\runtime\\node.exe",
      args_prefix: [npmCli]
    });
  });
});
