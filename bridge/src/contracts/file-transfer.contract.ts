import { z } from "zod";
import { AgentRunnerRunIdSchema } from "../delegation/artifact-contracts.js";
import { RepoInputSchema } from "./repo.contract.js";

export const MAX_TRANSFER_BYTES = 32 * 1024 * 1024;
export const MAX_CHUNK_BYTES = 64 * 1024;

const Sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const ByteCount = z.number().int().min(0).max(MAX_TRANSFER_BYTES);
const Base64Chunk = z.string().max(4 * Math.ceil(MAX_CHUNK_BYTES / 3), { abort: true })
  .refine(value => {
    // Node's base64 decoder otherwise silently discards malformed characters.
    const bytes = Buffer.from(value, "base64");
    return bytes.length <= MAX_CHUNK_BYTES && bytes.toString("base64") === value;
  }, "Expected canonical base64 for at most 65536 bytes.");
const FileInput = RepoInputSchema.extend({ path: z.string().min(1) }).strict();

export const DownloadFileInputSchema = FileInput.extend({
  run_id: AgentRunnerRunIdSchema.optional().describe("Pin to this run's recorded path and SHA-256. Use max_bytes: 0 to query delivery."),
  offset: ByteCount.optional().describe("Byte offset, default 0."),
  max_bytes: z.number().int().min(0).max(MAX_CHUNK_BYTES).optional().describe("Up to 65536 bytes. Use 0 for metadata only."),
  expected_sha256: Sha256.optional().describe("Full file SHA-256 from the first response; required for nonzero offsets."),
  override_default_excludes: z.boolean().optional()
}).refine(input => !input.offset || input.expected_sha256 !== undefined, {
  path: ["expected_sha256"], message: "Provide expected_sha256 when resuming a download."
});

export const UploadFileInputSchema = FileInput.extend({
  size_bytes: ByteCount.describe("Full decoded byte length, subject to repository write quota."),
  sha256: Sha256.describe("SHA-256 of the complete file. Repeat size, hash and preconditions for every call."),
  expected_old_sha256: Sha256.optional().describe("Required to replace a different existing file."),
  offset: ByteCount.optional().describe("Decoded offset of this chunk. Omit offset and data to query progress."),
  data_base64: Base64Chunk.optional().describe("Up to 65536 decoded bytes. Use an empty string at offset 0 for an empty file."),
  chunk_sha256: Sha256.optional().describe("Optional SHA-256 of this decoded chunk."),
  create_dirs: z.boolean().optional(),
  abort: z.boolean().optional().describe("Discard an incomplete upload without changing the destination.")
}).superRefine((input, ctx) => {
  if (input.data_base64 === undefined) {
    if (input.offset !== undefined || input.chunk_sha256 !== undefined) {
      ctx.addIssue({ code: "custom", message: "Offset and chunk digest require data_base64." });
    }
  } else if (input.abort || input.offset === undefined) {
    ctx.addIssue({ code: "custom", message: "Upload chunks require an offset and cannot be combined with abort." });
  } else if ((!input.data_base64 && input.size_bytes !== 0)
    || input.offset + Buffer.byteLength(input.data_base64, "base64") > input.size_bytes) {
    ctx.addIssue({ code: "custom", message: "Chunk is empty or outside the declared file size." });
  }
});

const TransferProgress = z.object({
  ok: z.literal(true),
  path: z.string(),
  size_bytes: ByteCount,
  sha256: Sha256,
  next_offset: ByteCount,
  complete: z.boolean(),
  warnings: z.array(z.string())
});

const DeliveryErrorCode = z.enum([
  "FILE_CHANGED", "SECRET_CANDIDATE_BLOCKED", "DEFAULT_EXCLUDE_BLOCKED", "INTERNAL_ARTIFACT_BLOCKED",
  "SYMLINK_ESCAPE_REJECTED", "UNSUPPORTED_FILE_TYPE", "SIZE_LIMIT_EXCEEDED", "VALIDATION_ERROR", "INTERNAL_ERROR"
]);
const Receipt = z.object({ at: z.string().datetime(), offset: ByteCount });
export const FileDeliverySchema = z.object({
  source_error: DeliveryErrorCode.nullable(),
  last_prepared_chunk: Receipt.extend({ next_offset: ByteCount, chunk_sha256: Sha256 }).nullable()
    .describe("Bytes prepared by Bridge, not proof of receipt or persistence by the client."),
  last_error: Receipt.extend({ code: DeliveryErrorCode }).nullable()
}).strict();

export const DownloadFileResultSchema = TransferProgress.extend({
  run_id: AgentRunnerRunIdSchema.optional(),
  delivery: FileDeliverySchema.optional(),
  size_bytes: ByteCount.nullable().describe("Null only for a run metadata query when the original file is unavailable."),
  offset: ByteCount,
  data_base64: Base64Chunk,
  chunk_sha256: Sha256
});

export const UploadFileResultSchema = TransferProgress.extend({
  aborted: z.boolean(),
  changed: z.boolean(),
  created: z.boolean()
});

export type DownloadFileInput = z.infer<typeof DownloadFileInputSchema>;
export type DownloadFileResult = z.infer<typeof DownloadFileResultSchema>;
export type UploadFileInput = z.infer<typeof UploadFileInputSchema>;
export type UploadFileResult = z.infer<typeof UploadFileResultSchema>;
