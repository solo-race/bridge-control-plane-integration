import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, test, vi } from "vitest";
import { sha256 } from "../src/runtime/sha256.js";
import { queryDelivery, recordDelivery } from "../src/services/file-delivery.js";
import { readGitOperation } from "../src/services/git-operation.js";
import { RootRegistry } from "../src/services/root-registry.js";

async function setup() {
  const home = await mkdtemp(join(tmpdir(), "bridge-receipts-"));
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(home, { recursive: true, force: true });
  });
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  const root = join(home, "repo");
  await mkdir(root);
  const registry = await RootRegistry.fromConfig({ repos: [{ repo_id: "demo", display_name: "Demo", root }] });
  const parent = join(home, ".local", "state", "codex-workspace");
  const key = sha256("file");
  return { root, registry, parent, artifact: { registry, key, digest: key } };
}

test("delivery checks both slots independently after validating one directory", async () => {
  const { artifact, registry, root, parent } = await setup();
  const at = new Date().toISOString();
  const chunk = { at, offset: 0, next_offset: 1, chunk_sha256: artifact.digest };
  await expect(recordDelivery(artifact, chunk)).resolves.toBeUndefined();
  const directory = join(parent, "delivery");
  const target = join(root, "sensitive-receipt.json");
  const unsafe = JSON.stringify({ key: artifact.key, receipt: { at, offset: 0, code: "FILE_CHANGED" } });
  await writeFile(target, unsafe);
  const slot = join(directory, `${artifact.key}.last_error.json`);
  // Junctions work on native Windows without the file symlink privilege.
  if (process.platform === "win32") await symlink(root, slot, "junction");
  else await symlink(target, slot, "file");
  const list = vi.spyOn(registry, "list");
  const warnings: string[] = [];
  expect(await queryDelivery(artifact, null, warnings)).toEqual({
    source_error: null, last_prepared_chunk: chunk, last_error: null
  });
  expect(list).toHaveBeenCalledTimes(1);
  expect(warnings).toEqual(["DELIVERY_RECEIPT_PATH_REJECTED"]);
  await expect(recordDelivery(artifact, { at, offset: 1, code: "FILE_CHANGED" }))
    .resolves.toBe("DELIVERY_RECEIPT_PATH_REJECTED");
  expect(await readFile(target, "utf8")).toBe(unsafe);
});

test("delivery reports expected I/O separately from a redacted internal defect", async () => {
  const { artifact, parent, registry } = await setup();
  const warnings: string[] = [];
  await queryDelivery(artifact, null, warnings);
  expect(warnings).toEqual([]);
  await mkdir(parent, { recursive: true });
  const blocked = join(parent, "delivery");
  await writeFile(blocked, "not a directory");
  await queryDelivery(artifact, null, warnings);
  expect(warnings).toEqual(["DELIVERY_RECEIPT_UNAVAILABLE"]);
  await expect(recordDelivery(artifact, { at: new Date().toISOString(), offset: 0, code: "FILE_CHANGED" }))
    .resolves.toBe("DELIVERY_RECEIPT_UNAVAILABLE");
  await expect(readFile(blocked, "utf8")).resolves.toBe("not a directory");
  vi.spyOn(registry, "list").mockImplementation(() => { throw new TypeError("secret=internal-private-value"); });
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  await queryDelivery(artifact, null, warnings);
  expect(warnings).toEqual(["DELIVERY_RECEIPT_UNAVAILABLE", "DELIVERY_RECEIPT_INTERNAL_ERROR"]);
  expect(log).toHaveBeenCalledWith(expect.stringContaining("delivery_receipt_internal_error"));
  expect(JSON.stringify(log.mock.calls)).not.toContain("internal-private-value");
});

test("a damaged or linked terminal Git receipt never falls back to a valid claim", async () => {
  const { registry, parent, root } = await setup();
  const input = { repo_id: "demo", operation_id: "one" };
  const directory = join(parent, "git");
  await mkdir(directory, { recursive: true });
  const key = sha256(JSON.stringify([registry.get(input.repo_id).root, input.repo_id, input.operation_id]));
  const claim = {
    ...input, status: "running", request: { action: "fetch" },
    started_at: new Date().toISOString(), deadline_at: new Date(Date.now() + 60_000).toISOString()
  };
  const result = join(directory, key + ".result.json");
  await writeFile(join(directory, key + ".json"), JSON.stringify(claim));
  expect(await readGitOperation(registry, input)).toEqual(claim);
  const success = { ...claim, status: "succeeded", completed_at: claim.started_at };
  for (const corrupt of [
    "{invalid", JSON.stringify({ ...claim, operation_id: "other" }),
    JSON.stringify(claim), JSON.stringify(success),
    JSON.stringify({ ...success, request: { action: "push", branch: "release" }, result: { ok: true, remote: "origin" } }),
    JSON.stringify({ ...success, request: { action: "fetch", branch: "release" },
      result: { ok: true, remote: "origin", branch: "other", fetched_sha: "a".repeat(40) } }),
    JSON.stringify({ ...success, request: { action: "fetch", branch: "release" },
      result: { ok: true, remote: "origin", branch: "release" } }),
    JSON.stringify({ ...success, status: "failed", error: { code: "/private/path", message: "failed", retryable: false } })
  ]) {
    await writeFile(result, corrupt);
    await expect(readGitOperation(registry, input)).rejects.toMatchObject({
      code: "GIT_ERROR", diagnostics: { reason: "GIT_RECEIPT_INVALID" }
    });
  }
  await rm(result);
  const target = join(root, "foreign.json");
  await writeFile(target, JSON.stringify(claim));
  if (process.platform === "win32") await symlink(root, result, "junction");
  else await symlink(target, result, "file");
  await expect(readGitOperation(registry, input)).rejects.toMatchObject({
    code: "GIT_ERROR", diagnostics: { reason: "GIT_RECEIPT_PATH_REJECTED" }
  });
});
