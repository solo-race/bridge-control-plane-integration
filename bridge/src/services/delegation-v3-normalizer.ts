import {
  DelegationRunManifestV3Schema,
  HistoricalDelegationRunManifestV3Schema,
  type DelegationRunManifestV3
} from "../contracts/delegation-v3.contract.js";
import { isRecord } from "../runtime/is-record.js";
import { RepoReaderError } from "../runtime/errors.js";
import { hashCanonical } from "./product-contract-service.js";

export function delegationTaskSha256V3(task: DelegationRunManifestV3["task"]): string {
  return hashCanonical(task);
}

export function delegationBaselineSha256V3(baseline: DelegationRunManifestV3["baseline"]): string {
  return hashCanonical({
    ...baseline,
    initial_changed_paths: [...baseline.initial_changed_paths].sort((left, right) => left.localeCompare(right)),
    ...(baseline.initial_path_states ? {
      initial_path_states: [...baseline.initial_path_states].sort((left, right) => left.path.localeCompare(right.path))
    } : {})
  });
}

export function parseDelegationManifestV3(value: unknown): DelegationRunManifestV3 {
  const manifest = isRecord(value) && "task_kind" in value
    ? HistoricalDelegationRunManifestV3Schema.parse(value)
    : DelegationRunManifestV3Schema.parse(value);
  if (manifest.task_sha256 !== delegationTaskSha256V3(manifest.task)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Delegation manifest task hash mismatch.");
  }
  if (manifest.baseline_sha256 !== delegationBaselineSha256V3(manifest.baseline)) {
    throw new RepoReaderError("VALIDATION_ERROR", "Delegation manifest baseline hash mismatch.");
  }
  return manifest;
}
