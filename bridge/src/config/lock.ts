import { mkdir, rmdir } from "node:fs/promises";
import { dirname } from "node:path";
import { isAlreadyExistsError } from "../runtime/fs-helpers.js";

// Serialize CLI read-modify-rename, not just the final write. Never steal
// another process's lock; a crash requires explicit operator cleanup.
export async function withConfigLock<T>(path: string, edit: () => Promise<T>): Promise<T> {
  const lock = path + ".lock";
  await mkdir(dirname(path), { recursive: true });
  try {
    await mkdir(lock, { mode: 0o700 });
  } catch (error) {
    if (!isAlreadyExistsError(error)) throw error;
    throw new Error(`Configuration busy: ${lock}. Retry after the other edit finishes.`);
  }
  try {
    return await edit();
  } finally {
    await rmdir(lock);
  }
}
