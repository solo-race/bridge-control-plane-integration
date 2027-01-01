import { readFileSync } from "node:fs";

// Capture the installed artifact once per process, before any lazy imports.
export const BUILD: {
  version: string; release: string | null; sha: string | null; dirty: boolean | null; built_at: string | null;
} = import.meta.url.endsWith(".ts")
  ? { version: "0.0.0-source", release: null, sha: null, dirty: null, built_at: null }
  : JSON.parse(readFileSync(new URL("./build.json", import.meta.url), "utf8"));

export function print_version(): boolean {
  if (process.argv.length !== 3 || process.argv[2] !== "--version") return false;
  console.log(JSON.stringify(BUILD));
  return true;
}
