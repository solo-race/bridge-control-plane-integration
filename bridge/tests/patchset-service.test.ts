import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, readFile, realpath, rename, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import { FileWriter } from "../src/services/file-writer.js";
import { PatchsetService } from "../src/services/patchset-service.js";
import { OperationsPolicy } from "../src/services/operations-policy.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { WritePolicy } from "../src/services/write-policy.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

const execFileAsync = promisify(execFile);

vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>();
  return { ...fs, realpath: vi.fn(fs.realpath) };
});

describe("PatchsetService", () => {
  test("prepares create and full-file modify manifest without touching target files", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);

    const result = await service.prepare({
      repo_id: "fixture",
      intent: "Update docs and app",
      base_head_sha: "a".repeat(40),
      files: [
        {
          path: "docs/new.md",
          operation: "create",
          content: "New docs\n",
          expected_missing: true
        },
        {
          path: "src/app.ts",
          operation: "modify",
          content: "export function safeFetch() {\n  return fetch('/api/accounts');\n}\n",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n")
        }
      ]
    });

    expect(result).toMatchObject({
      ok: true,
      patchset_id: expect.stringMatching(/^patchset-/),
      manifest_path: expect.stringMatching(/^\.chatgpt\/patchsets\/patchset-.*\/manifest\.json$/),
      affected_paths: ["docs/new.md", "src/app.ts"],
      warnings: [],
      next_tool_payloads: {
        repo_apply_patchset: {
          repo_id: "fixture",
          patchset_id: result.patchset_id,
          expected_head_sha: "a".repeat(40)
        }
      }
    });
    expect(result.manifest.counts).toEqual({ files: 2, creates: 1, modifies: 1, deletes: 0, renames: 0, edits: 0 });
    expect(result.manifest.files.map((file) => file.new_sha256)).toEqual([
      sha256("New docs\n"),
      sha256("export function safeFetch() {\n  return fetch('/api/accounts');\n}\n")
    ]);

    await expect(access(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
    await expect(readFile(join(fixture.root, result.manifest_path), "utf8")).resolves.toContain(result.patchset_id);
  });

  test("prepare rejects duplicate paths", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);

    await expect(service.prepare({
      repo_id: "fixture",
      intent: "Duplicate",
      files: [
        { path: "docs/a.md", operation: "create", content: "A\n", expected_missing: true },
        { path: "docs/a.md", operation: "create", content: "B\n", expected_missing: true }
      ]
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      diagnostics: { failed_path: "docs/a.md" }
    });
  });

  test("apply rejects stale patchset before writing any files", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Stale apply",
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true },
        { path: "src/app.ts", operation: "modify", content: "changed\n", expected_old_sha256: "0".repeat(64) }
      ]
    });

    await expect(service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id
    })).rejects.toMatchObject({
      code: "WRITE_STALE_EXPECTED_SHA",
      diagnostics: {
        failed_path: "src/app.ts",
        expected_old_sha256: "0".repeat(64)
      }
    });

    await expect(access(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
  });

  test("apply rejects a stale actual Git HEAD before writing target files", async () => {
    const fixture = await createRepoFixture();
    const expectedHead = await initGitRepo(fixture.root);
    const service = createService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Actual HEAD guard",
      base_head_sha: expectedHead,
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });

    await writeFile(join(fixture.root, "docs", "guide.md"), "advanced\n", "utf8");
    await execFileAsync("git", ["add", "--", "docs/guide.md"], { cwd: fixture.root });
    await execFileAsync("git", ["commit", "-m", "advance head"], { cwd: fixture.root });

    await expect(service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: expectedHead
    })).rejects.toMatchObject({
      code: "GIT_HEAD_MISMATCH",
      diagnostics: { expected_head_sha: expectedHead }
    });
    await expect(access(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("apply writes all files and records patchset ledger metadata", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Apply patchset",
      base_head_sha: head,
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true },
        {
          path: "src/app.ts",
          operation: "modify",
          content: "export function safeFetch() {\n  return fetch('/api/accounts');\n}\n",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n")
        }
      ]
    });

    const target = { repo_id: "fixture", patchset_id: prepared.patchset_id, expected_head_sha: head };
    const planned = await service.apply({ ...target, dry_run: true });
    expect(planned.operation_receipt).toBeUndefined();
    expect(planned.rollback_hint).toBeUndefined();
    expect(planned.next_tool_payloads.repo_rollback_patchset).toBeUndefined();
    await expect(readFile(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(fixture.root, ".chatgpt", "operations", "ledger.jsonl"))).rejects.toMatchObject({ code: "ENOENT" });

    const result = await service.apply(target);
    expect(result).toMatchObject({ ...planned, dry_run: false });

    expect(result).toMatchObject({
      ok: true,
      dry_run: false,
      patchset_id: prepared.patchset_id,
      operation_id: expect.stringMatching(/^write-/),
      changed_paths: ["docs/new.md", "src/app.ts"],
      created_paths: ["docs/new.md"],
      modified_paths: ["src/app.ts"],
      counts: { files: 2, changed: 2, created: 1, modified: 1 },
      rollback_hint: {
        executable: true,
        reason: expect.stringContaining("repo_rollback_patchset")
      },
      operation_receipt: {
        path: ".chatgpt/operations/last-write.json",
        ledger_path: ".chatgpt/operations/ledger.jsonl"
      },
      next_tool_payloads: {
        repo_review_patchset: { repo_id: "fixture", patchset_id: prepared.patchset_id },
        repo_rollback_patchset: {
          repo_id: "fixture",
          patchset_id: prepared.patchset_id,
          expected_head_sha: head
        }
      }
    });
    await expect(readFile(join(fixture.root, "docs", "new.md"), "utf8")).resolves.toBe("New\n");
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("safeFetch");

    const ledger = await readFile(join(fixture.root, ".chatgpt", "operations", "ledger.jsonl"), "utf8");
    const entries = ledger.trim().split("\n").map((line) => JSON.parse(line));
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      tool: "repo_apply_patchset",
      event_type: "write_applied",
      patchset_id: prepared.patchset_id,
      operation_id: result.operation_id,
      changed_paths: ["docs/new.md", "src/app.ts"]
    });
    const receipt = JSON.parse(
      await readFile(join(fixture.root, ".chatgpt", "operations", "last-write.json"), "utf8")
    );
    expect(receipt.rollback_hint.executable).toBe(true);
  });

  test("review preserves session metadata and rollback refuses a recorded commit link", async () => {
    const { root } = await createRepoFixture();
    const head = await initGitRepo(root);
    const service = createRollbackService(root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Linked patchset",
      work_session_id: "docs-session",
      base_head_sha: head,
      files: [{ path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }]
    });
    const target = { repo_id: "fixture", patchset_id: prepared.patchset_id };
    await service.apply(target);
    const ledgerPath = join(root, ".chatgpt", "operations", "ledger.jsonl");
    const entry = JSON.parse(await readFile(ledgerPath, "utf8"));
    expect(entry.work_session_id).toBe("docs-session");
    await writeFile(ledgerPath, JSON.stringify({ ...entry, commit_sha: head, validation_ids: undefined }) + "\n");
    await expect(service.review(target)).resolves.toMatchObject({
      applied: true,
      manifest: { work_session_id: "docs-session" }
    });
    await expect(service.rollback({ ...target, expected_head_sha: head })).rejects.toMatchObject({
      code: "PATCHSET_ALREADY_COMMITTED"
    });
    await expect(readFile(join(root, "docs", "new.md"), "utf8")).resolves.toBe("New\n");
  });

  test.each([true, false])("a later commit cannot authorize rollback with a replacement HEAD (dry_run: %s)", async (dry_run) => {
    const { root } = await createRepoFixture();
    const head = await initGitRepo(root);
    const service = createRollbackService(root);
    const { patchset_id } = await service.prepare({
      repo_id: "fixture",
      intent: "Apply before commit",
      files: [
        { path: "docs/guide.md", operation: "modify", content: "Committed\n" },
        { path: "docs/new.md", operation: "create", content: "Pending\n", expected_missing: true }
      ]
    });
    const target = { repo_id: "fixture", patchset_id };
    await service.apply({ ...target, expected_head_sha: head });
    await execFileAsync("git", ["commit", "-m", "partial commit", "--", "docs/guide.md"], { cwd: root });
    const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
    await expect(service.rollback({ ...target, expected_head_sha: stdout.trim(), dry_run }))
      .rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(await readFile(join(root, "docs/new.md"), "utf8")).toBe("Pending\n");
    expect((await service.review(target)).rolled_back).toBe(false);
  });

  test.each(["unbound", "different_after"])("rollback refuses %s apply evidence", async (scenario) => {
    const { root } = await createRepoFixture();
    const expected_head_sha = await initGitRepo(root);
    const service = createRollbackService(root);
    const { patchset_id } = await service.prepare({
      repo_id: "fixture", intent: "Check apply evidence",
      files: [{ path: "docs/new.md", operation: "create", content: "Pending\n", expected_missing: true }]
    });
    const target = { repo_id: "fixture", patchset_id };
    if (scenario === "unbound") {
      await service.apply(target);
    } else {
      await service.apply({ ...target, expected_head_sha });
      const path = join(root, ".chatgpt/operations/ledger.jsonl");
      const entry = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...entry, head_sha_after: "0".repeat(40) }) + "\n");
    }
    await expect(service.rollback({ ...target, expected_head_sha })).rejects.toMatchObject({ code: "GIT_HEAD_MISMATCH" });
    expect(await readFile(join(root, "docs/new.md"), "utf8")).toBe("Pending\n");
  });

  test("apply without a bound HEAD keeps rollback guidance accurate but does not invent a rollback payload", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Apply without head",
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });

    const result = await service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id
    });

    expect(result.rollback_hint).toMatchObject({
      executable: false,
      reason: expect.stringContaining("requires an expected Git HEAD")
    });
    expect(result.next_tool_payloads).toEqual({
      repo_review_patchset: { repo_id: "fixture", patchset_id: prepared.patchset_id }
    });
  });

  test("apply does not advertise rollback when its ledger entry cannot be recorded", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Apply without durable rollback state",
      base_head_sha: head,
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });
    await mkdir(join(fixture.root, ".chatgpt", "operations", "ledger.jsonl"), { recursive: true });

    const result = await service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(result.warnings).toContain("OPERATION_LEDGER_APPEND_FAILED");
    expect(result.rollback_hint).toMatchObject({
      executable: false,
      reason: expect.stringContaining("ledger")
    });
    expect(result.operation_receipt).not.toHaveProperty("ledger_path");
    expect(result.next_tool_payloads).toEqual({
      repo_review_patchset: { repo_id: "fixture", patchset_id: prepared.patchset_id }
    });
    const receipt = JSON.parse(
      await readFile(join(fixture.root, ".chatgpt", "operations", "last-write.json"), "utf8")
    );
    expect(receipt.rollback_hint.executable).toBe(false);
    await expect(service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head,
      dry_run: true
    })).rejects.toMatchObject({ code: "PATCHSET_NOT_APPLIED" });
  });

  test("apply restores already written files after an unexpected write failure", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);
    const originalGuide = "# Guide\nSearchable docs\n";
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Rollback failed apply",
      files: [
        {
          path: "docs/guide.md",
          operation: "modify",
          content: "# Changed\n",
          expected_old_sha256: sha256(originalGuide)
        },
        {
          path: "src/app.ts",
          operation: "modify",
          content: "changed\n",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n")
        }
      ]
    });

    const failure = new Error("Second write failed");
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (!input.dry_run && input.path === "src/app.ts") {
        expect(await readFile(join(fixture.root, "docs", "guide.md"), "utf8")).toBe("# Changed\n");
        throw failure;
      }
      return write.call(this, input);
    });
    try {
      await expect(service.apply({
        repo_id: "fixture",
        patchset_id: prepared.patchset_id
      })).rejects.toBe(failure);
    } finally {
      writer.mockRestore();
    }

    await expect(readFile(join(fixture.root, "docs", "guide.md"), "utf8")).resolves.toBe(originalGuide);
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
  });

  test.each(["create", "rename"] as const)("failed %s batch removes only its own empty directories", async (operation) => {
    const { root } = await createRepoFixture();
    await initGitRepo(root);
    const service = createService(root);
    const destination = "docs/existing/new/nested/file.md";
    await mkdir(join(root, "docs/existing"));
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Recover a nested destination",
      files: [
        operation === "create"
          ? { path: destination, operation, content: "First", expected_missing: true }
          : { path: "docs/guide.md", operation, new_path: destination },
        { path: "docs/foreign.md", operation: "create", content: "Second", expected_missing: true },
        { path: "docs/later.md", operation: "create", content: "Third", expected_missing: true }
      ]
    });
    const target = { repo_id: "fixture", patchset_id: prepared.patchset_id };
    await service.apply({ ...target, dry_run: true });
    await expect(access(join(root, "docs/existing/new"))).rejects.toMatchObject({ code: "ENOENT" });
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (!input.dry_run && input.path === "docs/foreign.md") {
        await access(join(root, destination));
        await writeFile(join(root, "docs/foreign.md"), "Another writer");
        await writeFile(join(root, "docs/later.md"), "Not reached");
      }
      return write.call(this, input);
    });
    try {
      await expect(service.apply(target)).rejects.toMatchObject({ code: "WRITE_TARGET_EXISTS" });
    } finally {
      writer.mockRestore();
    }
    await expect(readFile(join(root, "docs/foreign.md"), "utf8")).resolves.toBe("Another writer");
    await expect(readFile(join(root, "docs/later.md"), "utf8")).resolves.toBe("Not reached");
    await expect(readFile(join(root, "docs/guide.md"), "utf8")).resolves.toContain("# Guide");
    await access(join(root, "docs/existing"));
    await expect(access(join(root, "docs/existing/new"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("a failed write does not remove another writer's contents from new directories", async () => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    const prepared = await service.prepare({
      repo_id: "fixture", intent: "Preserve concurrent files",
      files: [
        { path: "docs/new/deep/file", operation: "create", content: "A" },
        { path: "docs/new/other", operation: "create", content: "B", expected_missing: true }
      ]
    });
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (!input.dry_run && input.path === "docs/new/other") {
        await writeFile(join(root, input.path), "Other");
      }
      return write.call(this, input);
    });
    try {
      await expect(service.apply({ repo_id: "fixture", patchset_id: prepared.patchset_id }))
        .rejects.toMatchObject({ code: "WRITE_TARGET_EXISTS" });
    } finally {
      writer.mockRestore();
    }
    await expect(access(join(root, "docs/new/deep"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(root, "docs/new/other"), "utf8")).resolves.toBe("Other");
  });

  test.each(["replace", "redirect"])("recovery leaves a foreign directory alone after %s", async (change) => {
    const { root, outside } = await createRepoFixture();
    const service = createService(root);
    const { patchset_id } = await service.prepare({
      repo_id: "fixture", intent: "Check directory identity",
      files: [{ path: "docs/new/nested/file", operation: "create", content: "A" }]
    });
    const parent = join(root, "docs/new");
    const failure = new Error("Write failed");
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (input.dry_run) return write.call(this, input);
      await rename(parent, join(root, "docs/original"));
      if (change === "redirect") await symlink(outside, parent, "junction");
      else await mkdir(parent);
      await mkdir(join(parent, "nested"));
      throw failure;
    });
    try {
      await expect(service.apply({ repo_id: "fixture", patchset_id })).rejects.toBe(failure);
    } finally {
      writer.mockRestore();
    }
    await access(join(parent, "nested"));
  });

  test("recovery preserves a concurrent edit and undoes unaffected writes", async () => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    const { patchset_id } = await service.prepare({
      repo_id: "fixture", intent: "Recover only unchanged results",
      files: [
        { path: "docs/first", operation: "create", content: "A" },
        { path: "docs/edited", operation: "create", content: "B" },
        { path: "docs/last", operation: "create", content: "C" }
      ]
    });
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (!input.dry_run && input.path === "docs/last") {
        await writeFile(join(root, "docs/edited"), "Another writer");
        throw new Error("Last write failed");
      }
      return write.call(this, input);
    });
    try {
      await expect(service.apply({ repo_id: "fixture", patchset_id })).rejects.toMatchObject({
        code: "PATCHSET_ROLLBACK_DRIFT", diagnostics: { actual_paths: ["docs/edited"] }
      });
    } finally {
      writer.mockRestore();
    }
    await expect(readFile(join(root, "docs/edited"), "utf8")).resolves.toBe("Another writer");
    await expect(access(join(root, "docs/first"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each(["moved", "redirected", "replaced", "recreated"])("a %s parent cannot prevent recovery of unrelated edits", async (change) => {
    const { root, outside } = await createRepoFixture();
    await initGitRepo(root);
    const guide = join(root, "docs/guide.md");
    await writeFile(guide, "Uncommitted work");
    const service = createService(root);
    const path = "docs/new/nested/file";
    const { patchset_id } = await service.prepare({
      repo_id: "fixture", intent: "Recover unrelated edits",
      files: [
        { path: "docs/guide.md", operation: "delete" },
        { path, operation: "create", content: "A" },
        { path: "docs/last", operation: "create", content: "B" }
      ]
    });
    const parent = join(root, "docs/new");
    const write = FileWriter.prototype.write;
    const writer = vi.spyOn(FileWriter.prototype, "write").mockImplementation(async function (this: FileWriter, input) {
      if (!input.dry_run && input.path === "docs/last") {
        await rename(parent, join(root, "docs/moved"));
        if (change === "redirected") await symlink(outside, parent, "junction");
        if (change === "replaced") await writeFile(parent, "Other");
        if (change === "recreated") {
          await mkdir(join(parent, "nested"), { recursive: true });
          await writeFile(join(root, path), "A");
        }
        throw new Error("Final write failed");
      }
      return write.call(this, input);
    });
    try {
      await expect(service.apply({ repo_id: "fixture", patchset_id })).rejects.toMatchObject({
        code: "PATCHSET_ROLLBACK_DRIFT", diagnostics: { actual_paths: [path] }
      });
    } finally {
      writer.mockRestore();
    }
    expect(await readFile(guide, "utf8")).toBe("Uncommitted work");
    if (change === "recreated") expect(await readFile(join(root, path), "utf8")).toBe("A");
    expect(await readFile(join(root, "docs/moved/nested/file"), "utf8")).toBe("A");
  });

  test("a failure while creating parents removes the directories made before the failure", async () => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    const prepared = await service.prepare({
      repo_id: "fixture", intent: "Partial parent creation",
      files: [{ path: "docs/new/nested/file", operation: "create", content: "A" }]
    });
    const failure = new Error("Checking the new directory failed");
    const parent = join(root, "docs/new");
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    let fail = true;
    vi.mocked(realpath).mockImplementation(async (path, options) => {
      if (fail && path === parent) {
        await access(parent);
        fail = false; // Recovery must be able to verify the directory's identity.
        throw failure;
      }
      return fs.realpath(path, options);
    });
    try {
      await expect(service.apply({ repo_id: "fixture", patchset_id: prepared.patchset_id })).rejects.toBe(failure);
    } finally {
      vi.mocked(realpath).mockReset();
    }
    await expect(access(parent)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rollback dry run reports patchset restore and delete actions without mutating", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Rollback preview",
      base_head_sha: head,
      files: [
        {
          path: "docs/guide.md",
          operation: "modify",
          content: "# Changed\n",
          expected_old_sha256: sha256("# Guide\nSearchable docs\n")
        },
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });
    await service.apply({ repo_id: "fixture", patchset_id: prepared.patchset_id, expected_head_sha: head });

    const result = await service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head,
      dry_run: true
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: true,
      patchset_id: prepared.patchset_id,
      restored_paths: ["docs/guide.md"],
      deleted_paths: ["docs/new.md"],
      counts: { restored: 1, deleted: 1, skipped: 0 },
      next_tool_payloads: {
        repo_review_patchset: { repo_id: "fixture", patchset_id: prepared.patchset_id }
      }
    });
    await expect(readFile(join(fixture.root, "docs", "guide.md"), "utf8")).resolves.toBe("# Changed\n");
    await expect(readFile(join(fixture.root, "docs", "new.md"), "utf8")).resolves.toBe("New\n");
  });

  test("rollback restores modified tracked files, deletes created untracked files, and records rollback ledger metadata", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Rollback actual",
      work_session_id: "guide-update",
      files: [
        {
          path: "docs/guide.md",
          operation: "modify",
          content: "# Changed\n",
          expected_old_sha256: sha256("# Guide\nSearchable docs\n")
        },
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });
    await service.apply({ repo_id: "fixture", patchset_id: prepared.patchset_id, expected_head_sha: head });

    const result = await service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(result).toMatchObject({
      ok: true,
      dry_run: false,
      patchset_id: prepared.patchset_id,
      operation_id: expect.stringMatching(/^write-/),
      restored_paths: ["docs/guide.md"],
      deleted_paths: ["docs/new.md"],
      counts: { restored: 1, deleted: 1, skipped: 0 },
      operation_receipt: {
        path: ".chatgpt/operations/last-write.json",
        ledger_path: ".chatgpt/operations/ledger.jsonl"
      }
    });
    await expect(readFile(join(fixture.root, "docs", "guide.md"), "utf8")).resolves.toBe("# Guide\nSearchable docs\n");
    await expect(access(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });

    const ledger = await readFile(join(fixture.root, ".chatgpt", "operations", "ledger.jsonl"), "utf8");
    const entries = ledger.trim().split("\n").map((line) => JSON.parse(line));
    expect(entries.map((entry) => entry.event_type)).toEqual(["write_applied", "patchset_rolled_back"]);
    for (const entry of entries) {
      expect(entry).toMatchObject({ work_session_id: "guide-update", head_sha_before: head });
    }
    expect(entries[1]).toMatchObject({
      tool: "repo_rollback_patchset",
      patchset_id: prepared.patchset_id,
      changed_paths: ["docs/guide.md", "docs/new.md"]
    });
  });

  test("apply and rollback delete and rename patchset operations", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Delete docs and rename app",
      base_head_sha: head,
      files: [
        {
          path: "docs/guide.md",
          operation: "delete",
          expected_old_sha256: sha256("# Guide\nSearchable docs\n")
        },
        {
          path: "src/app.ts",
          operation: "rename",
          new_path: "src/app-renamed.ts",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n")
        }
      ]
    });

    expect(prepared.manifest.counts).toEqual({ files: 2, creates: 0, modifies: 0, deletes: 1, renames: 1, edits: 0 });
    expect(prepared.affected_paths).toEqual(["docs/guide.md", "src/app.ts", "src/app-renamed.ts"]);

    const applied = await service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(applied).toMatchObject({
      ok: true,
      dry_run: false,
      changed_paths: ["docs/guide.md", "src/app.ts", "src/app-renamed.ts"],
      deleted_paths: ["docs/guide.md"],
      renamed_paths: [{ from: "src/app.ts", to: "src/app-renamed.ts" }],
      counts: { files: 2, changed: 2, created: 0, modified: 0, deleted: 1, renamed: 1 }
    });
    await expect(access(join(fixture.root, "docs", "guide.md"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(access(join(fixture.root, "src", "app.ts"))).rejects.toMatchObject({ code: "ENOENT" });
    await expect(readFile(join(fixture.root, "src", "app-renamed.ts"), "utf8")).resolves.toContain("rawFetch");

    const rolledBack = await service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(rolledBack).toMatchObject({
      ok: true,
      patchset_id: prepared.patchset_id,
      restored_paths: ["docs/guide.md", "src/app.ts"],
      deleted_paths: ["src/app-renamed.ts"],
      counts: { restored: 2, deleted: 1, skipped: 0 }
    });
    await expect(readFile(join(fixture.root, "docs", "guide.md"), "utf8")).resolves.toBe("# Guide\nSearchable docs\n");
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
    await expect(access(join(fixture.root, "src", "app-renamed.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("apply and rollback structured edit hunks", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Patch app with hunks",
      base_head_sha: head,
      files: [
        {
          path: "src/app.ts",
          operation: "edit",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n"),
          hunks: [
            { find: "rawFetch", replace: "safeFetch" },
            { find: "/api/users", replace: "/api/accounts" }
          ]
        }
      ]
    });

    expect(prepared.manifest.counts).toEqual({ files: 1, creates: 0, modifies: 0, deletes: 0, renames: 0, edits: 1 });
    expect(prepared.manifest.files[0]).toMatchObject({
      path: "src/app.ts",
      operation: "edit",
      hunk_count: 2
    });

    const applied = await service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(applied).toMatchObject({
      ok: true,
      dry_run: false,
      changed_paths: ["src/app.ts"],
      modified_paths: ["src/app.ts"],
      counts: { files: 1, changed: 1, created: 0, modified: 1, deleted: 0, renamed: 0, edited: 1 },
      hunk_diagnostics: [
        { path: "src/app.ts", hunk_index: 0, status: "matched", occurrences: 1 },
        { path: "src/app.ts", hunk_index: 1, status: "matched", occurrences: 1 }
      ]
    });
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toBe(
      "export function safeFetch() {\n  return fetch('/api/accounts');\n}\n"
    );

    const rolledBack = await service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    });

    expect(rolledBack).toMatchObject({
      ok: true,
      restored_paths: ["src/app.ts"],
      deleted_paths: [],
      counts: { restored: 1, deleted: 0, skipped: 0 }
    });
    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
  });

  test.each([true, false])("structured hunks use literal replacement text (dry_run=%s)", async (dry_run) => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    const path = "docs/guide.md";
    const { patchset_id } = await service.prepare({
      repo_id: "fixture",
      intent: "Replace a literal marker",
      files: [{ path, operation: "edit", hunks: [
        { find: "Guide", replace: "$&" },
        { find: "$&", replace: "Title" }
      ] }]
    });

    const result = await service.apply({ repo_id: "fixture", patchset_id, dry_run });
    expect(result.hunk_diagnostics).toEqual([
      { path, hunk_index: 0, status: "matched", occurrences: 1 },
      { path, hunk_index: 1, status: "matched", occurrences: 1 }
    ]);
    expect(await readFile(join(root, path), "utf8")).toBe(dry_run ? "# Guide\nSearchable docs\n" : "# Title\nSearchable docs\n");
  });

  test.each([true, false])("structured hunks reject overlapping matches before any writes (dry_run=%s)", async (dry_run) => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    const path = "docs/guide.md";
    await writeFile(join(root, path), "aaa");
    const { patchset_id } = await service.prepare({
      repo_id: "fixture",
      intent: "Reject an ambiguous anchor",
      files: [
        { path: "docs/new.md", operation: "create", content: "New\n" },
        { path, operation: "edit", hunks: [{ find: "aa", replace: "changed" }] }
      ]
    });

    await expect(service.apply({ repo_id: "fixture", patchset_id, dry_run })).rejects.toMatchObject({
      code: "PATCHSET_HUNK_VALIDATION_FAILED",
      diagnostics: { hunks: [{ path, hunk_index: 0, status: "not_unique", occurrences: 2 }] }
    });
    await expect(access(join(root, "docs/new.md"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(join(root, path), "utf8")).toBe("aaa");
  });

  test("structured edit preflight rejects an aliased parent before inspecting hunks", async () => {
    const { root } = await createRepoFixture();
    const service = createService(root);
    await symlink(join(root, "src"), join(root, "docs", "alias"), "dir");
    const { patchset_id } = await service.prepare({
      repo_id: "fixture",
      intent: "Do not edit through an alias",
      files: [{ path: "docs/alias/app.ts", operation: "edit", hunks: [{ find: "absent", replace: "changed" }] }]
    });
    await expect(service.apply({ repo_id: "fixture", patchset_id })).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
  });

  test("apply reports per-hunk diagnostics before writing structured edit hunks", async () => {
    const fixture = await createRepoFixture();
    const service = createService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Reject bad hunks",
      files: [
        {
          path: "src/app.ts",
          operation: "edit",
          expected_old_sha256: sha256("export function rawFetch() {\n  return fetch('/api/users');\n}\n"),
          hunks: [
            { find: "rawFetch", replace: "safeFetch" },
            { find: "doesNotExist", replace: "unused" }
          ]
        },
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });

    await expect(service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id
    })).rejects.toMatchObject({
      code: "PATCHSET_HUNK_VALIDATION_FAILED",
      diagnostics: {
        failed_path: "src/app.ts",
        hunk_index: 1,
        hunks: [
          { path: "src/app.ts", hunk_index: 0, status: "matched", occurrences: 1 },
          { path: "src/app.ts", hunk_index: 1, status: "not_found", occurrences: 0 }
        ]
      }
    });

    await expect(readFile(join(fixture.root, "src", "app.ts"), "utf8")).resolves.toContain("rawFetch");
    await expect(access(join(fixture.root, "docs", "new.md"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("apply rejects delete of untracked paths", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    await writeFile(join(fixture.root, "docs", "scratch.md"), "Scratch\n");
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Delete scratch",
      base_head_sha: head,
      files: [
        { path: "docs/scratch.md", operation: "delete", expected_old_sha256: sha256("Scratch\n") }
      ]
    });

    await expect(service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      diagnostics: { failed_path: "docs/scratch.md" }
    });
    await expect(readFile(join(fixture.root, "docs", "scratch.md"), "utf8")).resolves.toBe("Scratch\n");
  });

  test("rename cannot create a missing directory through an aliased ancestor", async () => {
    const { root } = await createRepoFixture();
    await initGitRepo(root);
    const service = createService(root);
    await symlink(join(root, "src"), join(root, "docs", "alias"), "dir");
    const { patchset_id } = await service.prepare({
      repo_id: "fixture",
      intent: "Check rename destination",
      files: [{ path: "docs/guide.md", operation: "rename", new_path: "docs/alias/missing/guide.md" }]
    });
    await expect(service.apply({ repo_id: "fixture", patchset_id })).rejects.toMatchObject({
      code: "SYMLINK_ESCAPE_REJECTED"
    });
    await expect(access(join(root, "docs/guide.md"))).resolves.toBeUndefined();
    await expect(access(join(root, "src/missing"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("apply rejects rename of untracked paths", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    await writeFile(join(fixture.root, "src", "scratch.ts"), "export const scratch = true;\n");
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Rename scratch",
      base_head_sha: head,
      files: [
        {
          path: "src/scratch.ts",
          operation: "rename",
          new_path: "src/scratch-renamed.ts",
          expected_old_sha256: sha256("export const scratch = true;\n")
        }
      ]
    });

    await expect(service.apply({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    })).rejects.toMatchObject({
      code: "VALIDATION_ERROR",
      diagnostics: { failed_path: "src/scratch.ts" }
    });
    await expect(readFile(join(fixture.root, "src", "scratch.ts"), "utf8")).resolves.toBe("export const scratch = true;\n");
    await expect(access(join(fixture.root, "src", "scratch-renamed.ts"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("rollback rejects drifted patchset paths before mutating", async () => {
    const fixture = await createRepoFixture();
    const head = await initGitRepo(fixture.root);
    const service = createRollbackService(fixture.root);
    const prepared = await service.prepare({
      repo_id: "fixture",
      intent: "Rollback drift",
      base_head_sha: head,
      files: [
        {
          path: "docs/guide.md",
          operation: "modify",
          content: "# Changed\n",
          expected_old_sha256: sha256("# Guide\nSearchable docs\n")
        },
        { path: "docs/new.md", operation: "create", content: "New\n", expected_missing: true }
      ]
    });
    await service.apply({ repo_id: "fixture", patchset_id: prepared.patchset_id, expected_head_sha: head });
    await execFileAsync("node", ["-e", "require('fs').writeFileSync('docs/new.md', 'Drift\\n')"], { cwd: fixture.root });

    await expect(service.rollback({
      repo_id: "fixture",
      patchset_id: prepared.patchset_id,
      expected_head_sha: head
    })).rejects.toMatchObject({
      code: "PATCHSET_ROLLBACK_DRIFT",
      diagnostics: { failed_path: "docs/new.md" }
    });

    await expect(readFile(join(fixture.root, "docs", "guide.md"), "utf8")).resolves.toBe("# Changed\n");
    await expect(readFile(join(fixture.root, "docs", "new.md"), "utf8")).resolves.toBe("Drift\n");
  });
});

function createService(root: string): PatchsetService {
  return new PatchsetService(root, new PathSandbox(root), new WritePolicy({
    enabled: true,
    allowed_globs: ["docs/**", "src/**"]
  }));
}

function createRollbackService(root: string): PatchsetService {
  return new PatchsetService(
    root,
    new PathSandbox(root),
    new WritePolicy({
      enabled: true,
      allowed_globs: ["docs/**", "src/**"]
    }),
    new OperationsPolicy({
      enabled: true,
      git_stage_enabled: true,
      git_commit_enabled: true,
      cleanup_enabled: true
    })
  );
}

async function initGitRepo(root: string): Promise<string> {
  await execFileAsync("git", ["init"], { cwd: root });
  // Pin line endings so restore assertions stay host-independent (CI defaults to autocrlf=false).
  await execFileAsync("git", ["config", "core.autocrlf", "false"], { cwd: root });
  await execFileAsync("git", ["config", "user.email", "fixture@example.com"], { cwd: root });
  await execFileAsync("git", ["config", "user.name", "Fixture"], { cwd: root });
  await execFileAsync("git", ["add", "--", "docs/guide.md", "src/app.ts"], { cwd: root });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: root });
  const { stdout } = await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root });
  return stdout.trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}
