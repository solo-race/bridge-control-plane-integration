import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// TEMP may contain a Windows 8.3 name. Derive all fixture paths from the
// same native spelling as the production project and state bindings.
export function fixture_directory(prefix: string): string {
  return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}

export function windows_short_path(cwd: string): string {
  return execFileSync("cmd.exe", ["/d", "/c", "for %I in (.) do @echo %~fsI"], { cwd, encoding: "utf8" }).trim();
}
