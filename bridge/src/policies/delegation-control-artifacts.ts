import { posix } from "node:path";

export const AGENT_RUNNER_RUNS_DIR = ".chatgpt/codex-runs";
const AGENT_RUN_PREFIX = `${AGENT_RUNNER_RUNS_DIR}/`;

const INTERNAL_RUN_FILES = new Set([
  "runner.session.json",
  "runner.attempt.json",
  "runner.failure.json",
  "runner.lock.json",
  "runner.lock.json.replace",
  "runner.control-plane.json",
  "runner.diff.json",
  "runner.answer-delivery.json",
  "runner.cancel.json",
  "runner.cancel.manual.json",
  "user-acceptance.json",
  "review.json",
  "review-gate.json"
]);

/**
 * Control artifacts that live beside the run directories rather than inside
 * one. The supervisor record carries the daemon publisher identity that gates
 * ownership of a repository, so generic read and write tools must not reach it.
 */
const INTERNAL_RUNS_ROOT_FILES: Record<string, true> = {
  ".runner-supervisor.json": true
};

const INTERNAL_REPLY_PATTERN = /^interactions\/turn-[0-9]{4}\.reply\.json(?:\.tmp-[^/]*)?$/;

export function delegationControlArtifactGitExcludes(): string[] {
  return [
    ...[...INTERNAL_RUN_FILES].flatMap((file) => [
      `:(exclude,glob)${AGENT_RUN_PREFIX}*/${file}`,
      `:(exclude,glob)${AGENT_RUN_PREFIX}*/${file}.tmp-*`
    ]),
    ...Object.keys(INTERNAL_RUNS_ROOT_FILES).flatMap((file) => [
      `:(exclude,glob)${AGENT_RUN_PREFIX}${file}`,
      `:(exclude,glob)${AGENT_RUN_PREFIX}${file}.tmp-*`
    ]),
    `:(exclude,glob)${AGENT_RUN_PREFIX}*/interactions/turn-*.reply.json`,
    `:(exclude,glob)${AGENT_RUN_PREFIX}*/interactions/turn-*.reply.json.tmp-*`
  ];
}

export function isDelegationControlArtifact(repoPath: string): boolean {
  const portablePath = repoPath.replaceAll("\\", "/").replace(/^\/+/, "");
  const normalized = posix.normalize(portablePath).replace(/^\.\//, "").toLowerCase();
  if (!normalized.startsWith(AGENT_RUN_PREFIX)) return false;

  const belowRunsRoot = normalized.slice(AGENT_RUN_PREFIX.length);
  if (!belowRunsRoot.includes("/")) {
    return Object.keys(INTERNAL_RUNS_ROOT_FILES).some(
      (file) => belowRunsRoot === file || belowRunsRoot.startsWith(`${file}.tmp-`)
    );
  }

  const relativeToRun = belowRunsRoot.split("/").slice(1).join("/");
  return [...INTERNAL_RUN_FILES].some(
    (file) => relativeToRun === file || relativeToRun.startsWith(`${file}.tmp-`)
  ) || INTERNAL_REPLY_PATTERN.test(relativeToRun);
}

// Run metadata can change while another task owns the worktree. Exclude it
// from dirty-file attribution, never from committed-path inspection.
export function isRunMetadata(path: string): boolean {
  return path.startsWith(AGENT_RUN_PREFIX)
    || path === ".chatgpt/operations/last-write.json"
    || path === ".chatgpt/operations/ledger.jsonl"
    || /^\.chatgpt\/validation\/(latest\.json|validation-[^/]+\/result\.json)$/.test(path);
}
