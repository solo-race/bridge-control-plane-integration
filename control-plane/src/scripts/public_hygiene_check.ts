import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, posix } from "node:path";

const ROOT = join(import.meta.dirname, "../..");
type Pattern = [label: string, pattern: RegExp];

// Do not embed the complete private literals in the files this check scans.
const privateContent: Pattern[] = [
  ["local Windows user path", /C:\\Users\\shan/i],
  ["local Codex projects path", /D:\\CodexProjects/i],
  ["local bot path", /D:\\Codex_TG_Bot/i],
  ["private tracker host", /yt\.omegafuture\.ru/i],
  ["private project profile A", new RegExp("Kadry" + "LO", "i")],
  ["private project profile B", new RegExp("Trico" + "lor", "i")],
  ["OpenAI style API key", /sk-[A-Za-z0-9_-]{12,}/],
  ["Bearer token", /Bearer [A-Za-z0-9._~+/=-]{12,}/],
];

const dangerousDefaults: Pattern[] = [
  ["dangerous sandbox default", /CODEX_MCP_DEFAULT_SANDBOX\s*=.*danger/i],
  ["never approval default", /CODEX_MCP_DEFAULT_APPROVAL_POLICY\s*=.*never/i],
  ["danger-full-access described as default", /default.*danger-full-access/i],
  ["approval never described as default", /default.*approval.*never/i],
];

const forbiddenFiles = new Set(["AGENTS.MD", "PLAN.MD", ".env"]);
const forbiddenRoots = [".codex/", "state/", "logs/", "work/", "dist/"];
const publicRoots = ["README.md", "README.ru.md", "docs/", ".env.example", "examples/"];

export function tracked_files(root: string): string[] {
  // Keep UTF-8 paths and embedded newlines intact, even with core.quotePath.
  return execFileSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", stdio: "pipe" })
    .split("\0").filter(Boolean);
}

function read_tracked_text(root: string, path: string): string | null {
  try {
    const data = readFileSync(join(root, path));
    return data.includes(0) ? null : data.toString("utf8");
  } catch {
    // A tracked file may have been removed from the working tree.
    return null;
  }
}

export function check_forbidden_paths(paths: string[]): string[] {
  const errors: string[] = [];
  for (const path of paths) {
    const normalized = path.replaceAll("\\", "/");
    const name = posix.basename(normalized);
    if (forbiddenFiles.has(normalized)) errors.push("forbidden tracked file: " + path);
    if (name.startsWith(".env.") && name !== ".env.example") errors.push("private env file is tracked: " + path);
    if (forbiddenRoots.some(root => normalized.startsWith(root))) errors.push("private generated path is tracked: " + path);
    if (/\.sqlite(?:3|-wal|-shm)?$/.test(normalized)) errors.push("SQLite state file is tracked: " + path);
  }
  return errors;
}

export function check_public_hygiene(root: string): string[] {
  const paths = tracked_files(root);
  const privateErrors: string[] = [];
  const defaultErrors: string[] = [];
  for (const path of paths) {
    const text = read_tracked_text(root, path);
    if (text === null) continue;
    for (const [label, pattern] of privateContent) {
      if (pattern.test(text)) privateErrors.push(label + " found in " + path);
    }
    if (publicRoots.some(prefix => path.startsWith(prefix))) {
      for (const [label, pattern] of dangerousDefaults) {
        if (pattern.test(text)) defaultErrors.push(label + " found in " + path);
      }
    }
  }
  return [...check_forbidden_paths(paths), ...privateErrors, ...defaultErrors];
}

export function main(root = ROOT): number {
  let errors: string[];
  try {
    errors = check_public_hygiene(root);
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 2;
  }
  if (errors.length) {
    console.log("Public hygiene check failed:");
    for (const error of errors) console.log("- " + error);
    return 1;
  }
  console.log("Public hygiene check passed.");
  return 0;
}

if (import.meta.main) process.exitCode = main();
