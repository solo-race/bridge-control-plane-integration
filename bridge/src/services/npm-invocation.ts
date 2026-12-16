import { stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { RepoReaderError } from "../runtime/errors.js";

export type NpmInvocation = {
  executable: string;
  args_prefix: string[];
};

export type NpmInvocationOptions = {
  platform?: NodeJS.Platform;
  execPath?: string;
  env?: NodeJS.ProcessEnv;
  pathPrefix?: string;
};

export async function resolveNpmInvocation(options: NpmInvocationOptions = {}): Promise<NpmInvocation> {
  const platform = options.platform ?? process.platform;
  if (platform !== "win32") {
    return { executable: "npm", args_prefix: [] };
  }

  const execPath = options.execPath ?? process.execPath;
  const env = options.env ?? process.env;
  const pathValue = env.PATH ?? env.Path ?? "";
  const searchDirectories = unique([
    options.pathPrefix,
    dirname(execPath),
    ...pathValue.split(";").map(normalizePathEntry)
  ]);

  for (const directory of searchDirectories) {
    const npmCli = join(directory, "node_modules", "npm", "bin", "npm-cli.js");
    if (!await isRegularFile(npmCli)) continue;
    const colocatedNode = join(directory, "node.exe");
    return {
      executable: await isRegularFile(colocatedNode) ? colocatedNode : execPath,
      args_prefix: [npmCli]
    };
  }

  throw new RepoReaderError(
    "VALIDATION_PROFILE_UNAVAILABLE",
    "Validation could not locate npm's JavaScript launcher on Windows without invoking a shell.",
    { diagnostics: { recovery_hint: "Install npm alongside Node.js or ensure the Node installation directory is present on PATH." } }
  );
}

function normalizePathEntry(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.startsWith('"') && trimmed.endsWith('"') ? trimmed.slice(1, -1) : trimmed;
}

function unique(values: Array<string | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

async function isRegularFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}
