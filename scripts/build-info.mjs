import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const target = process.argv[2];
if (!["bridge", "control-plane"].includes(target)) {
  throw new Error("Usage: node scripts/build-info.mjs <bridge|control-plane>");
}
const output = new URL(`../${target}/dist/`, import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
function git(...args) {
  // Never inherit the identity of an enclosing checkout in a source archive.
  if (!existsSync(new URL("../.git", import.meta.url))) return null;
  const command = spawnSync("git", args, { cwd: root, encoding: "utf8", windowsHide: true });
  return command.status === 0 ? command.stdout.trim() : null;
}

const sha = git("rev-parse", "--verify", "HEAD");
const status = git("status", "--porcelain");
const dirty = status === null ? null : status !== "";
const tags = git("tag", "--points-at", "HEAD")?.split("\n")
  .filter(tag => /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.test(tag)) ?? [];
// A missing tag, ambiguous tag, dirty tree or unknown provenance is not a release.
const release = sha && dirty === false && tags.length === 1 ? tags[0].slice(1) : null;
const built_at = new Date().toISOString();
const version = release ?? `0.0.0-dev+${sha?.slice(0, 12) ?? "unknown"}${dirty ? ".dirty" : ""}`;
mkdirSync(output, { recursive: true });
const temporary = new URL(`.build-${randomUUID()}.tmp`, output);
try {
  writeFileSync(temporary, JSON.stringify({ version, release, sha, dirty, built_at }) + "\n", { flag: "wx" });
  renameSync(temporary, new URL("build.json", output));
} finally {
  rmSync(temporary, { force: true });
}
