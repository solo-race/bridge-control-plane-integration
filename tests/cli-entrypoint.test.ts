import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { describe, expect, test } from "vitest";
import { isDirectCliEntry } from "../src/cli/entrypoint.js";

describe("CLI entrypoint detection", () => {
  test("recognizes an identical direct path", () => {
    const entryPath = resolve("dist", "cli", "local-tool.js");

    expect(isDirectCliEntry(pathToFileURL(entryPath).href, entryPath)).toBe(true);
  });

  test("recognizes a symlink or junction alias to the same file", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-cli-entrypoint-"));
    const targetDirectory = join(sandbox, "target");
    const aliasDirectory = join(sandbox, "linked-package");
    const targetEntry = join(targetDirectory, "dist", "cli", "local-tool.js");
    const aliasEntry = join(aliasDirectory, "dist", "cli", "local-tool.js");

    await mkdir(join(targetDirectory, "dist", "cli"), { recursive: true });
    await writeFile(targetEntry, "export {};\n", "utf8");
    await symlink(targetDirectory, aliasDirectory, process.platform === "win32" ? "junction" : "dir");

    expect(isDirectCliEntry(pathToFileURL(targetEntry).href, aliasEntry)).toBe(true);
  });

  test("rejects an unrelated file", async () => {
    const sandbox = await mkdtemp(join(tmpdir(), "gpt-repo-cli-entrypoint-"));
    const modulePath = join(sandbox, "module.js");
    const entryPath = join(sandbox, "other.js");

    await writeFile(modulePath, "export {};\n", "utf8");
    await writeFile(entryPath, "export {};\n", "utf8");

    expect(isDirectCliEntry(pathToFileURL(modulePath).href, entryPath)).toBe(false);
  });

  test("rejects a missing entry path", () => {
    expect(isDirectCliEntry(pathToFileURL(resolve("dist", "cli", "local-tool.js")).href)).toBe(false);
  });
});
