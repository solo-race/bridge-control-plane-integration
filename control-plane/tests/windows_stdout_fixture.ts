import { expect, vi } from "vitest";
import type { ChildProcess } from "node:child_process";
import type { Readable } from "node:stream";

// The Windows .cmd launcher retains stdout after the fixture closes it.
// End just this session's reader without intercepting unrelated spawns.
export async function windows_stdout_eof(child: ChildProcess & { stdout: Readable }) {
  expect(child.exitCode).toBeNull();
  expect(child.signalCode).toBeNull();
  child.stdout.push(null);
  child.stdout.read(0);
  await vi.waitFor(() => expect(child.stdout.readableEnded).toBe(true));
}
