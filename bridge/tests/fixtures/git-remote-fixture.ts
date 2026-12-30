import { execFile } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, {
    cwd,
    env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1", GIT_ALLOW_PROTOCOL: "file" }
  });
  return stdout.trim();
}

export async function commitFile(root: string, text: string, path = "tracked.txt") {
  await writeFile(join(root, path), `${text}\n`);
  await git(root, "add", "--", path);
  await git(root, "commit", "-m", text);
  return git(root, "rev-parse", "HEAD");
}

async function setIdentity(root: string) {
  await git(root, "config", "user.name", "Git fixture");
  await git(root, "config", "user.email", "fixture@example.test");
}

/** A bare remote and two independent local worktrees, all under the caller's temporary directory. */
export async function createGitRemoteFixture(sandbox: string) {
  const peer = join(sandbox, "peer");
  const remote = join(sandbox, "remote.git");
  const root = join(sandbox, "worktree");
  await git(sandbox, "init", "-b", "main", peer);
  await setIdentity(peer);
  const base = await commitFile(peer, "base");
  await git(sandbox, "clone", "--bare", "--no-hardlinks", peer, remote);
  await git(sandbox, "clone", "--no-hardlinks", remote, root);
  // Keep pushes to the temporary bare repo independent of hard-link support,
  // just like the clones above. Git otherwise links quarantined objects.
  await git(remote, "config", "core.createObject", "rename");
  // Both the fixture's Git commands and the service must see the same checkout
  // bytes, even when Git for Windows enables core.autocrlf in its system config.
  await writeFile(join(root, ".git", "info", "attributes"), "* text eol=lf\n");
  await setIdentity(root);

  async function advanceRemote(text = "upstream", branch = "main", path?: string) {
    const sha = await commitFile(peer, text, path);
    await git(peer, "push", remote, `HEAD:refs/heads/${branch}`);
    return sha;
  }

  return { root, remote, base, advanceRemote };
}
