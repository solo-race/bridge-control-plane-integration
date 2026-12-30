import { mkdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { ZodError } from "zod";
import { DEFAULT_LIMITS } from "../src/policies/limits.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { createTempDirectory } from "./fixtures/repo-fixture.js";

const sandboxes: string[] = [];

afterEach(async () => {
  await Promise.all(sandboxes.map((sandbox) => rm(sandbox, { recursive: true, force: true })));
  sandboxes.length = 0;
});

async function createSandbox(): Promise<string> {
  const sandbox = await createTempDirectory("gpt-repo-root-registry-");
  sandboxes.push(sandbox);
  return sandbox;
}

describe("RootRegistry", () => {
  test.runIf(process.platform === "win32")("rejects unified Windows roots that depend on the current drive", async ({ onTestFinished }) => {
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", join(await createSandbox(), "remote.json"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    for (const root of ["/", "\\", "C:relative"]) {
      await expect(RootRegistry.fromConfig({ repos: [{ repo_id: "one", display_name: "One", root }] }))
        .rejects.toThrow("absolute repository roots");
    }
  });

  test.skipIf(process.platform === "win32")("rejects config links into or out of an exposed root", async () => {
    const root = await createSandbox();
    const outside = await createSandbox();
    const document = JSON.stringify({ repos: [{ repo_id: "one", display_name: "One", root }] });
    for (const [target, link] of [[root, outside], [outside, root]]) {
      const configPath = join(link, "selected.json");
      await writeFile(join(target, "operator.json"), document);
      await symlink(join(target, "operator.json"), configPath);
      await expect(RootRegistry.fromFile(configPath)).rejects.toMatchObject({
        code: "VALIDATION_ERROR", diagnostics: { reason: "CONFIG_IN_EXPOSED_ROOT" }
      });
    }
  });

  test("rejects ambiguous grants in a shared Bridge configuration", async ({ onTestFinished }) => {
    const root = await createSandbox();
    vi.stubEnv("CODEX_WORKSPACE_BRIDGE_CONFIG", join(root, "remote.json"));
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const repo = { repo_id: "one", display_name: "First", root };
    for (const other of [{ ...repo, root: await createSandbox() }, { ...repo, repo_id: "alias", root: root + "/." }]) {
      await expect(RootRegistry.fromConfig({ repos: [repo, other] })).rejects.toThrow("unique repository IDs and roots");
    }
  });

  test("does not transfer an existing grant to a replacement directory at the same path", async () => {
    const parent = await createSandbox();
    const root = join(parent, "approved");
    await mkdir(root);
    const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "one", display_name: "One", root }] });
    await rename(root, join(parent, "original"));
    await mkdir(root);
    expect(() => registry.get("one")).toThrow(expect.objectContaining({ code: "SYMLINK_ESCAPE_REJECTED" }));
  });

  test("resolves a valid root and preserves repository metadata and limits", async () => {
    const root = await createSandbox();
    const repo = { repo_id: "valid", display_name: "Valid repository", root };
    const registry = await RootRegistry.fromConfig({
      repos: [repo],
      limits: { max_files: 7 }
    });

    const resolvedRepo = { ...repo, root: await realpath(root) };
    expect(registry.list()).toEqual([resolvedRepo]);
    expect(registry.get(repo.repo_id)).toEqual(resolvedRepo);
    expect(registry.limits).toEqual({
      max_files: 7,
      max_bytes_per_file: DEFAULT_LIMITS.max_bytes_per_file,
      max_total_bytes: DEFAULT_LIMITS.max_total_bytes
    });
  });

  test("rejects an invalid root with repository identity, guidance, and the original cause", async () => {
    const sandbox = await createSandbox();
    const root = join(sandbox, "missing-root");
    const error = await RootRegistry.fromConfig({
      repos: [
        { repo_id: "valid", display_name: "Valid repository", root: sandbox },
        { repo_id: "unavailable", display_name: "Unavailable repository", root },
        { repo_id: "later", display_name: "Later repository", root: join(sandbox, "later-missing") }
      ]
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) {
      throw new Error("Expected root resolution to fail");
    }
    expect(error.message).toContain('repo_id="unavailable"');
    expect(error.message).toContain('display_name="Unavailable repository"');
    expect(error.message).toContain(`root="${root}"`);
    expect(error.message).not.toContain('repo_id="later"');
    expect(error.message).toContain("configured root path exists and is accessible");
    expect(error.message).toContain("WSL and the referenced distribution are running and accessible");
    expect(error.cause).toBeInstanceOf(Error);
    expect(error.cause).toMatchObject({ code: "ENOENT", syscall: "realpath", path: root });
    expect(error.message).toContain((error.cause as Error).message);
  });

  test("preserves schema errors before attempting root resolution", async () => {
    const sandbox = await createSandbox();
    await expect(RootRegistry.fromConfig({
      repos: [{ repo_id: "", display_name: "Invalid configuration", root: join(sandbox, "missing-root") }]
    })).rejects.toBeInstanceOf(ZodError);
  });
});
