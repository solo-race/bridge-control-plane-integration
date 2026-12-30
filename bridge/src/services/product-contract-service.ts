import { sha256 } from "../runtime/sha256.js";
import { isRecord } from "../runtime/is-record.js";
import {
  ProductContractLoadResultSchema,
  ProductContractSchema,
  type ProductContract,
  type ProductContractConfigured,
  type ProductContractDiagnosticCode,
  type ProductContractLoadResult,
} from "../contracts/product-contract.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { isFileReadError, isNotFoundError } from "../runtime/fs-helpers.js";
import { readFilePrefix } from "./bounded-read.js";
import { classifyFile } from "./file-classifier.js";
import { resolveReviewableFile } from "./reviewable-file.js";
import { PathSandbox } from "./path-sandbox.js";
import { hasSecretValue } from "../policies/secret-patterns.js";

export const PRODUCT_CONTRACT_PATH = "docs/product-contract.json";
export const MAX_PRODUCT_CONTRACT_BYTES = 64 * 1024;

type Diagnostic = {
  code: ProductContractDiagnosticCode;
  message: string;
  fields?: string[];
};

export class ProductContractService {
  constructor(private readonly sandbox: PathSandbox) {}

  async load(): Promise<ProductContractLoadResult> {
    try {
      const resolved = await resolveReviewableFile(this.sandbox, PRODUCT_CONTRACT_PATH);
      const { buffer, truncated } = await readFilePrefix(resolved.absolutePath, MAX_PRODUCT_CONTRACT_BYTES);
      if (truncated) {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_TRUNCATED"));
      }
      const classification = await classifyFile(resolved.repoPath, resolved.absolutePath);
      if (classification.is_binary) {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_UNSUPPORTED"));
      }

      let text: string;
      try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(buffer);
      } catch {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_UNSUPPORTED"));
      }
      if (hasSecretValue(text)) {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_SECRET_BLOCKED"));
      }

      let value: unknown;
      try {
        value = JSON.parse(text);
      } catch {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_MALFORMED"));
      }
      if (!isRecord(value) || value.schema_version !== 1) {
        return this.invalid(diagnostic("PRODUCT_CONTRACT_UNSUPPORTED"));
      }

      // Older project briefs may still include task governance. It no longer applies.
      delete value.governance;
      const parsed = ProductContractSchema.safeParse(value);
      if (!parsed.success) {
        const fields = uniqueIssuePaths(parsed.error.issues);
        const canonicalPathIssue = parsed.error.issues.some((issue) => issue.path[0] === "canonical_docs");
        return this.invalid({
          ...diagnostic(canonicalPathIssue ? "PRODUCT_CONTRACT_UNSAFE" : "PRODUCT_CONTRACT_MALFORMED"),
          ...(fields.length > 0 ? { fields } : {})
        });
      }
      const contract = normalizeProductContract(parsed.data);
      const canonicalDocuments = await this.validateCanonicalDocuments(contract);
      if (!canonicalDocuments) {
        return this.invalid({ ...diagnostic("PRODUCT_CONTRACT_CANONICAL_DOC_INVALID"), fields: ["canonical_docs"] });
      }

      return ProductContractLoadResultSchema.parse({
        status: "configured",
        source_path: resolved.repoPath,
        size_bytes: buffer.byteLength,
        contract_sha256: hashCanonical(contract),
        contract,
        canonical_documents: canonicalDocuments,
        warnings: []
      });
    } catch (error) {
      if (isNotFoundError(error)) {
        return ProductContractLoadResultSchema.parse({
          status: "missing",
          source_path: PRODUCT_CONTRACT_PATH,
          diagnostic: diagnostic("PRODUCT_CONTRACT_MISSING"),
          warnings: []
        });
      }
      if (error instanceof RepoReaderError) {
        return this.invalid(diagnostic(mapRepoError(error)));
      }
      if (isFileReadError(error)) return this.invalid(diagnostic("PRODUCT_CONTRACT_UNSAFE"));
      throw error;
    }
  }

  private async validateCanonicalDocuments(contract: ProductContract): Promise<ProductContractConfigured["canonical_documents"] | undefined> {
    const documents: Array<{ path: string; size_bytes: number }> = [];
    for (const path of contract.canonical_docs) {
      try {
        const resolved = await resolveReviewableFile(this.sandbox, path);
        documents.push({ path: resolved.repoPath, size_bytes: Number(resolved.stat.size) });
      } catch (error) {
        if (error instanceof RepoReaderError || isFileReadError(error)) return undefined;
        throw error;
      }
    }
    return documents;
  }

  private invalid(diagnosticValue: Diagnostic): ProductContractLoadResult {
    return ProductContractLoadResultSchema.parse({
      status: "invalid",
      source_path: PRODUCT_CONTRACT_PATH,
      diagnostic: diagnosticValue,
      warnings: []
    });
  }
}

function normalizeProductContract(contract: ProductContract): ProductContract {
  return {
    schema_version: 1,
    product: {
      name: contract.product.name.trim(),
      purpose: contract.product.purpose.trim()
    },
    primary_users: contract.primary_users.map((user) => ({
      id: user.id,
      role: user.role.trim(),
      technical_level: user.technical_level.trim(),
      work_context: user.work_context.trim()
    })),
    jobs_to_be_done: contract.jobs_to_be_done.map((job) => ({
      id: job.id,
      statement: job.statement.trim()
    })),
    must_reduce: contract.must_reduce.map((value) => value.trim()),
    must_not_become: contract.must_not_become.map((value) => value.trim()),
    experience_principles: contract.experience_principles.map((value) => value.trim()),
    canonical_docs: [...contract.canonical_docs]
  };
}

export function hashCanonical(value: unknown): string {
  return sha256(JSON.stringify(sortCanonical(value)));
}

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortCanonical);
  if (!isRecord(value)) return value;
  return Object.fromEntries(
    Object.keys(value).sort((left, right) => left.localeCompare(right))
      .map((key) => [key, sortCanonical(value[key])])
  );
}

function uniqueIssuePaths(issues: readonly { path: PropertyKey[] }[]): string[] {
  return [...new Set(issues.map(({ path }) => path.map(String).join(".")).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right))
    .slice(0, 20);
}

function mapRepoError(error: RepoReaderError): ProductContractDiagnosticCode {
  if (error.code === "SECRET_CANDIDATE_BLOCKED") return "PRODUCT_CONTRACT_SECRET_BLOCKED";
  if (error.code === "UNSUPPORTED_FILE_TYPE") return "PRODUCT_CONTRACT_UNSUPPORTED";
  return "PRODUCT_CONTRACT_UNSAFE";
}

function diagnostic(code: ProductContractDiagnosticCode): Diagnostic {
  return { code, message: diagnosticMessage(code) };
}

function diagnosticMessage(code: ProductContractDiagnosticCode): string {
  switch (code) {
    case "PRODUCT_CONTRACT_MISSING":
      return "Repository product contract is not configured.";
    case "PRODUCT_CONTRACT_MALFORMED":
      return "Repository product contract does not match the required schema.";
    case "PRODUCT_CONTRACT_TRUNCATED":
      return "Repository product contract exceeds the supported size limit.";
    case "PRODUCT_CONTRACT_UNSAFE":
      return "Repository product contract or one of its paths is unsafe.";
    case "PRODUCT_CONTRACT_UNSUPPORTED":
      return "Repository product contract uses an unsupported format, version, or file type.";
    case "PRODUCT_CONTRACT_SECRET_BLOCKED":
      return "Repository product contract contains credential-like content or uses a sensitive path.";
    case "PRODUCT_CONTRACT_CANONICAL_DOC_INVALID":
      return "Repository product contract references an unavailable or unsafe canonical document.";
  }
}
