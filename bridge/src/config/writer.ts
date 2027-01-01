import { lstat, readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { parse, stringify } from "smol-toml";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import { parseConfigDocument } from "./document.mjs";
import { RepoReaderConfigSchema, type RepoReaderConfig, type RepoReaderConfigDocument } from "./schema.js";

type Document = RepoReaderConfigDocument;
const unsupported = "Cannot safely edit this TOML layout without losing content. Edit it manually using [[repos]] and [delegation_runner].";

// The document is already valid. Locate statement and comment spans in one
// pass; smol-toml still decodes the keys, including quoted and dotted ones.
function* statements(source: string) {
  let start = 0, depth = 0;
  let quote = "", comments = "";
  for (let i = 0; i < source.length; i++) {
    const char = source[i];
    if (quote) {
      if (quote[0] === '"' && char === "\\") i++;
      else if (source.startsWith(quote, i)) {
        i += quote.length - 1;
        // Multiline strings may close with up to two extra literal quotes.
        if (quote.length === 3) while (source[i + 1] === char) i++;
        quote = "";
      }
    } else if (char === '"' || char === "'") {
      quote = source.startsWith(char.repeat(3), i) ? char.repeat(3) : char;
      i += quote.length - 1;
    } else if (char === "#") {
      let at = i;
      while (source[at - 1] === " " || source[at - 1] === "\t") at--;
      const newline = source.indexOf("\n", i);
      i = newline < 0 ? source.length - 1 : newline;
      comments += source.slice(at, i + 1);
    } else if (char === "[" || char === "{") depth++;
    else if (char === "]" || char === "}") depth--;
    if (!quote && !depth && (source[i] === "\n" || i + 1 === source.length)) {
      const text = source.slice(start, i + 1);
      const value = parse(text);
      yield { text, comments, value, key: Object.keys(value)[0] };
      start = i + 1;
      comments = "";
    }
  }
  if (start !== source.length) throw new Error(unsupported);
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
  let dottedRunnerSeen = false;
  for (const { text, value, key, comments } of statements(source)) {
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
    const dotted = section === "top" && key === "delegation_runner" && text.split("=", 1)[0].includes(".");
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
    } else if (runner && (section === "runner" || dotted)) {
      const name = dotted ? Object.keys(value[key] as object)[0] : key;
      for (const field of ["enabled", "repos"] as const) {
        if (isDeepStrictEqual(runner[field], before?.[field])) continue;
        const line = (dotted ? "delegation_runner." : "") + encode({ [field]: runner[field] });
        if ((header || (dotted && !dottedRunnerSeen)) && before?.[field] === undefined) insert += line;
        if (name === field) replacement = line;
      }
      if (dotted) dottedRunnerSeen = true;
    }

    if (replacement === undefined) output += text;
    else output += comments ? replacement.trimEnd() + comments : replacement;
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
export async function writeConfigAtomic(
  configPath: string, config: Document, expected: RepoReaderConfig = RepoReaderConfigSchema.parse(config)
): Promise<void> {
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
