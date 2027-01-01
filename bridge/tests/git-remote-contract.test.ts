import { describe, expect, test } from "vitest";
import { GitFetchInputSchema, GitPullInputSchema, GitPushInputSchema } from "../src/contracts/git-remote.contract.js";

const repo = { repo_id: "fixture" };

describe("Git remote contracts", () => {
  test("push has no implicit destination or implicit force", () => {
    expect(GitPushInputSchema.safeParse(repo).success).toBe(false);
    const target = { ...repo, branch: "feature/release-1.2" };
    expect(GitPushInputSchema.parse(target)).toEqual(target);
    expect(GitPushInputSchema.safeParse({ ...target, force: "true" }).success).toBe(false);
    expect(GitPushInputSchema.safeParse({ ...target, force: true }).success).toBe(true);
    expect(GitPullInputSchema.parse(repo)).toEqual(repo);
    expect(GitFetchInputSchema.parse(repo)).toEqual(repo);
  });

  test("push accepts only HEAD or one exact local branch, never custom refspecs or revisions", () => {
    const target = { ...repo, branch: "publish" };
    for (const source_ref of ["HEAD", "local/版本", "refs/heads/local/版本"]) {
      expect(GitPushInputSchema.parse({ ...target, source_ref })).toEqual({ ...target, source_ref });
    }
    for (const source_ref of ["", "HEAD~1", "main:other", "--all", "refs/tags/main", "refs/remotes/origin/main",
      "refs/heads/", "refs/heads/refs/heads/main", "refs/heads/HEAD", "main\n", "x\0y", "../main", "*"]) {
      expect(GitPushInputSchema.safeParse({ ...target, source_ref }).success, source_ref).toBe(false);
    }
    expect(GitPushInputSchema.safeParse({ ...target, expected_source_sha: "abc" }).success).toBe(false);
  });

  test.each([GitFetchInputSchema, GitPullInputSchema, GitPushInputSchema])(
    "only accepts one short branch, a named remote and the defined options",
    schema => {
      const valid = { ...repo, remote: "upstream", branch: "team/feature-ü" };
      expect(schema.parse(valid)).toEqual(valid);
      for (const branch of [
        "", "HEAD", "--all", "-f", "refs/tags/v1", "refs/heads/foo", "+main", "main:other", ":main",
        "one two", "x\ny", "x\0y", "a..b", "../main", "/main", "main/", "a//b", ".hidden", "a.lock",
        "main^", "main~2", "@{-1}", "*", "$(pwd)"
      ]) {
        expect(schema.safeParse({ ...valid, branch }).success, branch).toBe(false);
      }
      for (const remote of ["", ".", "../repo", "/tmp/repo", "--mirror", "host:repo", "https://example.org", "one\ntwo"]) {
        expect(schema.safeParse({ ...valid, remote }).success, remote).toBe(false);
      }
      for (const extra of [{ args: ["--mirror"] }, { refspec: "+main:other" }, { token: "not-accepted" }]) {
        expect(schema.safeParse({ ...valid, ...extra }).success).toBe(false);
      }
    }
  );
});
