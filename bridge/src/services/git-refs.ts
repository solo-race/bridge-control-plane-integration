import { GitShaSchema, GitSourceRefSchema } from "../contracts/git-remote.contract.js";
import { RepoReaderError } from "../runtime/errors.js";

export function localSourceRef(source = "HEAD"): string {
  GitSourceRefSchema.parse(source);
  return source === "HEAD" || source.startsWith("refs/heads/") ? source : `refs/heads/${source}`;
}

// Match both the namespace and exact spelling, even on case-insensitive filesystems.
// A symbolic branch is not an authorization to push its target.
export async function exactBranchSha(ref: string, git: (args: string[]) => Promise<string>): Promise<string> {
  const line = await git(["for-each-ref", "--count=1", "--format=%(refname)%00%(symref)%00%(objecttype)%00%(objectname)", "--", ref]);
  const [name, target, type, sha] = line.trimEnd().split("\0");
  if (name !== ref || target || type !== "commit" || !GitShaSchema.safeParse(sha).success) {
    throw new RepoReaderError("GIT_ERROR", "Expected an existing, exact non-symbolic Git branch pointing to a commit.");
  }
  return sha;
}
