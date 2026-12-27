import { z } from "zod";
import type { FailureDiagnoseInput, FailureDiagnoseResult } from "../contracts/failure-diagnose.contract.js";
import { OperationReceiptSchema } from "../contracts/operation-receipt.contract.js";
import { ValidationCommandStatusSchema, ValidationIdSchema } from "../contracts/validation.contract.js";
import { WorkSessionSchema } from "../contracts/work-session.contract.js";
import { isArtifactReadError } from "../runtime/errors.js";
import { isNotFoundError } from "../runtime/fs-helpers.js";
import { isRecord } from "../runtime/is-record.js";
import { readFilePrefix } from "./bounded-read.js";
import { parseFailureDiagnostics } from "./failure-diagnostic-parser.js";
import type { PathSandbox } from "./path-sandbox.js";

const MAX_ARTIFACT_BYTES = 256 * 1024;
const MAX_EXTRACTED_TEXT_CHARS = 100_000;

// Diagnosis also supports compact saved results without the full validation summary.
const DiagnosticArtifactSchema = z.object({
  validation_id: ValidationIdSchema,
  repo_id: z.string().optional(),
  status: ValidationCommandStatusSchema,
  commands: z.array(z.object({ stdout_tail: z.string().optional(), stderr_tail: z.string().optional() }))
});

type JsonRead = Record<string, unknown> | "missing" | "invalid" | "truncated";

export class FailureEvidenceLoader {
  constructor(private readonly root: string, private readonly sandbox: PathSandbox) {}

  async load(input: FailureDiagnoseInput) {
    const warnings: string[] = [];
    const result = await this.readValidation(input);
    let validation: FailureDiagnoseResult["validation"];
    let diagnostics: FailureDiagnoseResult["diagnostics"] = [];
    let truncated = false;
    if (!result.artifact) {
      validation = { found: false };
      warnings.push(result.warning);
      truncated = result.reason === "truncated";
    } else {
      const { artifact, path } = result;
      validation = { found: true, artifact_path: path, validation_id: artifact.validation_id, status: artifact.status };
      const text = artifact.commands.flatMap(({ stdout_tail, stderr_tail }) => [stdout_tail, stderr_tail])
        .filter((item) => item !== undefined).join("\n");
      truncated = text.length > MAX_EXTRACTED_TEXT_CHARS;
      diagnostics = parseFailureDiagnostics(text.slice(0, MAX_EXTRACTED_TEXT_CHARS), "validation", path, this.root);
    }
    return {
      validation,
      invalid: !result.artifact && result.reason !== "missing",
      diagnostics,
      touched_paths: await this.touchedPaths(input.repo_id, warnings),
      warnings,
      truncated
    };
  }

  private async readValidation(input: FailureDiagnoseInput) {
    let id = input.validation_id;
    if (!id) {
      const latest = await this.readJson(".chatgpt/validation/latest.json");
      if (latest === "missing") return { warning: "FAILURE_VALIDATION_NOT_FOUND", reason: latest };
      if (typeof latest === "string") return { warning: `FAILURE_VALIDATION_LATEST_${latest.toUpperCase()}`, reason: latest };
      const { artifact_path, validation_id, repo_id } = latest;
      id = typeof artifact_path === "string" ? /^\.chatgpt\/validation\/(validation-[A-Za-z0-9-]{1,160})\/result\.json$/.exec(artifact_path)?.[1] : undefined;
      if (!id || (repo_id !== undefined && repo_id !== input.repo_id) || (validation_id !== undefined && validation_id !== id)) {
        return { warning: "FAILURE_VALIDATION_LATEST_INVALID", reason: "invalid" };
      }
    }
    const path = `.chatgpt/validation/${id}/result.json`;
    const value = await this.readJson(path);
    if (typeof value === "string") return { warning: `FAILURE_VALIDATION_ARTIFACT_${value.toUpperCase()}`, reason: value };
    const parsed = DiagnosticArtifactSchema.safeParse(value);
    if (!parsed.success || parsed.data.validation_id !== id
      || (parsed.data.repo_id !== undefined && parsed.data.repo_id !== input.repo_id)) {
      return { warning: "FAILURE_VALIDATION_ARTIFACT_INVALID", reason: "invalid" };
    }
    return { artifact: parsed.data, path };
  }

  private async touchedPaths(repoId: string, warnings: string[]): Promise<string[]> {
    const paths: string[] = [];
    const pointer = await this.readJson(".chatgpt/work-sessions/current.json");
    if (pointer !== "missing") {
      const sessionPath = typeof pointer === "object" ? pointer.session_path : undefined;
      const session = typeof sessionPath === "string" && /^\.chatgpt\/work-sessions\/[a-z0-9-]+\.json$/.test(sessionPath)
        ? WorkSessionSchema.safeParse(await this.readJson(sessionPath)) : undefined;
      if (session?.success && session.data.repo_id === repoId && sessionPath === `.chatgpt/work-sessions/${session.data.work_session_id}.json`) {
        paths.push(...session.data.touched_files);
      } else {
        warnings.push("FAILURE_WORK_SESSION_INVALID");
      }
    }
    const receiptJson = await this.readJson(".chatgpt/operations/last-write.json");
    if (receiptJson !== "missing") {
      const receipt = OperationReceiptSchema.safeParse(receiptJson);
      if (receipt.success && receipt.data.repo_id === repoId) paths.push(...receipt.data.touched_paths);
      else warnings.push("FAILURE_WRITE_RECEIPT_INVALID");
    }
    return [...new Set(paths)].sort();
  }

  private async readJson(path: string): Promise<JsonRead> {
    try {
      const resolved = await this.sandbox.resolve(path);
      if (!resolved.stat.isFile()) return "invalid";
      const bounded = await readFilePrefix(resolved.absolutePath, MAX_ARTIFACT_BYTES);
      if (bounded.truncated) return "truncated";
      const value: unknown = JSON.parse(bounded.buffer.toString("utf8"));
      return isRecord(value) ? value : "invalid";
    } catch (error) {
      if (isNotFoundError(error)) return "missing";
      if (isArtifactReadError(error)) return "invalid";
      throw error;
    }
  }
}
