import { ZodError } from "zod";
import { type DelegationResultV3 } from "../contracts/delegation-v3.contract.js";
import { readSafeRunArtifact } from "../delegation/safe-artifact.js";
import { type DelegationRunRecord } from "../delegation/run-store.js";
import { RepoReaderError } from "../runtime/errors.js";
import { parseDelegationResultV3WithWarnings } from "../services/delegation-v3-normalizer.js";
import { mapResultInspection, type ResultFinalizationDecision } from "./status-mapper.js";

const MAX_RESULT_BYTES = 128 * 1024;
const FINALIZATION_WINDOW_MS = 2_000;
const FINALIZATION_INTERVAL_MS = 100;

export type ResultInspectionStatus = "missing" | "valid" | "invalid";
export type ResultInspectionInvalidReason = "artifact_invalid" | "result_invalid" | "acceptance_mismatch";

export type ResultInspection =
  | { status: "missing"; warnings: string[] }
  | { status: "valid"; result: DelegationResultV3; warnings: string[] }
  | { status: "invalid"; reason: ResultInspectionInvalidReason; warnings: string[] };

export type InspectDelegationResultInput = {
  root: string;
  run: DelegationRunRecord;
};

export type FinalizeDelegationResultInput = InspectDelegationResultInput;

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

  if (!acceptanceAligned(run, parsed.result)) return invalidResult("acceptance_mismatch", parsed.warnings);
  return { status: "valid", result: parsed.result, warnings: parsed.warnings };
}

export class ResultFinalizer {
  constructor(private readonly root: string) {}

  async inspect(run: DelegationRunRecord): Promise<ResultInspection> {
    return inspectDelegationResult({ root: this.root, run });
  }

  async finalize(run: DelegationRunRecord): Promise<ResultFinalizationDecision> {
    const deadline = Date.now() + FINALIZATION_WINDOW_MS;
    let inspection = await this.inspect(run);
    if (inspection.status !== "missing") return mapResultInspection(inspection);

    while (true) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return mapResultInspection(inspection);
      await delay(Math.min(FINALIZATION_INTERVAL_MS, remaining));

      if (Date.now() >= deadline) return mapResultInspection(inspection);
      inspection = await this.inspect(run);
      if (inspection.status !== "missing") return mapResultInspection(inspection);
    }
  }
}

export async function finalizeDelegationResult(
  input: FinalizeDelegationResultInput
): Promise<ResultFinalizationDecision> {
  return new ResultFinalizer(input.root).finalize(input.run);
}

export const finalize = finalizeDelegationResult;

function acceptanceAligned(run: DelegationRunRecord, result: DelegationResultV3): boolean {
  if (run.manifest.schema_version !== 3) return false;
  const technicalIds = new Set(run.manifest.task.technical_acceptance_criteria.map(({ id }) => id));
  const productIds = "product_alignment" in run.manifest.task
    ? new Set(run.manifest.task.product_alignment.product_acceptance_criteria.map(({ id }) => id))
    : new Set<string>();

  if (result.status === "completed") {
    return exactCriteria(result.technical_acceptance_criteria, technicalIds, true)
      && exactCriteria(result.product_acceptance_criteria, productIds, true);
  }

  return knownCriteria(result.technical_acceptance_criteria, technicalIds)
    && knownCriteria(result.product_acceptance_criteria, productIds);
}

function exactCriteria(
  entries: readonly { id: string; status: "passed" | "failed" | "unverified" }[],
  expected: ReadonlySet<string>,
  requirePassed: boolean
): boolean {
  return entries.length === expected.size
    && entries.every(({ id, status }) => expected.has(id) && (!requirePassed || status === "passed"));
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
