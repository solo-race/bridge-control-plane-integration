import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { McpStdioClient } from "../src/scripts/mcp_stdio_client.js";

function fixture() {
  const cwd = mkdtempSync(join(tmpdir(), "plane-stdio-"));
  const server_path = join(cwd, "peer.mjs");
  writeFileSync(server_path, `
    import { createInterface } from 'node:readline';
    for await (const line of createInterface({ input: process.stdin })) {
      const { id, method, params } = JSON.parse(line);
      if (method === "hang") continue;
      if (method === "bad") { console.log("not JSON"); continue; }
      const result = { structuredContent: params, isError: method === "tools/call" };
      setTimeout(() => console.log(JSON.stringify({ id, result })), id === 1 ? 50 : 0);
    }
  `);
  const client = new McpStdioClient({ cwd, server_path, timeout_seconds: 5 });
  onTestFinished(async () => { await client.close(); rmSync(cwd, { recursive: true }); });
  return client;
}

it("matches out-of-order replies, including structured errors, by ID", async () => {
  const client = fixture();
  const first = client.request("initialize");
  expect(await client.tool("example", { text: "test" })).toEqual({
    name: "example", arguments: { text: "test" }, _mcpIsError: true,
  });
  expect((await first).id).toBe(1);
});

it("bounds missing replies and rejects in-flight requests on broken framing", async () => {
  const client = fixture();
  await expect(client.request("hang", {}, { timeout_seconds: 0.01 })).rejects.toThrow("timed out");
  await expect(Promise.all([client.request("hang"), client.request("bad")])).rejects.toThrow("non-JSON");
  await expect(client.request("another")).rejects.toThrow("non-JSON");
});
