import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import { FileReader } from "../src/services/file-reader.js";
import { PathSandbox } from "../src/services/path-sandbox.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { createRepoFixture } from "./fixtures/repo-fixture.js";

describe("FileReader", () => {
  test("reads a normal text file with line bounds and metadata", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));

    const result = await reader.read({ path: "src/app.ts", start_line: 2, end_line: 2 });

    expect(result.path).toBe("src/app.ts");
    expect(result.language).toBe("typescript");
    expect(result.total_lines).toBe(4);
    expect(result.start_line).toBe(2);
    expect(result.end_line).toBe(2);
    expect(result.text).toBe("  return fetch('/api/users');");
    expect(result.sha256).toMatch(/^[a-f0-9]{64}$/);
  });

  test("blocks secret candidates even when default excludes are overridden", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));

    await expect(reader.read({ path: ".env", override_default_excludes: true })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("reads safe files whose paths mention secret or credential", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));
    await writeFile(join(fixture.root, "docs", "secret-management.md"), "# Secret Management\nUse placeholders.\n");

    const result = await reader.read({ path: "docs/secret-management.md" });

    expect(result.path).toBe("docs/secret-management.md");
    expect(result.text).toContain("Use placeholders.");
  });

  test("still blocks files inside secrets directories", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));
    await mkdir(join(fixture.root, "secrets"), { recursive: true });
    await writeFile(join(fixture.root, "secrets", "foo.txt"), "not secret\n");

    await expect(reader.read({ path: "secrets/foo.txt" })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("reads public env templates with placeholder-safe content", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));
    const safeContent = [
      "GPT_REPO_CONFIG=./config.local.json",
      "PORT=8787",
      "CONTROL_PLANE_API_KEY=",
      "TUNNEL_CLIENT_BIN=/path/to/tunnel-client",
      ""
    ].join("\n");

    for (const path of [".env.example", ".env.sample", ".env.template", "example.env"]) {
      await writeFile(join(fixture.root, path), safeContent);
      const result = await reader.read({ path, override_default_excludes: true });
      expect(result.path).toBe(path);
      expect(result.text).toContain("GPT_REPO_CONFIG=./config.local.json");
      expect(result.text).toContain("CONTROL_PLANE_API_KEY=");
    }
  });

  test("still blocks real env files and arbitrary env suffixes", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));
    await writeFile(join(fixture.root, ".env.local"), "PORT=8787\n");
    await writeFile(join(fixture.root, ".env.production"), "PORT=8787\n");
    await writeFile(join(fixture.root, ".env.anything"), "PORT=8787\n");

    for (const path of [".env", ".env.local", ".env.production", ".env.anything"]) {
      await expect(reader.read({ path, override_default_excludes: true })).rejects.toMatchObject({
        code: "SECRET_CANDIDATE_BLOCKED"
      });
    }
  });

  test("blocks public env templates containing secret-looking values", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));
    await writeFile(join(fixture.root, ".env.example"), "OPENAI_API_KEY=sk-realSecretValue123\n");

    await expect(reader.read({ path: ".env.example", override_default_excludes: true })).rejects.toMatchObject({
      code: "SECRET_CANDIDATE_BLOCKED"
    });
  });

  test("blocks binary files", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));

    await expect(reader.read({ path: "binary.bin" })).rejects.toMatchObject({
      code: "BINARY_FILE_REJECTED"
    });
  });

  test("allows generated files only with an explicit override warning", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));

    await expect(reader.read({ path: "dist/bundle.js" })).rejects.toMatchObject({
      code: "DEFAULT_EXCLUDE_BLOCKED"
    });

    const result = await reader.read({ path: "dist/bundle.js", override_default_excludes: true });
    expect(result.warnings).toEqual(["Read default-excluded path with override: dist/bundle.js"]);
  });

  test("enforces max_bytes", async () => {
    const fixture = await createRepoFixture();
    const reader = new FileReader(new PathSandbox(fixture.root));

    await expect(reader.read({ path: "src/app.ts", max_bytes: 10 })).rejects.toMatchObject({
      code: "SIZE_LIMIT_EXCEEDED"
    });
  });
});

describe("repo_fetch_file line ranges", () => {
  async function setup() {
    const { root } = await createRepoFixture();
    const registry = await RootRegistry.fromConfig({
      repos: [{ repo_id: "fixture", display_name: "Fixture", root }],
      limits: {}
    });
    return {
      root,
      fetch: (input: Record<string, unknown>) => invokeTool("repo_fetch_file", { repo_id: "fixture", ...input }, { registry })
    };
  }

  test("returns early lines from a large file without exhausting the scan budget", async () => {
    const { root, fetch } = await setup();
    const path = "large.txt";
    const text = `first\r\n你好\n${"tail\n".repeat(500_000)}`;
    await writeFile(join(root, path), text);

    const result = await fetch({ path, start_line: 1, end_line: 2, max_bytes: 12 });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent).toMatchObject({
      path, size_bytes: Buffer.byteLength(text), total_lines: 3,
      start_line: 1, end_line: 2, text: "first\n你好", sha256: ""
    });
    expect(result.structuredContent?.warnings).toContain("Full-file SHA-256 and line count unavailable for this range.");
    await expect(fetch({ path })).resolves.toMatchObject({
      isError: true, structuredContent: { error: { code: "SIZE_LIMIT_EXCEEDED" } }
    });
  });

  test("can skip more than 128,000 bytes and handles CRLF split across chunks", async () => {
    const { root, fetch } = await setup();
    const path = "deep.txt";
    const text = `${"x".repeat(163_832)}\n你好\r\nlast\n`;
    await writeFile(join(root, path), text);
    const wholeFileHash = createHash("sha256").update(text).digest("hex");

    await expect(fetch({ path, start_line: 2, end_line: 2, max_bytes: 6 })).resolves.toMatchObject({
      structuredContent: { text: "你好", end_line: 2, total_lines: 4, sha256: wholeFileHash, warnings: [] }
    });
    await expect(fetch({ path, start_line: 3 })).resolves.toMatchObject({
      structuredContent: { text: "last\n", end_line: 4, total_lines: 4, sha256: wholeFileHash }
    });
    await expect(fetch({ path, start_line: 7 })).resolves.toMatchObject({
      structuredContent: { text: "", end_line: 4, total_lines: 4, sha256: wholeFileHash }
    });
  });

  test("reports the output byte limit for selected UTF-8 text", async () => {
    const { root, fetch } = await setup();
    const path = "utf8.txt";
    await writeFile(join(root, path), "skip\n你好\n");

    await expect(fetch({ path, start_line: 2, end_line: 2, max_bytes: 5 })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: "SIZE_LIMIT_EXCEEDED", message: expect.stringContaining("Requested lines exceed max_bytes") } }
    });
  });

  test("distinguishes an overlong selected line from a scan that cannot reach the requested line", async () => {
    const { root, fetch } = await setup();
    const path = "long-line.txt";
    await writeFile(join(root, path), `${"x".repeat(2_000_000)}\ntarget\n`);

    const output = await fetch({ path, end_line: 1 });
    const scan = await fetch({ path, start_line: 2, end_line: 2 });

    expect(output).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "SIZE_LIMIT_EXCEEDED", message: expect.stringContaining("Requested lines exceed max_bytes") } }
    });
    expect(scan).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "SIZE_LIMIT_EXCEEDED", message: expect.stringContaining("Line scan exceeds") } }
    });
    expect(output.structuredContent).not.toHaveProperty("text");
    expect(scan.structuredContent).not.toHaveProperty("text");
  });

  test("does not expose a private key body when its markers are outside the requested lines", async () => {
    const { root, fetch } = await setup();
    const path = "notes.txt";
    await writeFile(join(root, path), `${"x".repeat(16_376)}-----BEGIN PRIVATE KEY-----\nbody\n-----END PRIVATE KEY-----\n${"tail\n".repeat(500_000)}`);

    const result = await fetch({ path, start_line: 2, end_line: 2 });

    expect(result.isError).not.toBe(true);
    expect(result.structuredContent?.text).toBe("[REDACTED_SECRET]");
    await expect(fetch({ path, start_line: 2, end_line: 2, max_bytes: 5 })).resolves.toMatchObject({
      isError: true,
      structuredContent: { error: { code: "SIZE_LIMIT_EXCEEDED", message: expect.stringContaining("Requested lines exceed max_bytes") } }
    });
  });

  test("preserves whole-template secret checks and path and binary blocks for ranges", async () => {
    const { root, fetch } = await setup();
    await writeFile(join(root, ".env.example"), "PORT=8787\nOPENAI_API_KEY=sk-realSecretValue123\n");

    for (const [path, code] of [
      [".env.example", "SECRET_CANDIDATE_BLOCKED"],
      ["linked-secret.txt", "SYMLINK_ESCAPE_REJECTED"],
      ["../private.txt", "PATH_TRAVERSAL_REJECTED"],
      ["binary.bin", "BINARY_FILE_REJECTED"]
    ]) {
      await expect(fetch({ path, end_line: 1, override_default_excludes: true })).resolves.toMatchObject({
        isError: true, structuredContent: { error: { code } }
      });
    }
  });
});
