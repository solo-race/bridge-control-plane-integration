import { access, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";
import { DelegationRunStore, runPaths } from "../src/delegation/run-store.js";
import { RunnerLockStore } from "../src/delegation/runner-lock-store.js";
import { DelegationSupervisorStore } from "../src/delegation/supervisor-store.js";
import { DelegationGateService } from "../src/services/delegation-gate-service.js";
import { countLineageChildren } from "../src/services/lineage-children.js";
import { codexRunPaths } from "../src/services/codex-run-paths.js";

const runId = "2026-08-28T120000Z-review";

test("runner and review artifacts use the same run id and directory", () => {
  const review = codexRunPaths(runId);
  expect(runPaths(runId)).toMatchObject({
    run_dir: review.runDir,
    manifest_path: review.manifestPath,
    prompt_path: review.promptPath,
    legacy_result_path: review.resultPath,
    result_json_path: review.resultJsonPath
  });
  for (const id of ["../escape", `${runId}/other`, `${runId}.json`, ""]) {
    for (const paths of [runPaths, codexRunPaths]) {
      expect(() => paths(id)).toThrowError(expect.objectContaining({ name: "RepoReaderError", code: "RUNNER_RUN_ID_INVALID" }));
    }
  }
});

test("an omitted legacy JSON path is defaulted but a conflicting binding is rejected", async () => {
  const root = await mkdtemp(join(tmpdir(), "run-paths-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = new DelegationRunStore(root);
  const paths = runPaths(runId);
  await mkdir(join(root, paths.run_dir), { recursive: true });
  const manifest = {
    schema_version: 1, repo_id: "fixture", run_id: runId,
    prompt_path: paths.prompt_path, result_path: paths.legacy_result_path
  };
  const file = join(root, paths.manifest_path);
  await writeFile(file, JSON.stringify(manifest));
  await expect(store.readRun(runId)).resolves.toMatchObject({ result_json_path: paths.result_json_path });
  const other = runPaths(`${runId}-other`);
  for (const conflict of [
    { result_json_path: 123 }, { result_json_path: other.result_json_path },
    { result_json_path: "../result.json" }, { manifest_path: other.manifest_path }
  ]) {
    await writeFile(file, JSON.stringify({ ...manifest, ...conflict }));
    await expect(store.readRun(runId)).rejects.toMatchObject({ code: "RUNNER_RUN_ID_INVALID" });
  }
});

test.each(["link", "dangling link", "file"])("discovery never follows a runs-root %s", async (kind) => {
  const root = await mkdtemp(join(tmpdir(), "run-discovery-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const store = new DelegationRunStore(root);
  await expect(store.discoverRunIds()).resolves.toEqual([]);
  await mkdir(join(root, ".chatgpt"));
  const path = join(root, ".chatgpt", "codex-runs");
  if (kind === "file") await writeFile(path, "not a directory");
  else {
    const target = join(root, "other");
    if (kind === "link") await mkdir(join(target, runId), { recursive: true });
    await symlink(target, path, "dir");
  }
  await expect(store.discoverRunIds()).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  await expect(countLineageChildren(root, 3, runId)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  await expect(new DelegationGateService(root).evaluate({
    repo_id: "fixture", paths: ["src/a.ts"], operation: "commit", head_sha: "a".repeat(40)
  })).resolves.toMatchObject({ status: "blocked", warnings: ["DELEGATION_GATE_DISCOVERY_UNSAFE"] });
});

test("direct selection and ownership never use redirected run parents", async () => {
  const root = await mkdtemp(join(tmpdir(), "run-ownership-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const alternate = join(root, "alternate");
  await mkdir(alternate);
  await symlink(alternate, join(root, ".chatgpt"), "dir");
  const invalid = { code: "AGENT_RUN_ARTIFACT_INVALID" };
  await expect(new DelegationSupervisorStore(root).clearAdmissionBlock(runId)).rejects.toMatchObject(invalid);
  await expect(access(join(alternate, "codex-runs"))).rejects.toMatchObject({ code: "ENOENT" });

  const paths = runPaths(runId);
  const ids = { repo_id: "fixture", run_id: runId };
  await mkdir(join(root, paths.run_dir), { recursive: true });
  await writeFile(join(root, paths.manifest_path), JSON.stringify({
    schema_version: 1, ...ids, prompt_path: paths.prompt_path, result_path: paths.legacy_result_path
  }));
  await expect(new DelegationRunStore(root).readRun(runId)).rejects.toMatchObject(invalid);
  await expect(new RunnerLockStore(root).acquire({ ...ids, owner_id: "owner" })).rejects.toMatchObject(invalid);
});
