import { lstatSync } from "node:fs";
import { resolve } from "node:path";

/** @param {{cliConfigPath?: string, defaultPath?: string, env: NodeJS.ProcessEnv, cwd: string}} options */
export function resolveConfigPath(options) {
  const selected = options.cliConfigPath
    ?? options.env.GPT_REPO_CONFIG
    ?? options.env.REPO_READER_CONFIG;
  if (selected !== undefined) return resolve(options.cwd, selected);
  const path = resolve(options.cwd, options.defaultPath ?? "./config.local.toml");
  if (!path.endsWith("config.local.toml")) return path;
  const legacy = path.slice(0, -4) + "json";
  if (!lstatSync(legacy, { throwIfNoEntry: false })) return path;
  if (lstatSync(path, { throwIfNoEntry: false })) {
    throw new Error("Both config.local.toml and config.local.json exist. Select one with --config or GPT_REPO_CONFIG.");
  }
  return legacy;
}
