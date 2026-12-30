import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { sha256 } from "../runtime/sha256.js";
import type { WriteChange, WriteFileInput, WriteFileResult, WriteGroupedEditChange } from "../contracts/write.contract.js";
import { RepoReaderError } from "../runtime/errors.js";
import { atomicWriteFile, isNotFoundError } from "../runtime/fs-helpers.js";
import { checkParents, PathSandbox, validateRepoPath } from "./path-sandbox.js";
import { hasNewSecretValue, hasSecretValue } from "../policies/secret-patterns.js";
import { WritePolicy } from "./write-policy.js";

type WriteInput = Omit<WriteFileInput, "repo_id"> | (Omit<WriteGroupedEditChange, "type"> & { action: "edit"; dry_run?: boolean });
type WriteResult = Omit<WriteFileResult, "action"> & { action: WriteChange["type"] };
const textDecoder = new TextDecoder("utf-8", { fatal: true });

type ExistingTarget = {
  exists: true;
  repoPath: string;
  absolutePath: string;
  oldContent: Buffer;
  oldText: string;
  oldSha256: string;
  mode: number;
};

type NewTarget = {
  exists: false;
  repoPath: string;
  absolutePath: string;
};

type WriteTarget = ExistingTarget | NewTarget;

export class FileWriter {
  constructor(
    private readonly root: string,
    private readonly sandbox: PathSandbox,
    private readonly policy: WritePolicy
  ) {}

  async write(input: WriteInput): Promise<WriteResult> {
    const action = input.action ?? "write";
    const repoPath = validateRepoPath(input.path);
    const dryRun = input.dry_run ?? false;
    this.policy.assertAllowed({ path: repoPath, bytes: 0, action });

    const createDirs = input.action !== "edit" && Boolean(input.create_dirs);
    const target = await this.resolveTarget(repoPath, createDirs, dryRun);
    assertPreconditions(target, input);
    const nextText = computeNextText(input, target);
    const hasBlockedSecret = target.exists && action !== "write"
      ? hasNewSecretValue(target.oldText, nextText)
      : hasSecretValue(nextText);
    if (hasBlockedSecret) {
      throw new RepoReaderError("SECRET_CANDIDATE_BLOCKED", `Secret content blocked: ${repoPath}`);
    }
    const nextContent = Buffer.from(nextText, "utf8");
    this.policy.assertAllowed({ path: repoPath, bytes: nextContent.byteLength, action });

    const newSha256 = sha256(nextContent);
    const changed = !target.exists || target.oldSha256 !== newSha256;
    if (!dryRun && changed) {
      await atomicWriteFile(target.absolutePath, nextContent, target.exists ? target.mode : undefined);
    }
    return {
      ok: true,
      path: repoPath,
      action,
      dry_run: dryRun,
      changed,
      created: !target.exists,
      bytes_written: dryRun || !changed ? 0 : nextContent.byteLength,
      ...(target.exists ? { old_sha256: target.oldSha256 } : {}),
      new_sha256: newSha256,
      summary: summarize(input, repoPath, !target.exists, changed),
      warnings: []
    };
  }

  private async resolveTarget(repoPath: string, createDirs: boolean, dryRun: boolean): Promise<WriteTarget> {
    const resolved = await this.sandbox.resolve(repoPath).catch((error) => {
      if (!isNotFoundError(error)) throw error;
    });
    if (resolved) {
      assertNotRunnerStatus(resolved.realRepoPath);
      await checkParents(this.root, repoPath, "existing");
      if (!resolved.stat.isFile()) {
        throw new RepoReaderError("UNSUPPORTED_FILE_TYPE", `Not a regular file: ${resolved.repoPath}`);
      }
      const oldContent = await readFile(resolved.absolutePath);
      const oldText = decodeUtf8(oldContent, resolved.repoPath);
      return {
        exists: true,
        repoPath: resolved.repoPath,
        absolutePath: resolved.absolutePath,
        oldContent,
        oldText,
        oldSha256: sha256(oldContent),
        mode: resolved.stat.mode
      };
    }

    assertNotRunnerStatus(repoPath);
    if (posix.basename(repoPath).toLowerCase() === "runner.status.json") {
      const parent = await this.sandbox.resolve(posix.dirname(repoPath)).catch((error) => {
        if (!isNotFoundError(error)) throw error;
      });
      if (parent) assertNotRunnerStatus(posix.join(parent.realRepoPath, "runner.status.json"));
    }
    const root = await checkParents(this.root, repoPath, createDirs ? (dryRun ? "allow_missing" : "create") : "existing");
    return {
      exists: false,
      repoPath,
      absolutePath: join(root, repoPath)
    };
  }
}

// Runner status is readable, but is the authority for the execution receipt.
function assertNotRunnerStatus(path: string): void {
  if (/^\.chatgpt\/codex-runs\/[^/]+\/runner\.status\.json$/i.test(path)) {
    throw new RepoReaderError("INTERNAL_ARTIFACT_BLOCKED", "Only the runner can publish run status.");
  }
}

function assertPreconditions(
  target: WriteTarget,
  input: { expected_old_sha256?: string; expected_missing?: boolean }
): void {
  if (input.expected_missing && target.exists) {
    throw new RepoReaderError("WRITE_TARGET_EXISTS", `Path already exists: ${target.repoPath}`, {
      diagnostics: {
        failed_path: target.repoPath,
        current_sha256: target.oldSha256
      }
    });
  }
  if (input.expected_old_sha256 && !target.exists) {
    throw new RepoReaderError("WRITE_TARGET_MISSING", `File does not exist: ${target.repoPath}`, {
      diagnostics: {
        failed_path: target.repoPath,
        expected_old_sha256: input.expected_old_sha256
      }
    });
  }
  if (input.expected_old_sha256 && target.exists && input.expected_old_sha256 !== target.oldSha256) {
    throw new RepoReaderError("WRITE_STALE_EXPECTED_SHA", `Current file SHA does not match expected_old_sha256: ${target.repoPath}`, {
      diagnostics: {
        failed_path: target.repoPath,
        expected_old_sha256: input.expected_old_sha256,
        current_sha256: target.oldSha256
      }
    });
  }
}

function decodeUtf8(content: Buffer, repoPath: string): string {
  try {
    return textDecoder.decode(content);
  } catch {
    throw new RepoReaderError("BINARY_FILE_REJECTED", `File is not valid UTF-8: ${repoPath}`);
  }
}

function computeNextText(input: WriteInput, target: WriteTarget): string {
  if (input.action === undefined || input.action === "write") {
    return requireContent(input.content, "write");
  }
  if (!target.exists) {
    throw new RepoReaderError("WRITE_TARGET_MISSING", `File does not exist: ${target.repoPath}`);
  }
  if (target.oldContent.includes(0)) {
    throw new RepoReaderError("BINARY_FILE_REJECTED", `Binary file cannot be edited: ${target.repoPath}`);
  }

  const { oldText, repoPath } = target;
  switch (input.action) {
    case "append":
      return oldText + requireContent(input.content, input.action);
    case "prepend":
      return requireContent(input.content, input.action) + oldText;
    case "edit":
      return input.edits.reduce((text, edit) => applyFindEdit(text, edit, repoPath), oldText);
    default:
      return applyFindEdit(oldText, { ...input, type: input.action }, repoPath);
  }
}

function requireContent(content: string | undefined, action: string): string {
  if (typeof content !== "string") {
    throw new RepoReaderError("WRITE_CONTENT_REQUIRED", `content is required for ${action}.`);
  }
  return content;
}

function applyFindEdit(text: string, edit: WriteGroupedEditChange["edits"][number], repoPath: string): string {
  const result = matchEdit(text, edit);
  if (result.status === "not_found") {
    throw new RepoReaderError("WRITE_FIND_NOT_FOUND", `find text was not found in ${repoPath}.`);
  }
  if (result.status === "not_unique") {
    throw new RepoReaderError("WRITE_FIND_NOT_UNIQUE", `find text appears more than once in ${repoPath}.`);
  }
  return result.text;
}

export function matchEdit(text: string, edit: WriteGroupedEditChange["edits"][number]) {
  const { find, type } = edit;
  if (typeof find !== "string" || find.length === 0) {
    throw new RepoReaderError("WRITE_FIND_REQUIRED", `find is required for ${type}.`);
  }
  if (type === "replace" && typeof edit.replace !== "string") {
    throw new RepoReaderError("WRITE_CONTENT_REQUIRED", "replace is required for replace.");
  }
  const first = text.indexOf(find);
  if (first === -1) return { status: "not_found" } as const;
  if (text.indexOf(find, first + 1) !== -1) return { status: "not_unique" } as const;
  if (type === "replace") {
    return { status: "matched", text: text.slice(0, first) + edit.replace + text.slice(first + find.length) } as const;
  }
  const index = type === "insert_before" ? first : first + find.length;
  return { status: "matched", text: text.slice(0, index) + requireContent(edit.content, type) + text.slice(index) } as const;
}

function summarize(input: WriteInput, repoPath: string, created: boolean, changed: boolean): string {
  if (!changed) {
    return `No changes for ${repoPath}.`;
  }
  if (input.action === "edit") {
    const count = input.edits.length;
    return `${input.dry_run ? "Dry run would apply" : "Applied"} ${count} ${count === 1 ? "edit" : "edits"} to ${repoPath}.`;
  }
  if (input.dry_run) {
    return `Dry run would ${created ? "create" : input.action ?? "write"} ${repoPath}.`;
  }
  return `${created ? "Created" : "Updated"} ${repoPath}.`;
}
