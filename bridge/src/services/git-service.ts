import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readlink, realpath } from "node:fs/promises";
import { dirname, join, posix } from "node:path";
import { sha256 } from "../runtime/sha256.js";
import { DEFAULT_LIMITS } from "../policies/limits.js";
import { delegationControlArtifactGitExcludes, isDelegationControlArtifact } from "../policies/delegation-control-artifacts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hasFsErrorCode } from "../runtime/fs-helpers.js";
import { checkParents, validateRepoPath } from "./path-sandbox.js";
import { runGitBounded } from "./git-exec.js";
import { exactBranchSha, localSourceRef } from "./git-refs.js";

const STATUS_LIMIT = 16 * 1024 * 1024;
const SMALL_GIT_LIMIT = 1024 * 1024;

export function isGitEvidenceError(error: unknown): boolean {
  return error instanceof RepoReaderError
    ? ["GIT_ERROR", "SIZE_LIMIT_EXCEEDED", "PATH_TRAVERSAL_REJECTED", "ABSOLUTE_PATH_REJECTED"].includes(error.code)
    : hasFsErrorCode(error, "ENOENT", "EACCES", "EPERM");
}

export type GitPathState = {
  path: string;
  exists: boolean;
  kind: "file" | "symlink" | "missing" | "other";
  content_sha256: string;
  index_sha256?: string;
  executable?: boolean;
};

export function gitPathStateChanged(
  baseline: GitPathState | undefined,
  current: GitPathState | undefined,
  indexed: boolean
): boolean {
  if (!baseline || !current) return false;
  return baseline.exists !== current.exists
    || baseline.kind !== current.kind
    || baseline.content_sha256 !== current.content_sha256
    || (indexed && (baseline.index_sha256 !== current.index_sha256 || baseline.executable !== current.executable));
}

export class GitService {
  constructor(private readonly root: string) {}

  async status() {
    const [branch, headSha, porcelain] = await Promise.all([
      this.gitText(["rev-parse", "--abbrev-ref", "HEAD"], SMALL_GIT_LIMIT),
      this.gitText(["rev-parse", "HEAD"], SMALL_GIT_LIMIT),
      this.gitText(["status", "--porcelain=v1", "-z", "--untracked-files=all", "--", ".", ...delegationControlArtifactGitExcludes()], STATUS_LIMIT)
    ]);
    const files = await this.statusPaths(parseStatus(porcelain)
      .filter((file) => !isDelegationControlArtifact(file.path) && !isDelegationControlArtifact(file.original_path ?? "")));
    const counts: Record<string, number> = {};
    for (const file of files) {
      const key = `${file.index}${file.worktree}`.trim() || "clean";
      counts[key] = (counts[key] ?? 0) + 1;
    }
    return { branch: branch.trim(), head_sha: headSha.trim(), clean: files.length === 0, files, counts };
  }

  async committedPathsSince(base: string, head: string): Promise<string[] | undefined> {
    if (base === head) return [];
    // Any commit reachable only from the baseline means HEAD rewrote or left its history.
    const env = { PATH: process.env.PATH ?? "", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
    if (await this.gitText(["rev-list", "-1", `${head}..${base}`, "--"], SMALL_GIT_LIMIT, env)) return undefined;
    // Inspect each commit, not just the net diff: a later revert must not hide a path.
    const paths = await this.gitText([
      "log", "--format=", "--no-show-signature", "--name-only", "--no-renames", "--diff-merges=first-parent",
      "-z", `${base}..${head}`, "--"
    ], STATUS_LIMIT, env);
    return [...new Set(paths.split("\0").filter(Boolean))].sort();
  }

  async aheadBehind(originBranch?: string, sourceRef = "HEAD", remote = "origin") {
    // Partial clones must not fetch missing objects to answer this local query.
    const env = { PATH: process.env.PATH ?? "", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "" };
    const git = (args: string[]) => this.gitText(args, SMALL_GIT_LIMIT, env);
    const source_ref = localSourceRef(sourceRef);
    const branch = originBranch ?? (source_ref === "HEAD"
      ? (await git(["branch", "--show-current"])).trimEnd() : source_ref.slice("refs/heads/".length));
    if (!branch) {
      throw new RepoReaderError("GIT_ERROR", "HEAD is detached; specify origin_branch to compare against.");
    }

    const originRef = `refs/remotes/${remote}/${branch}`;
    const source_sha = source_ref === "HEAD"
      ? (await git(["rev-parse", "--verify", "HEAD^{commit}"])).trim()
      : await exactBranchSha(source_ref, git);
    const remote_sha = await exactBranchSha(originRef, git);
    const counts = await git(["rev-list", "--left-right", "--count", `${source_sha}...${remote_sha}`, "--"]);
    const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
    return { source_ref, source_sha, origin_ref: originRef, remote_sha, ahead, behind };
  }

  async diff(options: {
    base?: string;
    compare?: string;
    staged?: boolean;
    unstaged?: boolean;
    paths?: string[];
    max_bytes?: number;
    context_lines?: number;
    max_files?: number;
  }, statusFiles?: readonly StatusFile[]) {
    const requestedPaths = options.paths?.map(validateRepoPath);
    const readsWorktree = !options.staged && !(options.base && options.compare);
    if (readsWorktree && requestedPaths) await this.assertWorktreePaths(requestedPaths);
    const candidatePaths = requestedPaths ?? await this.diffPathNames(options);
    const totalFileCount = candidatePaths.length;
    const selectedPaths = options.max_files ? candidatePaths.slice(0, options.max_files) : candidatePaths;
    const fileLimitTruncated = selectedPaths.length < totalFileCount;
    if (selectedPaths.length === 0) {
      return {
        base: options.base, compare: options.compare, staged: options.staged, unstaged: options.unstaged,
        files: [], total_file_count: totalFileCount, truncated: fileLimitTruncated,
        truncation_reason: fileLimitTruncated ? "max_files" as const : undefined,
        warnings: fileLimitTruncated ? [`Diff limited to ${selectedPaths.length} of ${totalFileCount} changed paths by max_files.`] : []
      };
    }
    const args = this.diffArgs(options, false);
    if (requestedPaths || fileLimitTruncated) {
      const expandedPaths = expandRenamePaths(selectedPaths, statusFiles ?? (await this.status()).files);
      args.push("--", ...expandedPaths);
      if (readsWorktree) {
        // A pathspec can select descendants: check Git's actual paths, not
        // just the requested directory, before reading worktree hunks.
        await this.assertWorktreePaths(await this.diffPathNames(options, expandedPaths));
      }
    } else {
      args.push("--", ".", ...delegationControlArtifactGitExcludes());
      if (readsWorktree) await this.assertWorktreePaths(candidatePaths);
    }
    const maxBytes = Math.min(options.max_bytes ?? DEFAULT_LIMITS.max_diff_bytes, DEFAULT_LIMITS.max_diff_bytes);
    const result = await runGitBounded({
      root: this.root,
      args,
      max_stdout_bytes: maxBytes,
      allow_stdout_truncation: true
    });
    const files = parseDiff(result.stdout).filter(
      (file) => !isDelegationControlArtifact(file.path) && !isDelegationControlArtifact(file.original_path ?? "")
    );
    const truncated = fileLimitTruncated || result.stdout_truncated;
    const reasons = [fileLimitTruncated ? "max_files" : undefined, result.stdout_truncated ? "max_bytes" : undefined].filter(Boolean);
    return {
      base: options.base,
      compare: options.compare,
      staged: options.staged,
      unstaged: options.unstaged,
      files,
      total_file_count: totalFileCount,
      truncated,
      truncation_reason: reasons.length === 0 ? undefined : reasons.join("+") as "max_files" | "max_bytes" | "max_files+max_bytes",
      warnings: [
        ...(fileLimitTruncated ? [`Diff limited to ${selectedPaths.length} of ${totalFileCount} changed paths by max_files.`] : []),
        ...(result.stdout_truncated ? [`Diff content truncated by max_bytes (${maxBytes}); Git completed successfully.`] : [])
      ]
    };
  }

  async pathStates(paths: readonly string[], includeIndex = false): Promise<GitPathState[]> {
    const normalized = [...new Set(paths.map(validateRepoPath))].sort((a, b) => a.localeCompare(b));
    if (normalized.length === 0) return [];
    await this.assertWorktreePaths(normalized);
    const root = await realpath(this.root);
    const indexEntries = includeIndex ? await this.indexEntries(normalized) : undefined;
    const states: GitPathState[] = [];
    for (const path of normalized) {
      const state = await this.pathState(root, path, includeIndex);
      if (indexEntries) {
        state.index_sha256 = sha256((indexEntries.get(path) ?? []).join("\0"));
      }
      states.push(state);
    }
    return states;
  }

  async worktreeFingerprint(statusFiles?: readonly StatusFile[]): Promise<string> {
    const files = statusFiles ?? (await this.status()).files;
    const paths = files.flatMap(({ original_path, path }) => original_path ? [original_path, path] : [path]);
    // Never follow a trailing separator into an opaque checkout or junction.
    // Its presence matters, but its contents aren't part of this worktree.
    const visible = paths.filter((path) => !path.startsWith(".chatgpt/"));
    if (visible.length === 0) return "clean";
    const states = await this.pathStates(visible.filter(path => !path.endsWith("/")));
    const hash = createHash("sha256");
    for (const boundary of visible.filter(path => path.endsWith("/")).sort()) hash.update(boundary).update("\0");
    for (const state of states) hash.update(JSON.stringify(state)).update("\0");
    return hash.digest("hex");
  }

  private async indexEntries(paths: readonly string[]): Promise<Map<string, string[]>> {
    const selected = new Set(paths);
    const entries = new Map<string, string[]>();
    const output = await this.gitText(["ls-files", "--stage", "-z"], STATUS_LIMIT);
    for (const entry of output.split("\0")) {
      const tab = entry.indexOf("\t");
      if (tab === -1) continue;
      const path = entry.slice(tab + 1);
      if (!selected.has(path)) continue;
      const stages = entries.get(path) ?? [];
      stages.push(entry.slice(0, tab));
      entries.set(path, stages);
    }
    return entries;
  }

  private async pathState(root: string, path: string, includeIndex: boolean): Promise<GitPathState> {
    const absolute = join(root, path);
    let kind: GitPathState["kind"] = "file";
    let contentSha: string;
    let executable: boolean | undefined;
    try {
      // An old baseline path may now be under a symlink. Git treats the
      // original child as absent; do not read through the replacement.
      const parent = dirname(absolute);
      const stat = path === "." || await realpath(parent) === parent ? await lstat(absolute) : undefined;
      if (stat === undefined) return missingPathState(path);
      if (stat.isSymbolicLink()) {
        kind = "symlink";
        const target = await readlink(absolute, "buffer");
        contentSha = sha256(target);
      } else if (stat.isFile()) {
        if (includeIndex) executable = Boolean(stat.mode & 0o100);
        contentSha = await hashFile(absolute);
      } else {
        kind = "other";
        contentSha = sha256(`other:${stat.mode}:${stat.size}`);
      }
    } catch (error) {
      if (!hasFsErrorCode(error, "ENOENT", "ENOTDIR")) throw error;
      return missingPathState(path);
    }
    return {
      path,
      exists: true,
      kind,
      content_sha256: contentSha,
      ...(executable === undefined ? {} : { executable })
    };
  }

  private async assertWorktreePaths(paths: readonly string[]) {
    // Git walks tracked files even after a directory becomes a separate
    // checkout. Check each parent once per operation, never cache a grant.
    const parents = new Set(paths.map(path => posix.dirname(path)));
    for (const parent of parents) {
      if (parent !== ".") await checkParents(this.root, validateRepoPath(parent) + "/_", "allow_missing");
    }
  }

  private async statusPaths(files: StatusFile[]) {
    const checked = new Map<string, string | undefined>();
    const seen = new Set<string>();
    const visible: StatusFile[] = [];
    for (const file of files) {
      if (file.index !== "?") {
        visible.push(file);
        continue;
      }
      // Git normally lists an untracked checkout as "dir/". A partial or
      // stale .git marker or Windows junction can make Git enumerate its
      // contents instead. Collapse only untracked descendants to the boundary.
      const parent = posix.dirname(file.path);
      if (parent !== "." && !checked.has(parent)) {
        try {
          await this.assertWorktreePaths([file.path]);
          checked.set(parent, undefined);
        } catch (error) {
          const boundary = error instanceof RepoReaderError && error.diagnostics.opaque_parent;
          if (typeof boundary !== "string") throw error;
          checked.set(parent, boundary + "/");
        }
      }
      const path = checked.get(parent) ?? file.path;
      if (!seen.has(path)) visible.push({ ...file, path });
      seen.add(path);
    }
    // Never hide an overlapping tracked change or an index entry.
    await this.assertWorktreePaths(files.filter(file => file.index !== "?")
      .flatMap(({ path, original_path }) => original_path ? [path, original_path] : [path]));
    return visible;
  }

  private async diffPathNames(options: { base?: string; compare?: string; staged?: boolean }, paths?: string[]): Promise<string[]> {
    const args = this.diffArgs(options, true);
    args.push("--", ...paths ?? [".", ...delegationControlArtifactGitExcludes()]);
    const text = await this.gitText(args, STATUS_LIMIT);
    return [...new Set(text.split("\0").filter(Boolean).filter((path) => !isDelegationControlArtifact(path)))].sort((a, b) => a.localeCompare(b));
  }

  private diffArgs(options: { base?: string; compare?: string; staged?: boolean; context_lines?: number }, namesOnly: boolean): string[] {
    if (options.base?.startsWith("-") || options.compare?.startsWith("-")) {
      throw new RepoReaderError("VALIDATION_ERROR", "Expected Git revisions, not command options.");
    }
    const args = ["diff", "--no-ext-diff", "--no-textconv", "--submodule=short", "--find-renames"];
    if (namesOnly) args.push("--name-only", "-z");
    else args.push(`--unified=${options.context_lines ?? 3}`);
    if (options.staged) args.push("--cached");
    if (options.base && options.compare) args.push(`${options.base}...${options.compare}`);
    else if (options.base) args.push(options.base);
    return args;
  }

  private async gitText(args: string[], maxBytes: number, env?: NodeJS.ProcessEnv): Promise<string> {
    const result = await runGitBounded({ root: this.root, args, max_stdout_bytes: maxBytes, env });
    return result.stdout;
  }

}

function missingPathState(path: string): GitPathState {
  return { path, exists: false, kind: "missing", content_sha256: sha256("missing") };
}

async function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => {
      hash.update(chunk);
    });
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

type StatusFile = { path: string; original_path?: string; index: string; worktree: string };
type DiffFile = { path: string; original_path?: string; status?: string; hunks: string[] };

function expandRenamePaths(paths: readonly string[], files: readonly StatusFile[]): string[] {
  const selected = new Set(paths);
  const expanded = new Set(paths);
  for (const { path, original_path } of files) {
    if (original_path && (selected.has(path) || selected.has(original_path))) {
      expanded.add(path);
      expanded.add(original_path);
    }
  }
  return [...expanded].sort((left, right) => left.localeCompare(right));
}

function parseStatus(porcelain: string): StatusFile[] {
  const fields = porcelain.split("\0");
  const files: StatusFile[] = [];
  for (let offset = 0; offset < fields.length - 1; offset += 1) {
    const entry = fields[offset];
    const index = entry[0];
    const worktree = entry[1];
    const path = entry.slice(3);
    const renamed = index === "R" || index === "C" || worktree === "R" || worktree === "C";
    // In the NUL-delimited format Git puts the destination first.
    files.push({ index, worktree, path, ...(renamed ? { original_path: fields[++offset] } : {}) });
  }
  return files;
}

function parseDiff(diff: string): DiffFile[] {
  const files: DiffFile[] = [];
  let current: DiffFile | undefined;
  let currentHunk: string[] = [];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) {
      if (current) {
        if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
        files.push(current);
      }
      current = { path: diffHeaderPath(line), hunks: [] };
      currentHunk = [];
      continue;
    }
    if (!current) continue;
    if (line.startsWith("rename from ")) { current.original_path = unquoteGitPath(line.slice(12)); current.status = "renamed"; continue; }
    if (line.startsWith("rename to ")) { current.path = unquoteGitPath(line.slice(10)); current.status = "renamed"; continue; }
    if (line.startsWith("new file mode ")) { current.status = "added"; continue; }
    if (line.startsWith("deleted file mode ")) { current.status = "deleted"; continue; }
    if (line.startsWith("@@")) {
      current.status ??= "modified";
      if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
      currentHunk = [line];
      continue;
    }
    if (currentHunk.length) currentHunk.push(line);
  }
  if (current) {
    if (currentHunk.length) current.hunks.push(currentHunk.join("\n"));
    files.push(current);
  }
  return files;
}

function diffHeaderPath(line: string): string {
  const header = line.slice("diff --git ".length);
  const quoted = / "(b\/(?:[^"\\]|\\.)*)"$/.exec(header);
  if (quoted) return unquoteGitPath(quoted[0].slice(1)).slice(2);
  const quotedSource = /^"(?:[^"\\]|\\.)*" b\/(.+)$/.exec(header);
  if (quotedSource) return quotedSource[1];
  // For identical unquoted paths, the real separator is at the midpoint,
  // even if the filename itself contains " b/".
  const middle = (header.length - 1) / 2;
  if (header.startsWith("a/") && header.slice(middle, middle + 3) === " b/" &&
      header.slice(2, middle) === header.slice(middle + 3)) return header.slice(middle + 3);
  return /^a\/.+? b\/(.+)$/.exec(header)?.[1] ?? "unknown";
}

function unquoteGitPath(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path;
  const escapes: Record<string, string> = { a: "\x07", b: "\b", t: "\t", n: "\n", v: "\v", f: "\f", r: "\r" };
  const bytes = path.slice(1, -1).matchAll(/\\([0-7]{3}|.)|[^\\]+/g);
  return Buffer.concat([...bytes].map(([token, escaped]) => {
    if (!escaped) return Buffer.from(token);
    return escaped.length === 3 ? Buffer.from([Number.parseInt(escaped, 8)]) : Buffer.from(escapes[escaped] ?? escaped);
  })).toString("utf8");
}
