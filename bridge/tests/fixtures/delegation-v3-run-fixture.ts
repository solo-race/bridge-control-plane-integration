import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  DelegationRunManifestV3Schema, type DelegationTaskV3ToolInput
} from "../../src/contracts/delegation-v3.contract.js";
import type { AgentRunnerName } from "../../src/delegation/artifact-contracts.js";
import { codexRunPaths } from "../../src/services/codex-run-paths.js";
import { delegationTaskSha256V3 } from "../../src/services/delegation-v3-normalizer.js";
import { DelegationV3TaskService } from "../../src/services/delegation-v3-task-service.js";
import { PathSandbox } from "../../src/services/path-sandbox.js";
import { WritePolicy } from "../../src/services/write-policy.js";

export const runnerWrites = { enabled: true, allowed_globs: ["src/**", ".chatgpt/codex-runs/**"] };

type QueuedRunOptions = Omit<DelegationTaskV3ToolInput["runner"], "mode" | "requested_runner"> & {
  runner?: "codex_app_server" | "pi_rpc";
  repo_id?: string;
  created_at?: string;
};

export async function writeQueuedV3Run(root: string, runId: string, options: QueuedRunOptions = {}) {
  if (!existsSync(join(root, ".git"))) {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "pipe" });
    git("init", "--quiet");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "--allow-empty", "-m", "initial");
  }
  const { repo_id = "fixture", runner = "codex_app_server", created_at, ...rest } = options;
  const tasks = new DelegationV3TaskService(root, new PathSandbox(root), new WritePolicy(runnerWrites),
    () => new Date(created_at ?? "2026-07-19T00:00:00.000Z"));
  const { manifest_path } = await tasks.write({
    repo_id, run_id: runId, prompt: "Inspect the fixture.", authorization_scope: ["src/**"],
    runner: { requested_runner: runner, ...rest }
  });
  return DelegationRunManifestV3Schema.parse(JSON.parse(await readFile(join(root, manifest_path), "utf8")));
}

export async function writeHistoricalV3Run(root: string, runId: string, requested_runner?: AgentRunnerName) {
  const original = await writeQueuedV3Run(root, runId);
  const runner = requested_runner ? { mode: "queued" as const, requested_runner } : { mode: "manual" as const };
  const record = { ...original, task_kind: "technical_infrastructure", task: { ...original.task, runner } };
  record.task_sha256 = delegationTaskSha256V3(record.task);
  await writeFile(join(root, original.manifest_path), JSON.stringify(record));
  return record;
}

export function runnerStatusBinding(runId: string, manifestVersion: 1 | 2 | 3 = 1) {
  const paths = codexRunPaths(runId);
  return {
    manifest_version: manifestVersion,
    prompt_path: paths.promptPath,
    ...(manifestVersion === 3 ? {} : { legacy_result_path: paths.resultPath }),
    result_json_path: paths.resultJsonPath
  };
}
