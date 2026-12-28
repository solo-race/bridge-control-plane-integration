import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";

export class CliUsageError extends Error {}

export type RunCodexCliIo = {
  cwd?: string;
  stdout?: (line: string) => void;
  stderr?: (line: string) => void;
};

export function parseRunOptions(
  argv: string[],
  { valueOptions = [], flagOptions = [] }: { valueOptions?: string[]; flagOptions?: string[] }
) {
  const allowed = new Set(["--config", "--repo", "--run", ...valueOptions]);
  const values = new Map<string, string>();
  const flags = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index]!;
    if (!argument.startsWith("--")) {
      throw new CliUsageError(`Unexpected positional argument: ${argument}`);
    }

    const separator = argument.indexOf("=");
    const name = separator < 0 ? argument : argument.slice(0, separator);

    if (flagOptions.includes(name)) {
      if (separator >= 0) {
        throw new CliUsageError(`Option ${name} takes no value.`);
      }
      if (flags.has(name)) {
        throw new CliUsageError(`Duplicate option: ${name}`);
      }
      flags.add(name);
      continue;
    }

    if (!allowed.has(name)) {
      throw new CliUsageError(`Unknown option: ${name}`);
    }
    if (values.has(name)) {
      throw new CliUsageError(`Duplicate option: ${name}`);
    }

    let value: string;
    if (separator >= 0) {
      value = argument.slice(separator + 1);
    } else {
      const next = argv[index + 1];
      if (next === undefined || next.startsWith("-")) {
        throw new CliUsageError(`Missing value for ${name}.`);
      }
      value = next;
      index += 1;
    }
    if (!value || /[\0\r\n]/.test(value)) {
      throw new CliUsageError(`Invalid value for ${name}.`);
    }
    values.set(name, value);
  }

  return { values, flags };
}

export function runIdentity(values: Map<string, string>) {
  const repoId = requiredValue(values, "--repo");
  if (repoId.length > 200) {
    throw new CliUsageError("Invalid value for --repo.");
  }

  const runId = requiredValue(values, "--run");
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw new CliUsageError("Invalid value for --run.");
  }

  return { repoId, runId };
}

export function requiredValue(values: Map<string, string>, name: string): string {
  const value = values.get(name);
  if (value === undefined) {
    throw new CliUsageError(`Missing required option: ${name}.`);
  }
  return value;
}
