import { createHash } from "node:crypto";
import {
  chmod, link, lstat, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, symlink, utimes, writeFile,
  type FileHandle
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { MAX_CHUNK_BYTES, UploadFileResultSchema } from "../src/contracts/file-transfer.contract.js";
import { FileTransferService } from "../src/services/file-transfer-service.js";
import { RootRegistry } from "../src/services/root-registry.js";
import type { WritePolicyConfig } from "../src/services/write-policy.js";

const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const file = { repo_id: "sample", path: "docs/file.bin" };

function upload(bytes: Buffer | string) {
  return { ...file, size_bytes: Buffer.byteLength(bytes), sha256: hash(bytes) };
}

function chunk(offset: number, bytes: Buffer | string) {
  return { offset, data_base64: Buffer.from(bytes).toString("base64"), chunk_sha256: hash(bytes) };
}

async function setup() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "upload-test-")));
  const scratch = join(await realpath(tmpdir()), `gpt-repo-uploads-${hash(root)}`);
  onTestFinished(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(scratch, { recursive: true, force: true });
  });
  await mkdir(join(root, "docs"));
  const repo = { root, repo_id: file.repo_id, display_name: "Sample" };
  async function connect(writes: WritePolicyConfig = { enabled: true }) {
    return new FileTransferService(await RootRegistry.fromConfig({ repos: [{ ...repo, writes }] }));
  }
  return { root, repo, scratch, connect, path: join(root, file.path), service: await connect() };
}

test("upload resumes across service instances; a lost response never duplicates bytes or publishes partial data", async () => {
  const { connect, path, service, root } = await setup();
  const bytes = Buffer.alloc(MAX_CHUNK_BYTES * 2 + 1, Buffer.from([0x00, 0xff, 0x24, 0x80]));
  const input = upload(bytes);
  const first = Object.freeze({ ...input, path: "./docs/file.bin", ...chunk(0, bytes.subarray(0, MAX_CHUNK_BYTES)) });
  const accepted = UploadFileResultSchema.parse(await service.upload(first));
  expect(accepted).toMatchObject({
    ...fileProgress(input), next_offset: MAX_CHUNK_BYTES, complete: false, changed: false, created: false
  });
  expect(await readdir(join(root, "docs"))).toEqual([]);
  const next = await connect();
  expect(await next.upload(input)).toEqual(accepted);
  expect(await next.upload(first)).toEqual(accepted);
  const start = MAX_CHUNK_BYTES - 8;
  const end = start + MAX_CHUNK_BYTES;
  expect(await next.upload({ ...input, ...chunk(start, bytes.subarray(start, end)) }))
    .toMatchObject({ next_offset: end, complete: false });
  const final = { ...input, ...chunk(end, bytes.subarray(end)) };
  expect(await next.upload(final)).toMatchObject({
    ...fileProgress(input), next_offset: input.size_bytes, complete: true, changed: true, created: true
  });
  expect((await readFile(path)).equals(bytes)).toBe(true);
  expect(await readdir(join(root, "docs"))).toEqual(["file.bin"]);
  for (const request of [input, first, final]) {
    expect(await service.upload(request)).toMatchObject({ complete: true, changed: false, created: false });
  }
  await expect(service.upload({ ...input, ...chunk(0, "X") })).rejects.toMatchObject({ code: "VALIDATION_ERROR" });
  expect((await service.download(file)).sha256).toBe(input.sha256);
});

function fileProgress(input: ReturnType<typeof upload>) {
  return { ok: true, path: input.path, size_bytes: input.size_bytes, sha256: input.sha256, aborted: false };
}

test("independent partials support queries, explicit abort and stale scratch cleanup", async () => {
  const { service, scratch, path } = await setup();
  const a = upload("hello");
  const b = upload("goodbye");
  await service.upload({ ...a, ...chunk(0, "he") });
  await service.upload({ ...b, ...chunk(0, "good") });
  expect(await service.upload({ ...a, abort: true })).toMatchObject({ aborted: true, changed: false });
  expect(await service.upload(a)).toMatchObject({ complete: false, next_offset: 0 });
  expect(await service.upload(b)).toMatchObject({ complete: false, next_offset: 4 });
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  const [partial] = await readdir(scratch);
  if (process.platform !== "win32") {
    expect((await stat(scratch)).mode & 0o077).toBe(0);
    expect((await stat(join(scratch, partial))).mode & 0o077).toBe(0);
  }
  await utimes(join(scratch, partial), 0, 0);
  expect(await service.upload(b)).toMatchObject({ complete: false, next_offset: 0 });
  expect(await readdir(scratch)).toEqual([]);
});

test("bounds pending uploads and recovers an interrupted cross-process request", async () => {
  const { service, scratch } = await setup();
  const inputs = Array.from({ length: 17 }, (_, i) => upload(`file-${i}`));
  for (const input of inputs.slice(0, 16)) {
    await service.upload({ ...input, ...chunk(0, "file") });
  }
  const next = { ...inputs[16], ...chunk(0, "file") };
  await expect(service.upload(next)).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
  await service.upload({ ...inputs[0], abort: true });
  expect(await service.upload(next)).toMatchObject({ next_offset: 4 });
  const busy = join(scratch, ".busy");
  await mkdir(busy);
  await expect(service.upload(inputs[16])).rejects.toMatchObject({ retryable: true });
  await utimes(busy, 0, 0);
  await expect(service.upload(inputs[16])).rejects.toMatchObject({ retryable: true });
  expect(await service.upload(inputs[16])).toMatchObject({ next_offset: 4 });
  expect(await service.upload({ ...inputs[16], ...chunk(4, "-16") })).toMatchObject({ complete: true });
});

test("checks offsets, overlap, chunk and file SHA-256 with recoverable progress", async () => {
  const { path, service } = await setup();
  const input = upload("abcde");
  await service.upload({ ...input, ...chunk(0, "abc") });
  for (const invalid of [chunk(4, "e"), chunk(0, "Ab"), chunk(2, "Cde")]) {
    await expect(service.upload({ ...input, ...invalid })).rejects.toMatchObject({
      retryable: true, diagnostics: { reason: "UPLOAD_OFFSET_MISMATCH", next_offset: 3 }
    });
  }
  await expect(service.upload({ ...input, ...chunk(3, "de"), chunk_sha256: hash("wrong") })).rejects
    .toMatchObject({ retryable: true, diagnostics: { reason: "CHUNK_CHECKSUM_MISMATCH" } });
  expect(await service.upload(input)).toMatchObject({ complete: false, next_offset: 3 });
  await expect(service.upload({ ...input, ...chunk(3, "zz") })).rejects.toMatchObject({
    retryable: true, diagnostics: { reason: "CHECKSUM_MISMATCH", next_offset: 0 }
  });
  expect(await service.upload(input)).toMatchObject({ complete: false, next_offset: 0 });
  await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
  expect(await service.upload({ ...input, offset: 0, data_base64: Buffer.from("abcde").toString("base64") }))
    .toMatchObject({ complete: true, created: true });
});

test("only creates directories at publication; empty files and interrupted final chunks are retryable", async () => {
  const { root, service } = await setup();
  const input = { ...upload("ab"), path: "docs/new/sub/file" };
  await expect(service.upload({ ...input, ...chunk(0, "a") })).rejects.toMatchObject({ code: "WRITE_PARENT_MISSING" });
  await service.upload({ ...input, ...chunk(0, "a"), create_dirs: true });
  await expect(lstat(join(root, "docs/new"))).rejects.toMatchObject({ code: "ENOENT" });
  const last = { ...input, ...chunk(1, "b") };
  await expect(service.upload(last)).rejects.toMatchObject({ code: "WRITE_PARENT_MISSING" });
  expect(await service.upload(input)).toMatchObject({ next_offset: 1 });
  expect(await service.upload({ ...last, create_dirs: true })).toMatchObject({ created: true });
  expect(await readFile(join(root, input.path), "utf8")).toBe("ab");
  const empty = upload("");
  expect(await service.upload(empty)).toMatchObject({ complete: false, next_offset: 0 });
  expect(await service.upload({ ...empty, ...chunk(0, "") })).toMatchObject({ complete: true, created: true });
  expect(await service.download(file)).toMatchObject({ complete: true, size_bytes: 0, sha256: hash("") });
});

test("requires an exact old digest, rechecks it on completion and preserves the replaced file's mode", async () => {
  const { path, service } = await setup();
  const input = upload("new version");
  const check = { ...input, expected_old_sha256: hash("original") };
  await expect(service.upload(check)).rejects.toMatchObject({ code: "WRITE_TARGET_MISSING" });
  await writeFile(path, "original");
  await expect(service.upload({ ...input, ...chunk(0, "new") })).rejects.toMatchObject({ code: "WRITE_TARGET_EXISTS" });
  await service.upload({ ...check, ...chunk(0, "new") });
  await writeFile(path, "modified");
  const last = { ...check, ...chunk(3, " version") };
  await expect(service.upload(last)).rejects.toMatchObject({ code: "WRITE_STALE_EXPECTED_SHA" });
  expect(await readFile(path, "utf8")).toBe("modified");
  await writeFile(path, "original");
  if (process.platform !== "win32") await chmod(path, 0o750);
  expect(await service.upload(last)).toMatchObject({ complete: true, changed: true, created: false });
  expect(await readFile(path, "utf8")).toBe("new version");
  if (process.platform !== "win32") expect((await stat(path)).mode & 0o777).toBe(0o750);
  expect(await service.upload(last)).toMatchObject({ complete: true, changed: false });
});

test("overwrites scan the old target once on admission and once immediately before publication", async () => {
  const { path, service } = await setup();
  const blockCount = 6;
  const old = Buffer.alloc(blockCount * MAX_CHUNK_BYTES, 1);
  const bytes = Buffer.alloc(old.length, 2);
  const input = { ...upload(bytes), expected_old_sha256: hash(old) };
  await writeFile(path, old);
  const handle = await open(path, "r");
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const read = vi.spyOn(prototype, "read");
  onTestFinished(() => read.mockRestore());

  for (let offset = 0; offset < bytes.length; offset += MAX_CHUNK_BYTES) {
    const end = offset + MAX_CHUNK_BYTES;
    const result = await service.upload({ ...input, ...chunk(offset, bytes.subarray(offset, end)) });
    expect(result).toMatchObject({ next_offset: end, complete: end === bytes.length });
    // Private scratch is read only at completion, once, before final target validation.
    expect(read).toHaveBeenCalledTimes(result.complete ? 2 * blockCount + 1 : blockCount);
  }
  expect((await readFile(path)).equals(bytes)).toBe(true);
});

test("applies enabled, allow/deny and full-size policy on every call, even after permissions change", async () => {
  const { connect, service } = await setup();
  const input = upload("secret-free");
  await service.upload({ ...input, ...chunk(0, "sec") });
  const restricted: [WritePolicyConfig, string][] = [
    [{ enabled: false }, "WRITE_DISABLED"], [{ enabled: true, max_bytes_per_write: 8 }, "SIZE_LIMIT_EXCEEDED"],
    [{ enabled: true, allowed_globs: ["other/**"] }, "WRITE_NOT_ALLOWED_GLOB"],
    [{ enabled: true, denied_globs: ["docs/**"] }, "WRITE_DENIED_GLOB"]
  ];
  for (const [writes, code] of restricted) {
    const limited = await connect(writes);
    await expect(limited.upload(input)).rejects.toMatchObject({ code });
    await expect(limited.upload({ ...input, ...chunk(3, "ret-free") })).rejects.toMatchObject({ code });
  }
  expect(await service.upload(input)).toMatchObject({ next_offset: 3 });
});

test("blocks dangerous paths, links into other roots and the entire run store even with broad writes", async () => {
  const { connect, root } = await setup();
  const service = await connect({ enabled: true, allowed_globs: ["**"], denied_globs: [] });
  const input = { ...upload("ok"), ...chunk(0, "ok"), create_dirs: true };
  await mkdir(join(root, "nested", ".git"), { recursive: true });
  for (const [path, code] of [
    ["../outside", "PATH_TRAVERSAL_REJECTED"], ["/tmp/external", "ABSOLUTE_PATH_REJECTED"],
    [".git/config", "DEFAULT_EXCLUDE_BLOCKED"], ["nested/out.bin", "UNSUPPORTED_FILE_TYPE"],
    [".chatgpt/codex-runs/r/review.json", "INTERNAL_ARTIFACT_BLOCKED"],
    [".chatgpt/codex-runs/r/RESULT.json", "INTERNAL_ARTIFACT_BLOCKED"],
    ["docs/.env.local", "SECRET_CANDIDATE_BLOCKED"], ["docs/credentials/test", "SECRET_CANDIDATE_BLOCKED"]
  ]) {
    await expect(service.upload({ ...input, path })).rejects.toMatchObject({ code });
  }
  await expect(service.upload({ ...input, repo_id: "unknown" })).rejects.toMatchObject({ code: "UNKNOWN_REPO" });
  if (process.platform !== "win32") {
    await writeFile(join(root, ".env"), "private");
    await link(join(root, ".env"), join(root, "hard"));
    await symlink(join(root, ".env"), join(root, "soft"));
    await symlink(tmpdir(), join(root, "docs/outside"));
    await expect(service.upload({ ...input, path: "hard" })).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
    for (const path of ["soft", "docs/outside/child/nope"]) {
      await expect(service.upload({ ...input, path })).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
    }
  }
});

test("blocks split secret values before publication and discards rejected bytes", async () => {
  const { service, scratch, path } = await setup();
  for (const [prefix, rest] of [["pass", "word=synthetic-value"], ["-----BEGIN ", "RSA PRIVATE KEY-----"]]) {
    const input = upload(prefix + rest);
    await service.upload({ ...input, ...chunk(0, prefix) });
    await expect(service.upload({ ...input, ...chunk(prefix.length, rest) })).rejects
      .toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED", message: expect.not.stringContaining(rest) });
    await expect(lstat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readdir(scratch)).toEqual([]);
  }
});

test("serializes duplicate submissions and cannot expose scratch through another repository", async () => {
  const { repo, service, path } = await setup();
  const input = upload("abc");
  const duplicate = { ...input, ...chunk(0, "abc") };
  const both = await Promise.all([service.upload(duplicate), service.upload(duplicate)]);
  expect(both.map(result => result.changed)).toEqual([true, false]);
  expect(await readFile(path, "utf8")).toBe("abc");
  const registry = await RootRegistry.fromConfig({
    repos: [{ ...repo, writes: { enabled: true } }, { ...repo, repo_id: "other", root: tmpdir() }]
  });
  await expect(new FileTransferService(registry).upload(input)).rejects.toMatchObject({
    code: "VALIDATION_ERROR", message: expect.stringContaining("outside all exposed repositories")
  });
});
