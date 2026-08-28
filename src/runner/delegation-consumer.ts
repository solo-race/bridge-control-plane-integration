import type { AgentRunnerStatus } from "../delegation/artifact-contracts.js";
import {
  DelegationRunStore,
  type DelegationRunRecord
} from "../delegation/run-store.js";
import type { DelegationRunManifestV3 } from "../contracts/delegation-v3.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { RootRegistry } from "../services/root-registry.js";

export type DelegationRunSelectionInput = {
  repoId: string;
  runId: string;
};

export type EligibleDelegationRun = {
  repoId: string;
  runId: string;
  root: string;
  run: DelegationRunRecord;
  existingStatus?: AgentRunnerStatus;
};

export type DelegationConsumerOptions = {
  registry: RootRegistry;
};

const TERMINAL_STATUSES = new Set<AgentRunnerStatus["status"]>([
  "completed",
  "failed",
  "blocked_policy",
  "blocked_verification",
  "timed_out",
  "canceled",
  "committed"
]);

type DelegationV3RunRecord = DelegationRunRecord & {
  manifest: DelegationRunManifestV3;
};

export class DelegationConsumer {
  private readonly registry: RootRegistry;

  constructor(options: DelegationConsumerOptions) {
    this.registry = options.registry;
  }

  async select(input: DelegationRunSelectionInput): Promise<EligibleDelegationRun> {
    const repository = this.registry.get(input.repoId);
    const root = repository.root;
    const store = new DelegationRunStore(root);
    const run = await store.readRun(input.runId);

    assertEligibleRun(input, run);

    const existingStatus = await store.readStatus(input.runId);
    if (existingStatus !== undefined) {
      assertStatusBinding(input, run, existingStatus);
      if (TERMINAL_STATUSES.has(existingStatus.status)) {
        throw policyBlocked(
          "terminal_status",
          "Delegation run cannot be selected because its existing runner status is terminal."
        );
      }
    }

    return {
      repoId: input.repoId,
      runId: input.runId,
      root,
      run,
      ...(existingStatus === undefined ? {} : { existingStatus })
    };
  }
}

function assertEligibleRun(
  input: DelegationRunSelectionInput,
  run: DelegationRunRecord
): asserts run is DelegationV3RunRecord {
  if (run.repo_id !== input.repoId) {
    throw policyBlocked(
      "repository_identity_mismatch",
      "Delegation run repository identity does not match the requested repository."
    );
  }
  if (run.run_id !== input.runId) {
    throw policyBlocked("run_identity_mismatch", "Delegation run identity does not match the requested run.");
  }
  if (run.manifest.schema_version !== 3) {
    throw policyBlocked(
      "legacy_manifest",
      "Only Delegation v3 runs can be selected by the Codex app-server consumer."
    );
  }

  const requestedRunner = run.manifest.task.runner;
  if (requestedRunner.mode !== "queued") {
    throw policyBlocked(
      "manual_run",
      "Only queued Delegation runs can be selected by the Codex app-server consumer."
    );
  }
  if (requestedRunner.requested_runner !== "codex_app_server") {
    throw policyBlocked("unsupported_runner", "Delegation run requested runner is not codex_app_server.");
  }
  if (run.runner.mode !== "queued" || run.runner.requested_runner !== "codex_app_server") {
    throw policyBlocked(
      "unsupported_runner",
      "Delegation run runner metadata is not bound to codex_app_server queued execution."
    );
  }
}

function assertStatusBinding(
  input: DelegationRunSelectionInput,
  run: DelegationV3RunRecord,
  status: AgentRunnerStatus
): void {
  if (status.repo_id !== input.repoId || status.run_id !== input.runId || status.runner !== "codex_app_server") {
    throw policyBlocked(
      "status_identity_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
  if (
    status.manifest_version !== 3
    || status.review_requirement !== run.manifest.review_requirement
    || status.prompt_path !== run.prompt_path
    || status.result_json_path !== run.result_json_path
    || status.legacy_result_path !== undefined
  ) {
    throw policyBlocked(
      "status_binding_mismatch",
      "Existing runner status is not bound to the selected Delegation v3 run."
    );
  }
}

function policyBlocked(reason: string, message: string): RepoReaderError {
  return new RepoReaderError("RUNNER_POLICY_BLOCKED", message, { diagnostics: { reason } });
}
