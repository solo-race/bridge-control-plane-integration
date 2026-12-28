import { AGENT_RUNNER_RUNS_DIR, AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { RepoReaderError } from "../runtime/errors.js";
import { formatUtcCodexRunTimestamp, slugifyLabel } from "./local-id.js";

export function runDirectory(runId: string): string {
  if (!AgentRunnerRunIdSchema.safeParse(runId).success) {
    throw new RepoReaderError("RUNNER_RUN_ID_INVALID", "Invalid agent runner run id.");
  }
  return `${AGENT_RUNNER_RUNS_DIR}/${runId}`;
}

export function codexRunPaths(runId: string) {
  const runDir = runDirectory(runId);
  return {
    runDir,
    promptPath: `${runDir}/PROMPT.md`,
    resultPath: `${runDir}/RESULT.md`,
    resultJsonPath: `${runDir}/RESULT.json`,
    manifestPath: `${runDir}/run.json`,
    reviewPath: `${runDir}/review.json`,
    acceptancePath: `${runDir}/user-acceptance.json`,
    reviewGatePath: `${runDir}/review-gate.json`
  };
}

export function runPaths(runId: string) {
  const paths = codexRunPaths(runId);
  return {
    run_dir: paths.runDir,
    prompt_path: paths.promptPath,
    legacy_result_path: paths.resultPath,
    result_json_path: paths.resultJsonPath,
    manifest_path: paths.manifestPath,
    status_path: `${paths.runDir}/runner.status.json`,
    events_path: `${paths.runDir}/runner.events.jsonl`,
    lock_path: `${paths.runDir}/runner.lock.json`,
    control_plane_path: `${paths.runDir}/runner.control-plane.json`
  };
}

export function createCodexRunId(title: string, date: Date): string {
  return `${formatUtcCodexRunTimestamp(date)}-${slugifyLabel(title, "codex-task", 80)}`;
}
