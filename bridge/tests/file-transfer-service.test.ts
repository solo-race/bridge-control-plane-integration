import { createHash } from "node:crypto";
import { link, mkdir, mkdtemp, open, rename, rm, symlink, truncate, writeFile, type FileHandle } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import {
  DownloadFileResultSchema, MAX_CHUNK_BYTES, MAX_TRANSFER_BYTES
} from "../src/contracts/file-transfer.contract.js";
import { FileTransferService } from "../src/services/file-transfer-service.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";

const file = { repo_id: "sample", path: "docs/file.bin" };
const hash = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function setup() {
  const root = await mkdtemp(join(tmpdir(), "bridge-transfer-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, "docs"));
  const repo = { root, repo_id: file.repo_id, display_name: "Sample" };
  const registry = await RootRegistry.fromConfig({ repos: [repo] });
  return { root, repo, registry, path: join(root, file.path), service: new FileTransferService(registry) };
}

test("unexpected transfer failures are sanitized and not advertised as retryable", async () => {
  const { root, service } = await setup();
  const resolve = vi.spyOn(PathSandbox.prototype, "resolve").mockRejectedValueOnce(new Error(root));
  onTestFinished(() => resolve.mockRestore());
  await expect(service.download(file)).rejects.toMatchObject({
    code: "INTERNAL_ERROR", retryable: false, message: expect.not.stringContaining(root)
  });
});

test("downloads a binary file above the text limit with verified, repeatable byte ranges", async () => {
  const { path, service } = await setup();
  const bytes = Buffer.alloc(MAX_CHUNK_BYTES * 2 + 1, Buffer.from([0xff, 0x00, 0x42, 0x10]));
  await writeFile(path, bytes);
  const meta = await service.download({ ...file, max_bytes: 0 });
  expect(meta).toMatchObject({
    size_bytes: bytes.length, sha256: hash(bytes), complete: false,
    offset: 0, next_offset: 0, data_base64: "", chunk_sha256: hash("")
  });
  const chunks: Buffer[] = [];
  let offset = 0;
  for (const size of [MAX_CHUNK_BYTES, MAX_CHUNK_BYTES, 1]) {
    const request = { ...file, offset, expected_sha256: meta.sha256 };
    const part = DownloadFileResultSchema.parse(await service.download(request));
    const chunk = Buffer.from(part.data_base64, "base64");
    expect(chunk.length).toBe(size);
    expect(part).toMatchObject({
      offset, next_offset: offset + size, chunk_sha256: hash(chunk),
      sha256: meta.sha256, complete: offset + size === bytes.length
    });
    expect(await service.download(request)).toEqual(part);
    chunks.push(chunk);
    offset = part.next_offset;
  }
  expect(Buffer.concat(chunks).equals(bytes)).toBe(true);
  await expect(service.download({ ...file, expected_sha256: meta.sha256, offset })).resolves
    .toMatchObject({ data_base64: "", complete: true, next_offset: offset });
  await expect(service.download({ ...file, expected_sha256: meta.sha256, offset: offset + 1 })).rejects
    .toMatchObject({ code: "VALIDATION_ERROR" });
});

test("honors configured per-read quotas and rejects same-size drift on resume", async () => {
  const { repo, path } = await setup();
  await writeFile(path, "你好");
  for (const limits of [{ max_bytes_per_file: 2 }, { max_total_bytes: 2 }]) {
    const service = new FileTransferService(await RootRegistry.fromConfig({ repos: [repo], limits }));
    const part = await service.download(file);
    expect(part.next_offset).toBe(2);
    expect(part.data_base64).toBe(Buffer.from("你好").subarray(0, 2).toString("base64"));
    await writeFile(path, "世界");
    await expect(service.download({ ...file, offset: 2, expected_sha256: part.sha256 })).rejects
      .toMatchObject({ code: "VALIDATION_ERROR", diagnostics: { reason: "FILE_CHANGED" } });
    await writeFile(path, "你好");
  }
});

test("one streaming pass backs concurrent, out-of-order reads across connections and expires safely", async () => {
  const { path, service, registry } = await setup();
  const count = 8;
  const bytes = Buffer.concat(Array.from({ length: count }, (_, index) => Buffer.alloc(MAX_CHUNK_BYTES, index)));
  await writeFile(path, bytes);
  const handle = await open(path, "r");
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const read = vi.spyOn(prototype, "read");
  onTestFinished(() => read.mockRestore());

  const meta = await service.download({ ...file, max_bytes: 0 });
  const request = { ...file, expected_sha256: meta.sha256 };
  expect(meta.sha256).toBe(hash(bytes));
  expect(read).toHaveBeenCalledTimes(count);
  for (let i = 0; i < count; i++) {
    expect(read).toHaveBeenNthCalledWith(i + 1, expect.any(Buffer), 0, MAX_CHUNK_BYTES, i * MAX_CHUNK_BYTES);
  }
  read.mockClear();
  const parts = await Promise.all(Array.from({ length: count }, (_, index) => {
    const offset = (count - 1 - index) * MAX_CHUNK_BYTES;
    return new FileTransferService(registry).download({ ...request, offset });
  }));
  expect(read).toHaveBeenCalledTimes(count);
  expect(Buffer.concat(parts.reverse().map(part => Buffer.from(part.data_base64, "base64"))).equals(bytes)).toBe(true);
  read.mockClear();
  const offset = 3 * MAX_CHUNK_BYTES - 2;
  const expected = bytes.subarray(offset, offset + 4);
  expect(await service.download({ ...request, offset, max_bytes: 4 }))
    .toMatchObject({ data_base64: expected.toString("base64"), chunk_sha256: hash(expected) });
  expect(read).toHaveBeenCalledTimes(2);

  read.mockClear();
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
  onTestFinished(() => now.mockRestore());
  expect(await service.download({ ...request, max_bytes: 0 })).toEqual(meta);
  expect(read).toHaveBeenCalledTimes(count);
});

test("never trusts even identical file metadata when a resumed block has different bytes", async () => {
  const { path, service } = await setup();
  await writeFile(path, Buffer.alloc(2 * MAX_CHUNK_BYTES, 7));
  const { sha256 } = await service.download(file);
  const handle = await open(path, "r");
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  // Simulate a disk returning zeroes instead of the verified second block,
  // with no observable change to path, size, inode, or timestamps.
  const read = vi.spyOn(prototype, "read").mockResolvedValueOnce({
    bytesRead: MAX_CHUNK_BYTES, buffer: Buffer.alloc(MAX_CHUNK_BYTES)
  });
  onTestFinished(() => read.mockRestore());
  await expect(service.download({ ...file, offset: MAX_CHUNK_BYTES, expected_sha256: sha256 })).rejects
    .toMatchObject({ diagnostics: { reason: "FILE_CHANGED" } });
});

test("resumes report replacement, truncation and removal even when requesting an unchanged prefix", async () => {
  const { path, service } = await setup();
  await writeFile(path, "prefix1");
  const { sha256 } = await service.download(file);
  const request = { ...file, max_bytes: 1, offset: 1, expected_sha256: sha256 };
  const error = { diagnostics: { reason: "FILE_CHANGED" } };
  await writeFile(path + ".new", "prefix2");
  await rename(path + ".new", path);
  await expect(service.download(request)).rejects.toMatchObject(error);
  await truncate(path, 4);
  await expect(service.download(request)).rejects.toMatchObject(error);
  await rm(path);
  await expect(service.download(request)).rejects.toMatchObject(error);
});

test("does not reuse a file's contents when a same-size replacement has identical timestamps", async () => {
  const { service, path } = await setup();
  const secret = "password=synthetic-value";
  await writeFile(path, "x".repeat(secret.length));
  const handle = await open(path, "r");
  const original = await handle.stat({ bigint: true });
  const prototype = Object.getPrototypeOf(handle) as FileHandle;
  await handle.close();
  const stat = vi.spyOn(prototype, "stat").mockResolvedValue(original);
  onTestFinished(() => stat.mockRestore());

  await service.download(file);
  await writeFile(path, secret);
  await expect(service.download(file)).rejects.toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
});

test("scans the entire file before any metadata or range, including split secrets and unfinished private keys", async () => {
  const { service, path } = await setup();
  for (const token of ["password=synthetic-value", "-----BEGIN " + "OPENSSH PRIVATE KEY-----"]) {
    const prefix = Buffer.alloc(MAX_CHUNK_BYTES - 3);
    await writeFile(path, Buffer.concat([prefix, Buffer.from(token)]));
    for (const max_bytes of [0, 5, MAX_CHUNK_BYTES]) {
      await expect(service.download({ ...file, max_bytes })).rejects
        .toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
    }
  }
});

test("never splits scanner input within a long credential line, including late batches", async () => {
  const { service, path } = await setup();
  const head = Buffer.alloc(MAX_CHUNK_BYTES + 1, "\n");
  const line = Buffer.alloc(MAX_CHUNK_BYTES - 3, " ");
  const token = Buffer.from('password="synthetic-value"\n');
  await writeFile(path, Buffer.concat([head, line, token]));
  await expect(service.download({ ...file, max_bytes: 0 })).rejects
    .toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
});

test("recognizes arbitrarily split assignments without rejecting split placeholders", async () => {
  const { service, path } = await setup();
  const prefix = "x".repeat(MAX_CHUNK_BYTES - 1) + "测\rpassword" + " ".repeat(MAX_CHUNK_BYTES * 2);
  await writeFile(path, prefix + '="example"');
  expect((await service.download({ ...file, max_bytes: 0 })).complete).toBe(false);
  await writeFile(path, prefix + '="' + "测".repeat(MAX_CHUNK_BYTES) + '"');
  await expect(service.download({ ...file, max_bytes: 1 })).rejects
    .toMatchObject({ code: "SECRET_CANDIDATE_BLOCKED" });
});

test("only returns authorized regular files, even when exclusions are overridden", async () => {
  const { service, root, path } = await setup();
  await writeFile(path, "hello");
  await writeFile(join(root, ".env"), "safe");
  await mkdir(join(root, "dist"));
  await writeFile(join(root, "dist", "file"), "hello");
  await mkdir(join(root, "nested", ".git"), { recursive: true });
  await writeFile(join(root, "nested", "file"), "hello");
  await expect(service.download({ ...file, path: "dist/file" })).rejects.toMatchObject({ code: "DEFAULT_EXCLUDE_BLOCKED" });
  await expect(service.download({ ...file, path: "dist/file", override_default_excludes: true }))
    .resolves.toMatchObject({ warnings: [expect.stringContaining("dist/file")] });
  for (const [candidate, code] of [
    [".env", "SECRET_CANDIDATE_BLOCKED"], ["nested/file", "UNSUPPORTED_FILE_TYPE"],
    ["docs", "UNSUPPORTED_FILE_TYPE"], ["../file", "PATH_TRAVERSAL_REJECTED"],
    [".git/objects/test", "DEFAULT_EXCLUDE_BLOCKED"], ["/etc/password", "ABSOLUTE_PATH_REJECTED"],
    [".chatgpt/codex-runs/x/runner.session.json", "INTERNAL_ARTIFACT_BLOCKED"]
  ]) {
    await expect(service.download({ ...file, path: candidate, override_default_excludes: true })).rejects
      .toMatchObject({ code });
  }
  await expect(service.download({ ...file, repo_id: "unknown" })).rejects.toMatchObject({ code: "UNKNOWN_REPO" });
  await expect(service.download({ ...file, path: "no-file" })).rejects.toMatchObject({
    code: "VALIDATION_ERROR", message: expect.not.stringContaining(root)
  });
  await truncate(path, MAX_TRANSFER_BYTES + 1);
  await expect(service.download({ ...file, max_bytes: 0 })).rejects.toMatchObject({ code: "SIZE_LIMIT_EXCEEDED" });
});

test.skipIf(process.platform === "win32")("rejects symlink and hardlink aliases to protected content", async () => {
  const { root, path, service } = await setup();
  await writeFile(join(root, ".env"), "hidden");
  await link(join(root, ".env"), path);
  await symlink(join(root, ".env"), join(root, "pointer"));
  await symlink(tmpdir(), join(root, "outside"));
  await expect(service.download(file)).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
  await expect(service.download({ ...file, path: "pointer" })).rejects.toMatchObject({ code: "UNSUPPORTED_FILE_TYPE" });
  await expect(service.download({ ...file, path: "outside" })).rejects.toMatchObject({ code: "SYMLINK_ESCAPE_REJECTED" });
});
