import type { BigIntStats } from "node:fs";
import { chmod, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, parse } from "node:path";

// A Windows path rooted on the current drive is not a stable grant or
// executable: the worker and the Bridge may start on different drives.
export function isAbsoluteHostPath(path: string): boolean {
  return isAbsolute(path) && (process.platform !== "win32" || parse(path).root.length > 1);
}

// Use lstat to identify the directory entry, not the target of a link or junction.
export function directoryId(entry: BigIntStats | undefined): string | undefined {
  return entry?.isDirectory() ? `${entry.dev}:${entry.ino}:${entry.birthtimeNs}` : undefined;
}

export async function atomicWriteJson(path: string, value: unknown): Promise<void> {
  await atomicWriteFile(path, Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8"));
}

export async function atomicWriteFile(
  path: string, content: Buffer | string, existingMode?: number, { createParents = true } = {}
): Promise<void> {
  if (createParents) await mkdir(dirname(path), { recursive: true });
  const tempPath = `${path}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  try {
    if (existingMode !== undefined && process.platform !== "win32") {
      const mode = existingMode & 0o777;
      await writeFile(tempPath, content, { mode });
      // Preserve the original rwx bits even under a stricter process umask.
      await chmod(tempPath, mode);
    } else {
      await writeFile(tempPath, content);
    }
    await rename(tempPath, path);
  } catch (error) {
    await rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export function isNotFoundError(error: unknown): boolean {
  return hasFsErrorCode(error, "ENOENT");
}

export function isFileReadError(error: unknown): boolean {
  return hasFsErrorCode(error, "ENOENT", "ENOTDIR", "EISDIR", "ELOOP", "EACCES", "EPERM", "EIO", "ENAMETOOLONG");
}

export function isFileWriteError(error: unknown): boolean {
  return isFileReadError(error) || hasFsErrorCode(error, "EROFS", "ENOSPC", "EDQUOT");
}

export function isAlreadyExistsError(error: unknown): boolean {
  return hasFsErrorCode(error, "EEXIST");
}

export function isAlreadyExistsOrLoop(error: unknown): boolean {
  return hasFsErrorCode(error, "EEXIST", "ELOOP");
}

export function hasFsErrorCode(error: unknown, ...codes: string[]): boolean {
  return typeof error === "object" && error !== null && "code" in error
    && typeof error.code === "string" && codes.includes(error.code);
}
