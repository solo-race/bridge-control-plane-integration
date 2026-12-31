import { open, type FileHandle } from "node:fs/promises";

type BoundedReadResult = {
  buffer: Buffer;
  truncated: boolean;
};

// Positional reads can complete short even before EOF. Never consume more
// than the caller's buffer or change the handle's shared file position.
export async function readAt(file: FileHandle, buffer: Buffer, position: number, signal?: AbortSignal) {
  let used = 0;
  while (used < buffer.length) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, used, buffer.length - used, position + used);
    if (!bytesRead) break;
    used += bytesRead;
  }
  return used;
}

export async function readFilePrefix(absolutePath: string, maxBytes: number): Promise<BoundedReadResult> {
  const handle = await open(absolutePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    const bytesRead = await readAt(handle, buffer, 0);
    return {
      buffer: buffer.subarray(0, Math.min(bytesRead, maxBytes)),
      truncated: bytesRead > maxBytes
    };
  } finally {
    await handle.close();
  }
}
