import { open } from "node:fs/promises";

export type BoundedReadResult = {
  buffer: Buffer;
  truncated: boolean;
};

export async function readFilePrefix(absolutePath: string, maxBytes: number): Promise<BoundedReadResult> {
  const handle = await open(absolutePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes + 1);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const chunk = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (chunk.bytesRead === 0) break;
      bytesRead += chunk.bytesRead;
    }
    return {
      buffer: buffer.subarray(0, Math.min(bytesRead, maxBytes)),
      truncated: bytesRead > maxBytes
    };
  } finally {
    await handle.close();
  }
}
