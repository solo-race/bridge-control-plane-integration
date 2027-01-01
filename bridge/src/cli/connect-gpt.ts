#!/usr/bin/env node
import { migrateConfig } from "./migrate.js";
import { planeStatus } from "../runner/build-status.js";
import { BUILD } from "../runtime/build.js";

import { readFile, realpath, stat } from "node:fs/promises";
import { createInterface } from "node:readline/promises";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { withConfigLock } from "../config/lock.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { DelegationRunnerRepoIdSchema, RepoReaderConfigSchema, type RepoReaderConfigDocument } from "../config/schema.js";
import { resolveConfigPath } from "../config/path.mjs";
import { configExposureIssue, loadConfig, readConfigDocument } from "../config/store.js";
import { writeConfigAtomic } from "../config/writer.js";
import { runnerProjectIdIssue, runnerRepoIssue, validateConfigDocument } from "../config/validation.js";
import { runDoctor, type DoctorChecks } from "./connect-gpt-doctor.js";
import { isDirectCliEntry } from "./entrypoint.js";
import { planeBinary } from "./plane-path.js";
import { configuredAction, delegateActions, directPlaneAction, runAction } from "./workspace-actions.js";

type CliIo = {
  installationRoot?: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  stdout: (line: string) => void;
  stderr: (line: string) => void;
  stdin?: NodeJS.ReadStream;
  doctorChecks?: Partial<DoctorChecks>;
};

type AddOptions = {
  allowNonGit: boolean;
  mode?: PermissionMode;
  repoIdOverride?: string;
  displayNameOverride?: string;
  path?: string;
};

type PermissionMode = "read" | "write" | "ship";

const runnerUsage = [
  "  gpt-repo runner add <repo_id> [--enable] [--config <path>]",
  "  gpt-repo runner remove <repo_id> [--config <path>]",
  "  gpt-repo runner list [--config <path>]"
];

const usage = [
  "Usage: gpt-repo <group> <action> [options]",
  "",
  "Local delegation in this Git worktree (no MCP registration):",
  `  gpt-repo delegate ${delegateActions.join("|")} [options]`,
  "  gpt-repo delegate run [<prompt>|-] [--runner codex_app_server|pi_rpc] [--sandbox read-only|workspace-write|danger-full-access] [--timeout <seconds>]",
  "  gpt-repo delegate <action> --help   Show action-specific options. Use - to read stdin.",
  "  Codex defaults to read-only. Pi uses native tools, not the Codex sandbox.",
  "",
  "Remote repository access (operator only):",
  "  gpt-repo mcp add <path> [--mode read|write|ship] [--id <repo_id>] [--name <display_name>] [--allow-non-git]",
  "  gpt-repo mcp mode <repo_id> read|write|ship [--reset-overrides]",
  "  gpt-repo mcp remove <repo_id>",
  "  gpt-repo mcp list|check|doctor",
  "  gpt-repo config migrate --config <file.json> [--grant-ship] [--write --confirm-idle [--allow-missing-db]]",
  "  gpt-repo mcp http",
  "  gpt-repo mcp stdio [--enable-delegation]",
  "  gpt-repo tools catalog",
  "  gpt-repo tools invoke <tool-name>   (reads a JSON object from stdin)",
  "",
  "Remote execution (ship grants membership; global enable is separate):",
  ...runnerUsage,
  "  gpt-repo runner start [--control-plane <absolute-path>]",
  "  gpt-repo runner run --repo <repo_id> --run <run_id> [--call-timeout-ms <ms>]",
  "  gpt-repo runner cancel --repo <repo_id> --run <run_id> [--clear-admission-block]",
  "  gpt-repo plane status [--config <path>] | --version",
  "  gpt-repo plane worker [--observe] [--interval-seconds <seconds>]",
  "  gpt-repo plane service install <env-file> | start | stop | status | logs | enable | disable",
  "  gpt-repo plane admin init|doctor|print-config [--config <path>]   (requires an enabled runner)",
  "  gpt-repo plane hooks install|uninstall|status|doctor [options]   (--config selects the hooks file)",
  "",
  "Remote config: --config <path>, GPT_REPO_CONFIG, REPO_READER_CONFIG, then the installed Bridge config.local.toml.",
  "Use runner add --enable to enable ALL listed repositories. Restart services after config changes.",
  "Set CODEX_WORKSPACE_PLANE_BIN to an absolute bin directory for a separately installed control plane.",
  "",
  "Compatibility: gpt-repo add|remove|list|check, gpt-repo doctor [--config <path>]",
  "  connect-gpt config list|add|remove|check"
].join("\n");

export async function runConnectGptCli(argv: string[], io: CliIo = defaultIo()): Promise<number> {
  try {
    if (argv.length === 1 && argv[0] === "--version") {
      io.stdout(JSON.stringify(BUILD));
      return 0;
    }
    if ((argv.length === 1 && ["help", "--help", "-h"].includes(argv[0]))
      || (argv.length === 2 && ["mcp", "runner", "delegate", "tools", "plane"].includes(argv[0])
        && ["--help", "-h"].includes(argv[1]))) {
      io.stdout(usage);
      return 0;
    }
    const direct = directPlaneAction(argv, io.env);
    if (direct) return await runAction(direct, io.cwd);

    const { args, configOverride } = parseGlobalArgs(argv);
    const configPath = resolveConfigPath({
      cliConfigPath: configOverride,
      env: io.env,
      cwd: io.cwd,
      defaultPath: join(io.installationRoot ?? io.cwd, "config.local.toml")
    });
    if (args[0] === "config" && args[1] === "migrate") return await migrateConfig(configPath, args.slice(2), io);
    if (args[0] === "plane" && args[1] === "status") {
      if (args.length !== 2) throw new CliError("Usage: gpt-repo plane status [--config <path>]");
      io.stdout(JSON.stringify(await planeStatus(configPath, io.env)));
      return 0;
    }
    const action = configuredAction(args, configPath, io.env);
    if (action) return await runAction(action, io.cwd);

    const command = normalizeCommand(args);

    if (command.name === "doctor") {
      if (command.args.length !== 0) {
        throw new CliError("Usage: gpt-repo doctor [--config <path>]");
      }
      return await runDoctor(configPath, { ...io, cwd: io.installationRoot ?? io.cwd });
    }

    if (command.name === "list") {
      if (command.args.length !== 0) throw new CliError("Usage: gpt-repo mcp list [--config <path>]");
      return await handleList(configPath, io);
    }

    if (command.name === "add") {
      await handleAdd(command.args, configPath, io);
      io.stdout(args[0] === "mcp"
        ? "next: gpt-repo mcp http or gpt-repo mcp stdio with the same config."
        : "next: npm run connect (from bridge/) or gpt-repo mcp http with the same config.");
      return 0;
    }

    if (command.name === "remove") {
      return await withConfigLock(configPath, () => handleRemove(command.args, configPath, io));
    }

    if (command.name === "mode") {
      return await withConfigLock(configPath, () => handleMode(command.args, configPath, io));
    }

    if (command.name === "check") {
      if (command.args.length !== 0) throw new CliError("Usage: gpt-repo mcp check [--config <path>]");
      return await handleCheck(configPath, io);
    }

    if (command.name === "runner") {
      const run = () => handleRunner(command.args, configPath, io);
      return command.args[0] === "list" ? await run() : await withConfigLock(configPath, run);
    }

    throw new CliError(`Unknown command "${command.name ?? ""}".\n${usage}`);
  } catch (error) {
    const message = error instanceof CliError
      ? error.message
      : error instanceof Error
        ? error.message
        : String(error);
    io.stderr(`Error: ${message}`);
    return 1;
  }
}

async function handleList(configPath: string, io: CliIo): Promise<number> {
  const config = await loadConfig(configPath);
  if (config.repos.length === 0) {
    io.stdout("No approved repositories configured. Use `gpt-repo mcp add <path>`.");
    return 0;
  }

  io.stdout("repo_id\tdisplay_name\troot");
  for (const repo of config.repos) {
    io.stdout(`${repo.repo_id}\t${repo.display_name}\t${repo.root}`);
  }
  return 0;
}

async function handleAdd(args: string[], configPath: string, io: CliIo): Promise<void> {
  const options = parseAddArgs(args);
  if (!options.path) {
    throw new CliError("Missing path for `gpt-repo add <path>`.");
  }
  const mode = await resolvePermissionMode(options, io);

  const candidatePath = resolve(io.cwd, options.path);
  const candidateRoot = await realpath(candidatePath);
  const candidateStats = await stat(candidateRoot);
  if (!candidateStats.isDirectory()) {
    throw new CliError(`Path is not a directory: ${candidateRoot}`);
  }
  if (!options.allowNonGit && !await looksLikeGitRepository(candidateRoot)) {
    throw new CliError("Path is not a git repository. Pass --allow-non-git to override.");
  }

  const inferredName = await inferDisplayName(candidateRoot);
  const inferredId = normalizeRepoId(options.repoIdOverride ?? inferredName);
  if (!inferredId) {
    throw new CliError("Could not infer a valid repo_id. Pass --id <repo_id>.");
  }
  const displayName = options.displayNameOverride ?? inferredName;

  // Taking the lock creates the parent directory, even on a rejected grant.
  const issue = await configExposureIssue(configPath, [candidateRoot]);
  if (issue) throw new CliError(issue.message);
  await withConfigLock(configPath, async () => {
    const config = await readExposureConfig(configPath);
    if (config.repos.some((repo) => repo.repo_id === inferredId)) {
      throw new CliError(`Duplicate repo_id: "${inferredId}".`);
    }
    if (config.delegation_runner?.repos?.includes(inferredId)) {
      throw new CliError(`Remove stale Runner membership with \`gpt-repo runner remove ${inferredId}\` before adding this repository.`);
    }

    const existingRoots = await Promise.all(config.repos.map(repo => canonicalizeForCompare(repo.root)));
    if (existingRoots.includes(candidateRoot)) {
      throw new CliError(`Duplicate root: "${candidateRoot}".`);
    }
    const exposure = await configExposureIssue(configPath, [...existingRoots, candidateRoot]);
    if (exposure) throw new CliError(exposure.message);

    config.repos.push({
      repo_id: inferredId,
      display_name: displayName,
      root: candidateRoot,
      mode,
      ...(options.allowNonGit ? { allow_non_git: true } : {})
    });
    if (mode === "ship") grantShip(config, inferredId);
    const parsed = RepoReaderConfigSchema.parse(config);
    if (mode === "ship") {
      const issue = runnerProjectIdIssue(parsed, parsed.delegation_runner!.repos) ?? runnerRepoIssue(parsed, inferredId);
      if (issue) throw new CliError(issue.message);
    }
    await writeConfigAtomic(configPath, config, parsed);
  });

  io.stdout(`Added repo_id=${inferredId}`);
  io.stdout(`display_name=${displayName}`);
  io.stdout(`mode=${mode}`);
  io.stdout(`root=${candidateRoot}`);
  if (mode === "ship") io.stdout("Runner membership granted. Global enablement unchanged.");
}

function grantShip(config: RepoReaderConfigDocument, id: string) {
  const runner = config.delegation_runner ??= {};
  const ids = runner.repos ??= [];
  if (!ids.includes(id)) ids.push(id);
}

function revoke(config: RepoReaderConfigDocument, id: string) {
  const runner = config.delegation_runner;
  if (!runner?.repos?.includes(id)) return;
  runner.repos = runner.repos.filter(member => member !== id);
  if (runner.enabled && !runner.repos.length) runner.enabled = false;
}

async function handleMode(args: string[], configPath: string, io: CliIo) {
  const [id, value, reset] = args;
  if (args.length !== 2 && !(args.length === 3 && reset === "--reset-overrides")) {
    throw new CliError("Usage: gpt-repo mcp mode <repo_id> read|write|ship [--reset-overrides]");
  }
  const mode = parsePermissionMode(value);
  const config = await readExposureConfig(configPath);
  const repo = config.repos.find(item => item.repo_id === id);
  if (!repo) throw new CliError(`Unknown repo_id: ${id}`);
  if ((repo.writes || repo.operations) && !reset) {
    throw new CliError("Custom policy present. Review it and use --reset-overrides to replace it with this preset.");
  }
  if (repo.mode === mode && !reset) {
    io.stdout("Mode unchanged. Use runner add/remove to change delegation.");
    return 0;
  }
  const changed = repo.mode !== mode;
  delete repo.writes;
  delete repo.operations;
  repo.mode = mode;
  if (changed) {
    if (mode === "ship") grantShip(config, id);
    else revoke(config, id);
  }
  const result = await validateConfigDocument(config, configPath);
  if (result.issues.length) throw new CliError(result.issues[0].message);
  await writeConfigAtomic(configPath, config, result.config);
  io.stdout(`Updated repo_id=${id} mode=${mode}. Restart services to apply.`);
  return 0;
}

async function handleRemove(args: string[], configPath: string, io: CliIo): Promise<number> {
  const repoIdArg = args[0];
  if (!repoIdArg || args.length !== 1) {
    throw new CliError("Usage: gpt-repo remove <repo_id>");
  }

  const normalizedRepoId = normalizeRepoId(repoIdArg);
  if (!normalizedRepoId) {
    throw new CliError(`Invalid repo_id: "${repoIdArg}"`);
  }

  const config = await readExposureConfig(configPath);
  let index = config.repos.findIndex((repo) => repo.repo_id === repoIdArg);
  if (index < 0) {
    const normalizedMatches = config.repos
      .map((repo, repoIndex) => ({
        repo,
        repoIndex,
        normalized: normalizeRepoId(repo.repo_id)
      }))
      .filter((entry) => entry.normalized === normalizedRepoId);
    if (normalizedMatches.length === 1) {
      index = normalizedMatches[0].repoIndex;
    } else if (normalizedMatches.length > 1) {
      throw new CliError(`Ambiguous repo_id "${repoIdArg}". Use one of: ${normalizedMatches.map((entry) => entry.repo.repo_id).join(", ")}`);
    }
  }

  if (index < 0) {
    throw new CliError(`repo_id does not exist: "${repoIdArg}"`);
  }

  const [removed] = config.repos.splice(index, 1);
  revoke(config, removed.repo_id);
  await writeConfigAtomic(configPath, config);
  io.stdout(`Removed repo_id=${removed.repo_id} display_name=${removed.display_name} root=${removed.root}`);
  io.stdout("Restart the MCP server, Runner and worker to apply the change.");
  return 0;
}

// Validate before editing, but do not materialize defaults or migrate unrelated policies.
async function readExposureConfig(configPath: string) {
  let document: unknown;
  try {
    document = await readConfigDocument(configPath);
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
    document = { repos: [] };
  }
  RepoReaderConfigSchema.parse(document);
  const config = document as RepoReaderConfigDocument;
  return { ...config, repos: config.repos ?? [] };
}

async function handleCheck(configPath: string, io: CliIo): Promise<number> {
  const document = await readConfigDocument(configPath);
  const result = await validateConfigDocument(document, configPath);
  if (result.issues.length > 0) {
    io.stderr(`FAIL ${result.issues.length} issue(s) found.`);
    for (const issue of result.issues) {
      io.stderr(`- [${issue.code}] ${issue.message}`);
    }
    return 1;
  }

  io.stdout(`PASS ${result.config?.repos.length ?? 0} repo(s) validated.`);
  for (const warning of result.warnings) {
    io.stdout(`WARN [${warning.code}] ${warning.message}`);
  }
  return 0;
}

async function handleRunner(args: string[], configPath: string, io: CliIo): Promise<number> {
  const [action, repoId] = args;
  const enable = action === "add" && args.length === 3 && args[2] === "--enable";
  if (!((action === "list" && args.length === 1)
    || ((action === "add" || action === "remove") && repoId && (args.length === 2 || enable)))) {
    throw new CliError(["Usage:", ...runnerUsage].join("\n"));
  }

  const document = await readConfigDocument(configPath);
  const config = RepoReaderConfigSchema.parse(document);
  const repoIds = config.delegation_runner?.repos ?? [];
  if (action === "list") {
    if (repoIds.length === 0) io.stdout("No repositories configured for the Runner.");
    for (const id of repoIds) io.stdout(id);
    return 0;
  }

  const registered = repoIds.includes(repoId);
  if (action === "remove" && !registered) {
    io.stdout(`repo_id=${repoId} is not configured for the Runner.`);
    return 0;
  }

  const nextIds = action === "remove" ? repoIds.filter((id) => id !== repoId)
    : registered ? repoIds : [...repoIds, repoId];
  if (action === "add") {
    DelegationRunnerRepoIdSchema.parse(repoId);
    const roots = await Promise.all(config.repos.map(repo => canonicalizeForCompare(repo.root)));
    const exposure = await configExposureIssue(configPath, roots);
    if (exposure) throw new CliError(exposure.message);
    const projectIssue = runnerProjectIdIssue(config, nextIds);
    if (projectIssue) throw new CliError(projectIssue.message);
    for (const id of enable ? nextIds : [repoId]) {
      const issue = runnerRepoIssue(config, id);
      if (issue) throw new CliError(issue.message);
    }
    if (registered && (!enable || (config.delegation_runner?.enabled && config.delegation_runner.control_plane))) {
      io.stdout(`repo_id=${repoId} is already configured for the Runner.`);
      return 0;
    }
  }

  // Preserve the validated input rather than persisting schema defaults or
  // legacy policy migrations in unrelated fields.
  const rawConfig = document as RepoReaderConfigDocument;
  const next: RepoReaderConfigDocument = {
    ...rawConfig,
    delegation_runner: {
      ...rawConfig.delegation_runner,
      repos: nextIds,
      ...(enable ? {
        enabled: true,
        control_plane: rawConfig.delegation_runner?.control_plane ?? { executable: planeBinary("codex-control-plane-mcp", io.env) }
      } : {})
    }
  };
  if (action === "remove" && !nextIds.length && next.delegation_runner?.enabled) next.delegation_runner.enabled = false;
  await writeConfigAtomic(configPath, next);
  io.stdout(action === "add"
    ? `Added repo_id=${repoId} to the Runner.`
    : `Removed repo_id=${repoId} from the Runner.`);
  if (enable) io.stdout("Enabled the Runner for all listed repositories.");
  io.stdout("Restart the Runner, worker and MCP server to apply the change.");
  return 0;
}

function normalizeCommand(args: string[]): { name?: string; args: string[] } {
  const grouped = args[0] === "config" || args[0] === "mcp";
  const [name, ...rest] = grouped ? args.slice(1) : args;
  if (grouped && !["doctor", "list", "add", "mode", "remove", "check"].includes(name)) {
    throw new CliError(`Unknown ${args[0]} command "${name ?? ""}".\n${usage}`);
  }
  // pnpm forwards the separator in `pnpm run add/remove -- ...`.
  if ((name === "add" || name === "remove") && rest[0] === "--") {
    return { name, args: rest.slice(1) };
  }
  return { name, args: rest };
}

function parseGlobalArgs(argv: string[]): { args: string[]; configOverride?: string } {
  const args: string[] = [];
  let configOverride: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (configOverride !== undefined && (arg === "--config" || arg.startsWith("--config="))) {
      throw new CliError("Duplicate option: --config.");
    }
    if (arg === "--config") {
      const value = argv[index + 1];
      if (!value || value.startsWith("--")) {
        throw new CliError("Missing value for --config.");
      }
      configOverride = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      configOverride = arg.slice("--config=".length);
      if (!configOverride) {
        throw new CliError("Missing value for --config.");
      }
      continue;
    }
    args.push(arg);
  }
  return { args, configOverride };
}

function parseAddArgs(args: string[]): AddOptions {
  const options: AddOptions = { allowNonGit: false };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === "--allow-non-git") {
      options.allowNonGit = true;
      continue;
    }
    if (arg === "--read" || arg === "--write" || arg === "--ship") {
      options.mode = parsePermissionMode(arg.slice(2));
      continue;
    }
    if (arg === "--mode") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --mode.");
      }
      options.mode = parsePermissionMode(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--mode=")) {
      options.mode = parsePermissionMode(arg.slice("--mode=".length));
      continue;
    }
    if (arg === "--id") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --id.");
      }
      options.repoIdOverride = value;
      index += 1;
      continue;
    }
    if (arg === "--name") {
      const value = args[index + 1];
      if (!value) {
        throw new CliError("Missing value for --name.");
      }
      options.displayNameOverride = value;
      index += 1;
      continue;
    }
    if (arg.startsWith("--")) {
      throw new CliError(`Unknown option: ${arg}`);
    }
    if (options.path) {
      throw new CliError(`Unexpected extra argument: ${arg}`);
    }
    options.path = arg;
  }

  return options;
}

function parsePermissionMode(value: string): PermissionMode {
  if (value === "read" || value === "write" || value === "ship") {
    return value;
  }
  throw new CliError(`Invalid mode "${value}". Use read, write, or ship.`);
}

async function resolvePermissionMode(options: AddOptions, io: CliIo): Promise<PermissionMode> {
  if (options.mode) {
    return options.mode;
  }
  if (io.stdin?.isTTY) {
    const rl = createInterface({ input: io.stdin, output: process.stdout });
    try {
      const answer = await rl.question("Permission mode? [read/write/ship] (read): ");
      const normalized = answer.trim().toLowerCase();
      return normalized ? parsePermissionMode(normalized) : "read";
    } finally {
      rl.close();
    }
  }
  return "read";
}

async function inferDisplayName(root: string): Promise<string> {
  const packageName = await readPackageName(root);
  if (packageName) {
    return packageName;
  }
  return basename(root);
}

async function readPackageName(root: string): Promise<string | undefined> {
  const packageJsonPath = join(root, "package.json");
  try {
    const raw = await readFile(packageJsonPath, "utf8");
    const parsed = JSON.parse(raw) as { name?: unknown };
    if (typeof parsed.name === "string" && parsed.name.trim().length > 0) {
      return parsed.name.trim();
    }
    return undefined;
  } catch (error) {
    if (isNotFoundError(error)) {
      return undefined;
    }
    throw error;
  }
}

function normalizeRepoId(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

async function canonicalizeForCompare(root: string): Promise<string> {
  const resolved = resolve(root);
  try {
    return await realpath(resolved);
  } catch (error) {
    if (isNotFoundError(error)) {
      return resolved;
    }
    throw error;
  }
}

async function looksLikeGitRepository(root: string): Promise<boolean> {
  try {
    await stat(join(root, ".git"));
    return true;
  } catch (error) {
    if (isNotFoundError(error)) {
      return false;
    }
    throw error;
  }
}

function defaultIo(): CliIo {
  return {
    installationRoot: fileURLToPath(new URL("../../", import.meta.url)),
    cwd: process.cwd(),
    env: process.env,
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    stdin: process.stdin
  };
}

class CliError extends Error {}

if (isDirectCliEntry(import.meta.url, process.argv[1])) {
  const code = await runConnectGptCli(process.argv.slice(2));
  process.exitCode = code;
}
