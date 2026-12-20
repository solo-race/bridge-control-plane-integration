import { RepoReaderError } from "../runtime/errors.js";
import { IgnoreEngine } from "./ignore-engine.js";
import type { PathSandbox } from "./path-sandbox.js";

const ignore = new IgnoreEngine();

export async function resolveReviewableFile(sandbox: PathSandbox, path: string, override?: boolean) {
  const resolved = await sandbox.resolve(path);
  const { repoPath, realRepoPath, stat } = resolved;
  if (!stat.isFile()) {
    throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a regular file: ${repoPath}`);
  }
  const paths = [repoPath, realRepoPath];
  if (paths.some((candidate) => ignore.isSensitiveCandidate(candidate))) {
    throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret candidate blocked: ${repoPath}`);
  }
  const excluded = paths.some((candidate) => ignore.isIgnored(candidate));
  if (excluded && !override) {
    throw new RepoReaderError("DEFAULT_EXCLUDE_BLOCKED", `Path is excluded by default: ${repoPath}`);
  }
  return { ...resolved, warnings: excluded ? [`Read default-excluded path with override: ${repoPath}`] : [] };
}
