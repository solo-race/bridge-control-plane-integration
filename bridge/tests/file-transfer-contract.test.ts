import { expect, test } from "vitest";
import { z } from "zod";
import {
  DownloadFileInputSchema, MAX_CHUNK_BYTES, MAX_TRANSFER_BYTES, UploadFileInputSchema
} from "../src/contracts/file-transfer.contract.js";

const file = { repo_id: "demo", path: "docs/file.bin" };
const sha256 = "a".repeat(64);
const upload = { ...file, size_bytes: 1, sha256 };

test("download ranges carry a strong validator and bound decoded bytes", () => {
  expect(DownloadFileInputSchema.safeParse({ ...file, max_bytes: 0 }).success).toBe(true);
  expect(DownloadFileInputSchema.safeParse({ ...file, offset: 1, expected_sha256: sha256 }).success).toBe(true);
  for (const fields of [
    { offset: 1 }, { offset: -1 }, { offset: 0.5 }, { max_bytes: MAX_CHUNK_BYTES + 1 },
    { expected_sha256: "123" }, { root: "/tmp" }
  ]) {
    expect(DownloadFileInputSchema.safeParse({ ...file, ...fields }).success).toBe(false);
  }
});

test("upload distinguishes progress queries, aborts and bounded canonical base64 chunks", () => {
  for (const fields of [
    {}, { abort: true }, { offset: 0, data_base64: "YQ==", chunk_sha256: sha256 },
    { size_bytes: 0, offset: 0, data_base64: "" },
    { size_bytes: MAX_TRANSFER_BYTES, offset: 0, data_base64: Buffer.alloc(MAX_CHUNK_BYTES).toString("base64") }
  ]) {
    expect(UploadFileInputSchema.safeParse({ ...upload, ...fields }).success).toBe(true);
  }
  for (const fields of [
    { data_base64: "YQ==" }, { offset: 0 }, { chunk_sha256: sha256 }, { size_bytes: MAX_TRANSFER_BYTES + 1 },
    { sha256: "" }, { expected_old_sha256: "z".repeat(64) }, { force: true }, { offset: 0, data_base64: "", abort: true },
    { offset: 1, data_base64: "YQ==" }, { size_bytes: 2, offset: 0, data_base64: "" },
    { size_bytes: MAX_TRANSFER_BYTES, offset: 0, data_base64: Buffer.alloc(MAX_CHUNK_BYTES + 1).toString("base64") },
    ...["YQ=", "YQ", "YR==", "YQ==\n", "YQ++", "@@"].map(data_base64 => ({ offset: 0, data_base64 }))
  ]) {
    expect(UploadFileInputSchema.safeParse({ ...upload, ...fields }).success).toBe(false);
  }
});

test("both transfer input schemas publish strict MCP object shapes", () => {
  for (const schema of [DownloadFileInputSchema, UploadFileInputSchema]) {
    expect(z.toJSONSchema(schema, { target: "draft-7" })).toMatchObject({
      type: "object", additionalProperties: false, required: expect.arrayContaining(["repo_id", "path"])
    });
  }
});
