import { readFile, realpath } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { atomicWriteJson, isNotFoundError } from "../runtime/fs-helpers.js";
import { isPathWithinRoot } from "../services/path-sandbox.js";
import { RepoReaderConfigSchema, type RepoReaderConfig, type RepoReaderConfigDocument } from "./schema.js";

export function resolveConfigPath(options: {
  cliConfigPath?: string;
  defaultPath?: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
}): string {
  const selected = options.cliConfigPath
    ?? options.env.GPT_REPO_CONFIG
    ?? options.env.REPO_READER_CONFIG
    ?? options.defaultPath
    ?? "./config.local.json";
  return resolve(options.cwd, selected);
}

export async function loadConfig(configPath: string): Promise<RepoReaderConfig> {
  try {
    const raw = await readFile(configPath, "utf8");
    return RepoReaderConfigSchema.parse(JSON.parse(raw));
  } catch (error) {
    if (isNotFoundError(error)) {
      return RepoReaderConfigSchema.parse({});
    }
    throw error;
  }
}

export async function readConfigDocument(configPath: string): Promise<unknown> {
  const raw = await readFile(configPath, "utf8");
  return JSON.parse(raw);
}

/** Protect both the file we read and the directory where an atomic update writes it. */
export async function configExposureIssue(configPath: string, canonicalRoots: Iterable<string>) {
  const selected = resolve(configPath);
  const locations = [selected];
  // The first grant can create the file and missing parents below a symlink.
  for (let path = selected; ; path = dirname(path)) {
    try {
      locations.push(await realpath(path));
      if (path !== selected || path === dirname(path)) break;
    } catch (error) {
      if (!isNotFoundError(error) || path === dirname(path)) throw error;
    }
  }
  for (const root of canonicalRoots) {
    if (locations.some(path => isPathWithinRoot(root, path))) {
      return {
        code: "CONFIG_IN_EXPOSED_ROOT",
        message: "The Bridge config must be outside all exposed repositories. Select an external file with --config."
      };
    }
  }
}

export async function writeConfigAtomic(configPath: string, config: RepoReaderConfigDocument): Promise<void> {
  await atomicWriteJson(configPath, config);
}
