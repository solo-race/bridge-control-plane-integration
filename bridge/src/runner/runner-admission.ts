import { realpath } from "node:fs/promises";
import { runGitBounded } from "../services/git-exec.js";
import { isPathWithinRoot } from "../services/path-sandbox.js";
import type { RootRegistry } from "../services/root-registry.js";
import type { DiscoveredRun, DiscoveryPass } from "./runner-discovery.js";

type Checkout = { worktree: string; commonDir: string };

/**
 * Resolve the configured roots once, like the startup registry. Different
 * approved subdirectories can still share Git evidence. If Git cannot prove
 * isolation, that root can run alone but never alongside another run.
 */
export async function resolveCheckouts(registry: RootRegistry, repoIds: Iterable<string>): Promise<Map<string, Checkout>> {
  const checkouts = new Map<string, Checkout>();
  for (const repoId of repoIds) {
    try {
      const { stdout } = await runGitBounded({
        root: registry.get(repoId).root,
        args: ["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir"],
        max_stdout_bytes: 64 * 1024
      });
      const paths = stdout.replace(/\r?\n$/, "").split(/\r?\n/);
      if (paths.length !== 2) continue;
      const worktree = await realpath(paths[0]!);
      const commonDir = await realpath(paths[1]!);
      checkouts.set(repoId, { worktree, commonDir });
    } catch {
      // No checkout identity: retain serial behavior.
    }
  }
  return checkouts;
}

export function independentCheckouts(checkouts: ReadonlyMap<string, Checkout>, left: string, right: string): boolean {
  const a = checkouts.get(left);
  const b = checkouts.get(right);
  return a !== undefined && b !== undefined
    && a.commonDir !== b.commonDir
    && !isPathWithinRoot(a.worktree, b.worktree)
    && !isPathWithinRoot(b.worktree, a.worktree);
}

/** Preserve discovery's rotating order within each priority class. */
export function* admissionCandidates(pass: DiscoveryPass): Generator<DiscoveredRun> {
  for (const kind of ["recoverable", "queued"] as const) {
    for (const repo of pass.repos) {
      // A foreign lease can still be executing in this checkout.
      if (repo.skipped.some(({ reason }) => reason === "live_lease")) continue;
      const candidate = repo.candidates.find((run) => run.kind === kind);
      if (candidate !== undefined) yield candidate;
    }
  }
}
