import { mkdtemp, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { readConfigDocument } from "../src/config/store.js";
import { writeConfigAtomic } from "../src/config/writer.js";

async function fixture(name = "config.local.toml") {
  return join(await mkdtemp(join(tmpdir(), "config-write-")), name);
}

test("edits membership and mode without losing comments, unrelated settings, BOM or CRLF", async () => {
  const path = await fixture();
  const source = [
    "\ufeff# 中文说明",
    "[[repos]] # registered",
    "repo_id = 'x'",
    "root = 'C:\\src\\#name' # path note",
    "display_name = '''multi",
    "[[repos]]",
    "line'''",
    "[repos.writes] # override",
    "enabled = true",
    "[repos.operations]",
    "enabled = false # old restriction",
    "[delegation_runner] # group",
    "repos = [",
    "  'x', # membership",
    "] # end list",
    "max_concurrent_tasks   =   2 # cap",
    "[limits]",
    "max_files = 42  # unrelated   "
  ].join("\r\n");
  const repo = { repo_id: "x", display_name: "multi\r\n[[repos]]\r\nline", root: "C:\\src\\#name", mode: "ship" as const };
  const added = { repo_id: "y", display_name: "'quoted' \" #名称", root: "C:\\my folder\\demo", mode: "write" as const };
  const runner = { repos: ["x", "y"], enabled: true, max_concurrent_tasks: 2, control_plane: { executable: "D:\\bin\\plane.exe" } };
  const config = { repos: [repo, added], delegation_runner: runner, limits: { max_files: 42 } };
  await writeFile(path, source, { mode: 0o600 });
  await writeConfigAtomic(path, config);
  expect(await readConfigDocument(path)).toEqual(config);
  const result = await readFile(path, "utf8");
  expect(result.startsWith("\ufeff# 中文说明")).toBe(true);
  expect(result).toContain('[[repos]] # registered\r\nmode = "ship"\r\n');
  expect(result).toContain("display_name = '''multi\r\n[[repos]]\r\nline'''\r\n");
  expect(result).toContain("root = 'C:\\src\\#name' # path note");
  expect(result).toContain("max_concurrent_tasks   =   2 # cap\r\n[limits]\r\nmax_files = 42  # unrelated   ");
  expect(result).not.toMatch(/(?<!\r)\n/);
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o600);

  const after = { ...config, repos: [{ ...added, mode: "read" as const }], delegation_runner: { ...runner, repos: [], enabled: false } };
  await writeConfigAtomic(path, after);
  expect(await readConfigDocument(path)).toEqual(after);
  const removed = await readFile(path, "utf8");
  for (const note of ["registered", "path note", "override", "old restriction", "group", "membership", "end list"]) {
    expect(removed).toContain("# " + note);
  }
  expect(removed).not.toContain("#name");
});

test("refuses unsupported inline editing instead of silently rewriting the document", async () => {
  const path = await fixture();
  const source = "repos = [{repo_id='x', root='/x', mode='read'}] # keep\n";
  await writeFile(path, source);
  await expect(writeConfigAtomic(path, { repos: [{ repo_id: "x", root: "/x", mode: "ship" }] }))
    .rejects.toThrow(/Cannot safely edit/);
  expect(await readFile(path, "utf8")).toBe(source);
});

test("edits dotted keys and large lists, keeping comments but not quoted # data", async () => {
  const path = await fixture();
  const list = Array.from({ length: 1000 }, (_, i) => `  "x${i}#private", # keep ${i}\n`).join("");
  await writeFile(path, [
    `delegation_runner.repos = [\n${list}] # end`,
    "delegation_runner.max_concurrent_tasks = 2",
    "[[repos]]",
    "repo_id = 'x'",
    "root = '/a'",
    'display_name = """a \\" #data\n[[repos]]\nend"""" # name',
    "writes.allowed_globs = ['#path'] # policy"
  ].join("\n"));
  const config = {
    repos: [{ repo_id: "x", root: "/a", mode: "ship" as const, display_name: 'a " #data\n[[repos]]\nend"' }],
    delegation_runner: { enabled: true, repos: ["x"], max_concurrent_tasks: 2 }
  };
  await writeConfigAtomic(path, config);
  expect(await readConfigDocument(path)).toEqual(config);
  const result = await readFile(path, "utf8");
  expect(result.match(/# keep /g)).toHaveLength(1000);
  expect(result).toContain("# end");
  expect(result).toContain("# policy");
  expect(result).not.toMatch(/#private|#path/);
});

test.each(["config.local.json", "config.local.toml"])("adds and removes the last repo in %s", async name => {
  const path = await fixture(name);
  const repo = { repo_id: "x", root: "/x", mode: "ship" as const };
  await writeConfigAtomic(path, { repos: [] });
  await writeConfigAtomic(path, { repos: [repo], delegation_runner: { repos: ["x"] } });
  expect(await readConfigDocument(path)).toEqual({ repos: [repo], delegation_runner: { repos: ["x"] } });
  await writeConfigAtomic(path, { repos: [], delegation_runner: { repos: [] } });
  expect(await readConfigDocument(path)).toMatchObject({ delegation_runner: { repos: [] } });
});

test.skipIf(process.platform === "win32")("does not change a linked config's state identity", async () => {
  const path = await fixture();
  const link = path + ".link.toml";
  await writeFile(path, "repos = []");
  await symlink(path, link);
  await expect(writeConfigAtomic(link, { repos: [] })).rejects.toThrow(/real config file/);
  expect(await readFile(link, "utf8")).toBe("repos = []");
});
