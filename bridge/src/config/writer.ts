import { lstat, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify, TomlError } from "smol-toml";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import { parseConfigDocument } from "./document.mjs";
import { RepoReaderConfigSchema, type RepoReaderConfigDocument } from "./schema.js";

type Document = RepoReaderConfigDocument;
const unsupported = "Cannot safely edit this TOML layout without losing content. Edit it manually using [[repos]] and [delegation_runner].";

// smol-toml doesn't expose source ranges. Ask it for complete statements so
// headers inside multiline values can never be mistaken for real tables.
function* statements(source: string) {
  let text = "";
  for (const line of source.split(/(?<=\n)/)) {
    text += line;
    try {
      const value = parse(text);
      yield { text, value, key: Object.keys(value)[0] };
      text = "";
    } catch (error) {
      if (!(error instanceof TomlError)) throw error;
    }
  }
  if (text) throw new Error(unsupported);
}

// A # in a path or name is data: inserting a character after it changes
// the parsed statement. Keep only real comments from replaced statements.
function comments(text: string, value: unknown) {
  let result = "";
  for (let i = text.indexOf("#"); i !== -1; i = text.indexOf("#", i + 1)) {
    if (!isDeepStrictEqual(value, parse(text.slice(0, i + 1) + "x" + text.slice(i + 1)))) continue;
    const end = text.indexOf("\n", i);
    result += text.slice(0, i).match(/[ \t]*$/)![0] + text.slice(i, end === -1 ? text.length : end + 1);
    if (end === -1) break;
    i = end;
  }
  return result;
}

function editToml(source: string, previous: Document, next: Document): string {
  const oldRepos = previous.repos ?? [];
  const repos = new Map(next.repos?.map(repo => [repo.repo_id, repo]));
  const runner = next.delegation_runner;
  const before = previous.delegation_runner;
  const newline = source.includes("\r\n") ? "\r\n" : "\n";
  const encode = (obj: unknown) => stringify(obj).replaceAll("\n", newline);
  let output = "";
  let index = -1;
  let section = "top";
  for (const { text, value, key } of statements(source)) {
    if (!key) {
      output += text;
      continue;
    }
    const header = text.trimStart().startsWith("[");
    if (header) {
      if (key === "repos" && Array.isArray(value.repos)) {
        index++;
        section = "repo";
      } else if (key === "repos") {
        section = "policy";
      } else {
        section = key === "delegation_runner" && !Object.keys(value[key] as object).length ? "runner" : "other";
      }
    }

    const old = oldRepos[index];
    const repo = old && repos.get(old.repo_id);
    let replacement: string | undefined;
    let insert = "";
    if (section === "repo" || section === "policy") {
      const policy = header && section === "policy" ? Object.keys(value.repos as object)[0] : key;
      if (!repo || ((policy === "writes" || policy === "operations") && !repo[policy])) {
        replacement = "";
        if (header) section = "drop";
      } else if (header && !old.mode && repo.mode && section === "repo") {
        insert = encode({ mode: repo.mode });
      } else if (key === "mode" && repo.mode !== old.mode) {
        replacement = encode({ mode: repo.mode });
      }
    } else if (section === "drop" || (section === "top" && key === "repos" && !oldRepos.length && repos.size)) {
      replacement = "";
    } else if (section === "runner" && runner) {
      for (const field of ["enabled", "repos"] as const) {
        if (isDeepStrictEqual(runner[field], before?.[field])) continue;
        if (header && before?.[field] === undefined) insert += encode({ [field]: runner[field] });
        if (key === field) replacement = encode({ [field]: runner[field] });
      }
    }

    if (replacement === undefined) output += text;
    else {
      const kept = comments(text, value);
      output += kept ? replacement.trimEnd() + kept : replacement;
    }
    if (insert) output += (output.endsWith("\n") ? "" : newline) + insert;
  }

  const oldIds = new Set(oldRepos.map(repo => repo.repo_id));
  const added = [...repos.values()].filter(repo => !oldIds.has(repo.repo_id));
  const append = (obj: unknown) => {
    if (output && !output.endsWith("\n")) output += newline;
    if (output) output += newline;
    output += encode(obj);
  };
  if (added.length) append({ repos: added });
  if (runner && !before) append({ delegation_runner: runner });
  else if (runner?.control_plane && !before?.control_plane) append({ delegation_runner: { control_plane: runner.control_plane } });
  return output;
}

/** Caller holds the config edit lock from initial read through atomic rename. */
export async function writeConfig(configPath: string, config: Document): Promise<void> {
  const expected = RepoReaderConfigSchema.parse(config);
  const toml = configPath.toLowerCase().endsWith(".toml");
  let mode = 0o600;
  let source = "";
  try {
    // Replacing a symlink would silently change the realpath used for Plane
    // state and steering routes, while leaving the original grants intact.
    const entry = await lstat(configPath);
    if (entry.isSymbolicLink()) throw new Error("Edit the real config file with --config, not a symbolic link.");
    mode = entry.mode;
    if (toml) source = await readFile(configPath, "utf8");
  } catch (error) {
    if (!isNotFoundError(error)) throw error;
  }
  if (!toml) return atomicWriteFile(configPath, JSON.stringify(config, null, 2) + "\n", mode);

  const bom = source.startsWith("\ufeff") ? "\ufeff" : "";
  const result = source
    ? bom + editToml(source.slice(bom.length), parseConfigDocument(configPath, source) as Document, config)
    : stringify(config);
  try {
    const actual = RepoReaderConfigSchema.safeParse(parseConfigDocument(configPath, result));
    if (!actual.success || !isDeepStrictEqual(expected, actual.data)) throw new Error(unsupported);
  } catch (error) {
    if (error instanceof SyntaxError) throw new Error(unsupported);
    throw error;
  }
  await atomicWriteFile(configPath, result, mode);
}
