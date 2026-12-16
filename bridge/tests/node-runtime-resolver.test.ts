import { chmod, copyFile, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { NodeRuntimeResolver } from "../src/services/node-runtime-resolver.js";

const VERSION = process.versions.node;
const WINDOWS = process.platform === "win32";

const MANAGER_LAYOUTS: Array<[string, string[]]> = WINDOWS
  ? [
      ["nvm", ["AppData", "Roaming", "nvm", `v${VERSION}`, "node.exe"]],
      ["mise", ["AppData", "Local", "mise", "installs", "node", VERSION, "node.exe"]],
      ["fnm", ["AppData", "Local", "fnm", "node-versions", `v${VERSION}`, "installation", "node.exe"]],
      ["Volta", ["AppData", "Local", "Volta", "tools", "image", "node", VERSION, "node.exe"]]
    ]
  : [
      ["nvm", [".nvm", "versions", "node", `v${VERSION}`, "bin", "node"]],
      ["mise", [".local", "share", "mise", "installs", "node", VERSION, "bin", "node"]],
      ["fnm", [".fnm", "node-versions", `v${VERSION}`, "installation", "bin", "node"]],
      ["Volta", [".volta", "tools", "image", "node", VERSION, "bin", "node"]],
      ["asdf", [".asdf", "installs", "nodejs", VERSION, "bin", "node"]]
    ];

const WINDOWS_ENV_LAYOUTS: Array<{
  key: "NVM_HOME" | "FNM_DIR" | "MISE_DATA_DIR" | "VOLTA_HOME";
  name: string;
  rootParts: string[];
  executableParts: string[];
}> = [
  { key: "NVM_HOME", name: "nvm", rootParts: ["custom-nvm"], executableParts: [`v${VERSION}`, "node.exe"] },
  { key: "MISE_DATA_DIR", name: "mise", rootParts: ["custom-mise"], executableParts: ["installs", "node", VERSION, "node.exe"] },
  { key: "FNM_DIR", name: "fnm", rootParts: ["custom-fnm"], executableParts: ["node-versions", `v${VERSION}`, "installation", "node.exe"] },
  { key: "VOLTA_HOME", name: "Volta", rootParts: ["custom-volta"], executableParts: ["tools", "image", "node", VERSION, "node.exe"] }
];

describe("NodeRuntimeResolver", () => {
  test.each(MANAGER_LAYOUTS)("selects an installed %s runtime from its native default layout", async (_manager, runtimeParts) => {
    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    await writeFile(join(root, ".node-version"), `${VERSION}\n`);
    const env: NodeJS.ProcessEnv = WINDOWS
      ? {
          APPDATA: join(home, "redirected-appdata"),
          LOCALAPPDATA: join(home, "redirected-localappdata")
        }
      : {};
    const executable = WINDOWS
      ? join(runtimeParts[1] === "Roaming" ? env.APPDATA! : env.LOCALAPPDATA!, ...runtimeParts.slice(2))
      : join(home, ...runtimeParts);
    await fakeNodeExecutable(executable, VERSION);

    await expect(new NodeRuntimeResolver(root, { home, env }).resolve()).resolves.toEqual({
      name: "node",
      version: VERSION,
      source: ".node-version",
      bin_directory: join(executable, "..")
    });
  });

  test("uses manager-specific Windows environment roots", async () => {
    if (!WINDOWS) return;

    for (const layout of WINDOWS_ENV_LAYOUTS) {
      const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
      const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
      await writeFile(join(root, ".node-version"), `${VERSION}\n`);
      const managerRoot = join(home, ...layout.rootParts);
      const executable = join(managerRoot, ...layout.executableParts);
      await fakeNodeExecutable(executable, VERSION);

      await expect(new NodeRuntimeResolver(root, {
        home,
        env: { [layout.key]: managerRoot }
      }).resolve()).resolves.toEqual({
        name: "node",
        version: VERSION,
        source: ".node-version",
        bin_directory: join(executable, "..")
      });
    }
  });

  test.skipIf(WINDOWS).each([
    ["MISE_DATA_DIR", ["installs", "node", VERSION, "bin", "node"]],
    ["FNM_DIR", ["node-versions", `v${VERSION}`, "installation", "bin", "node"]],
    ["VOLTA_HOME", ["tools", "image", "node", VERSION, "bin", "node"]]
  ] as const)("uses the configured %s data directory", async (key, parts) => {
    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    const managerRoot = join(home, "relocated manager");
    const executable = join(managerRoot, ...parts);
    await writeFile(join(root, ".node-version"), `${VERSION}\r\n`);
    await fakeNodeExecutable(executable, VERSION);

    await expect(new NodeRuntimeResolver(root, { home, env: { [key]: managerRoot } }).resolve()).resolves.toMatchObject({
      version: VERSION,
      bin_directory: join(executable, "..")
    });
  });

  test("skips missing manager directories and resolves a later supported manager", async () => {
    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    await writeFile(join(root, ".node-version"), `${VERSION}\n`);
    const [, runtimeParts] = MANAGER_LAYOUTS[MANAGER_LAYOUTS.length - 1]!;
    const executable = join(home, ...runtimeParts);
    await fakeNodeExecutable(executable, VERSION);

    await expect(new NodeRuntimeResolver(root, { home, env: {} }).resolve()).resolves.toMatchObject({
      name: "node",
      version: VERSION,
      source: ".node-version"
    });
  });

  test("requires the installed executable to report the exact requested version", async () => {
    const requestedVersion = "0.0.1";
    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    await writeFile(join(root, ".node-version"), `${requestedVersion}\n`);
    const executable = WINDOWS
      ? join(home, "AppData", "Roaming", "nvm", `v${requestedVersion}`, "node.exe")
      : join(home, ".nvm", "versions", "node", `v${requestedVersion}`, "bin", "node");
    await fakeNodeExecutable(executable, VERSION);

    await expect(new NodeRuntimeResolver(root, { home, env: {} }).resolve())
      .rejects.toMatchObject({ code: "VALIDATION_NODE_RUNTIME_UNAVAILABLE" });
  });

  test("rejects a runtime symlink that escapes its approved manager root", async () => {
    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    const outside = await mkdtemp(join(tmpdir(), "gpt-node-outside-"));
    await writeFile(join(root, ".node-version"), `${VERSION}\n`);
    const candidate = WINDOWS
      ? join(home, "AppData", "Roaming", "nvm", `v${VERSION}`, "node.exe")
      : join(home, ".nvm", "versions", "node", `v${VERSION}`, "bin", "node");
    const outsideExecutable = join(outside, WINDOWS ? "node.exe" : "node");
    await fakeNodeExecutable(outsideExecutable, VERSION);
    await mkdir(join(candidate, ".."), { recursive: true });
    await symlink(outsideExecutable, candidate);

    await expect(new NodeRuntimeResolver(root, { home, env: {} }).resolve())
      .rejects.toMatchObject({ code: "VALIDATION_NODE_RUNTIME_UNAVAILABLE" });
  });

  test("does not resolve or advertise asdf on Windows", async () => {
    if (!WINDOWS) return;

    const root = await mkdtemp(join(tmpdir(), "gpt-node-repo-"));
    const home = await mkdtemp(join(tmpdir(), "gpt-node-home-"));
    await writeFile(join(root, ".node-version"), `${VERSION}\n`);
    await fakeNodeExecutable(join(home, ".asdf", "installs", "nodejs", VERSION, "node.exe"), VERSION);

    try {
      await new NodeRuntimeResolver(root, { home, env: {} }).resolve();
      throw new Error("asdf runtime was unexpectedly selected");
    } catch (error) {
      expect(error).toMatchObject({
        code: "VALIDATION_NODE_RUNTIME_UNAVAILABLE",
        diagnostics: { recovery_hint: expect.not.stringContaining("asdf") }
      });
    }
  });
});

async function fakeNodeExecutable(path: string, version: string): Promise<void> {
  await mkdir(join(path, ".."), { recursive: true });
  if (WINDOWS) {
    await copyFile(process.execPath, path);
    return;
  }
  await writeFile(path, `#!${process.execPath}\nconsole.log("v${version}");\n`);
  await chmod(path, 0o755);
}
