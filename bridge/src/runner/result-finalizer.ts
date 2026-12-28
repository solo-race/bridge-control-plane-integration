import { ZodError } from "zod";
import type { DelegationResultV3, DelegationTaskV3 } from "../contracts/delegation-v3.contract.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { type DelegationRunRecord } from "../delegation/run-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { parseDelegationResultV3WithWarnings } from "../services/delegation-v3-normalizer.js";

const MAX_RESULT_BYTES = 128 * 1024;
const FINALIZATION_WINDOW_MS = 2_000;
const FINALIZATION_INTERVAL_MS = 100;

type ResultInspectionInvalidReason = "artifact_invalid" | "result_invalid" | "acceptance_mismatch";

export type ResultInspection =
  | { status: "missing"; warnings: string[] }
  | { status: "valid"; result: DelegationResultV3; warnings: string[] }
  | { status: "invalid"; reason: ResultInspectionInvalidReason; warnings: string[] };

type InspectDelegationResultInput = {
  root: string;
  run: DelegationRunRecord;
};

export async function inspectDelegationResult({ root, run }: InspectDelegationResultInput): Promise<ResultInspection> {
  if (run.manifest.schema_version !== 3 || run.manifest.repo_id !== run.repo_id || run.manifest.run_id !== run.run_id) {
    return invalidResult("result_invalid");
  }

  let text: string | undefined;
  try {
    text = await readSafeRunArtifact(root, run.result_json_path, MAX_RESULT_BYTES);
  } catch (error) {
    if (isInvalidArtifact(error)) return invalidResult("artifact_invalid");
    throw error;
  }
  if (text === undefined) return { status: "missing", warnings: [] };

  let parsed: { result: DelegationResultV3; warnings: string[] };
  try {
    parsed = parseDelegationResultV3WithWarnings(text, run.repo_id, run.run_id);
  } catch (error) {
    if (isKnownResultError(error)) return invalidResult("result_invalid");
    throw error;
  }

  if (!acceptanceAligned(run.manifest.task, parsed.result)) return invalidResult("acceptance_mismatch", parsed.warnings);
  return { status: "valid", result: parsed.result, warnings: parsed.warnings };
}

export type ResultFinalizationDecision =
  | {
    status: "completion_eligible";
    result: DelegationResultV3;
    warnings: string[];
  }
  | {
    status: "agent_blocked";
    result: DelegationResultV3;
    warnings: string[];
  }
  | {
    status: "verification_blocked";
    reason: "missing_result" | ResultInspectionInvalidReason;
    warnings: string[];
  };

export function mapResultInspection(inspection: ResultInspection): ResultFinalizationDecision {
  if (inspection.status !== "valid") {
    return {
      status: "verification_blocked",
      reason: inspection.status === "missing" ? "missing_result" : inspection.reason,
      warnings: [...inspection.warnings]
    };
  }

  return {
    status: inspection.result.status === "completed" ? "completion_eligible" : "agent_blocked",
    result: inspection.result,
    warnings: [...inspection.warnings]
  };
}

export async function finalizeDelegationResult(input: InspectDelegationResultInput): Promise<ResultFinalizationDecision> {
  const deadline = Date.now() + FINALIZATION_WINDOW_MS;
  let inspection = await inspectDelegationResult(input);
  while (inspection.status === "missing") {
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await delay(Math.min(FINALIZATION_INTERVAL_MS, remaining));
    if (Date.now() >= deadline) break;
    inspection = await inspectDelegationResult(input);
  }
  return mapResultInspection(inspection);
}

function acceptanceAligned(task: DelegationTaskV3, result: DelegationResultV3): boolean {
  const technicalIds = new Set(task.technical_acceptance_criteria.map(({ id }) => id));
  const productIds = "product_alignment" in task
    ? new Set(task.product_alignment.product_acceptance_criteria.map(({ id }) => id))
    : new Set<string>();

  if (result.status === "completed") {
    return exactCriteria(result.technical_acceptance_criteria, technicalIds)
      && exactCriteria(result.product_acceptance_criteria, productIds);
  }

  return knownCriteria(result.technical_acceptance_criteria, technicalIds)
    && knownCriteria(result.product_acceptance_criteria, productIds);
}

function exactCriteria(
  entries: readonly { id: string; status: "passed" | "failed" | "unverified" }[],
  expected: ReadonlySet<string>
): boolean {
  return entries.length === expected.size
    && entries.every(({ id, status }) => expected.has(id) && status === "passed");
}

function knownCriteria(
  entries: readonly { id: string }[],
  expected: ReadonlySet<string>
): boolean {
  return entries.every(({ id }) => expected.has(id));
}

function invalidResult(reason: ResultInspectionInvalidReason, warnings: string[] = []): ResultInspection {
  return { status: "invalid", reason, warnings };
}

function isInvalidArtifact(error: unknown): boolean {
  return error instanceof RepoReaderError && error.code === "AGENT_RUN_ARTIFACT_INVALID";
}

function isKnownResultError(error: unknown): boolean {
  return error instanceof ZodError
    || error instanceof SyntaxError
    || (error instanceof RepoReaderError && error.code === "VALIDATION_ERROR");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}
