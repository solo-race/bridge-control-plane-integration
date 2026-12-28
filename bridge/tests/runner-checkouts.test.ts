import { execFile } from "node:child_process";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { independentCheckouts, resolveCheckouts } from "../src/runner/runner-admission.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { removeRepoFixture } from "./fixtures/repo-fixture.js";

test("only distinct, non-overlapping Git checkouts can share runner capacity", async () => {
  const dir = await mkdtemp(join(tmpdir(), "runner-checkouts-"));
  try {
    const ids = ["repo", "repo/a", "repo/b", "repo/nested", "other", "unverified", "linked"];
    const git = promisify(execFile);
    for (const id of ids) await mkdir(join(dir, id), { recursive: true });
    for (const id of ["repo", "repo/nested", "other"]) {
      await git("git", ["init", "--quiet", join(dir, id)]);
    }
    const repo = join(dir, "repo");
    await git("git", ["-C", repo, "-c", "user.name=Fixture", "-c", "user.email=test@example.com",
      "commit", "--allow-empty", "-m", "initial"]);
    await git("git", ["-C", repo, "worktree", "add", "--detach", join(dir, "linked")]);
    const registry = await RootRegistry.fromConfig({
      repos: ids.map((id) => ({ repo_id: id, display_name: id, root: join(dir, id) }))
    });
    const checkouts = await resolveCheckouts(registry, ids);
    expect(independentCheckouts(checkouts, "repo", "other")).toBe(true);
    expect(independentCheckouts(checkouts, "linked", "other")).toBe(true);
    expect(independentCheckouts(checkouts, "linked", "repo")).toBe(false);
    expect(independentCheckouts(checkouts, "repo", "repo")).toBe(false);
    expect(independentCheckouts(checkouts, "repo/a", "repo/b")).toBe(false);
    expect(independentCheckouts(checkouts, "repo", "repo/nested")).toBe(false);
    expect(independentCheckouts(checkouts, "repo/nested", "repo")).toBe(false);
    expect(independentCheckouts(checkouts, "repo", "unverified")).toBe(false);
  } finally {
    await removeRepoFixture(dir);
  }
});
