import { spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection, createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, onTestFinished, test } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { MAX_CHUNK_BYTES } from "../src/contracts/file-transfer.contract.js";
import { resolveServerHost } from "../src/runtime/network-boundary.js";
import { PNG_FIXTURE } from "./fixtures/bitmap-previews.js";
import { createTempDirectory } from "./fixtures/repo-fixture.js";

const children = new Set<ChildProcess>();
const LEGACY_PROTOCOL_VERSION = "2025-03-26";
// A synthetic client speaking the 2026-07-28 specification, not a connector trace.
const MODERN_PROTOCOL_VERSION = "2026-07-28";
// Starting the source server (including tsx transforms) is slow on mobile PRoot.
const STARTUP_TIMEOUT_MS = 15_000;

describe("server network boundary", { timeout: 25_000 }, () => {
  afterEach(async () => {
    await Promise.all([...children].map((child) => stopChild(child)));
  });

  test("defaults to an explicit loopback binding", async () => {
    const server = await startServer();
    await waitForHealth(server);

    expect(server.output()).toContain(`http://127.0.0.1:${server.port}/mcp`);
  });

  test("normalizes a bracketed IPv6 loopback before passing it to listen", () => {
    expect(resolveServerHost({ GPT_REPO_HOST: "[::1]" })).toBe("::1");
    expect(() => resolveServerHost({ GPT_REPO_HOST: "[::]" })).toThrow("Refusing external MCP bind");
  });

  test("reports a failed HTTP bind as a startup error", async () => {
    const listener = createServer();
    try {
      const port = await listenOnLoopback(listener);
      const server = await startServer({ GPT_REPO_HOST: "127.0.0.1", PORT: String(port) });
      expect(await waitForExit(server.child, STARTUP_TIMEOUT_MS)).toBe(true);
      expect(server.child.exitCode).toBe(1);
      expect(server.output()).toContain("EADDRINUSE");
      expect(server.output()).not.toContain("listening on");
    } finally {
      listener.close();
    }
  });

  test("rejects an external bind unless it is explicitly authorized", async () => {
    const server = await startServer({ GPT_REPO_HOST: "0.0.0.0" });
    const exited = await waitForExit(server.child, STARTUP_TIMEOUT_MS);

    expect(exited).toBe(true);
    expect(server.child.exitCode).not.toBe(0);
    expect(server.output()).toContain("GPT_REPO_ALLOW_EXTERNAL_BIND=true");
  });

  test("rejects browser requests from a non-loopback origin and host", async () => {
    const server = await startServer();
    await waitForHealth(server);

    const response = await httpRequest(server.port, {
      Host: "attacker.example",
      Origin: "https://attacker.example"
    });

    expect(response).toMatchObject({ status: 403, body: "Forbidden origin" });
  });

  test("allows an explicitly authorized external bind", async () => {
    const server = await startServer({
      GPT_REPO_ALLOW_EXTERNAL_BIND: "true",
      GPT_REPO_HOST: "0.0.0.0"
    });

    await waitForHealth(server);
    expect(server.output()).toContain(`http://0.0.0.0:${server.port}/mcp`);
  });

  test("compares the legacy and modern catalogs and preserves stateful discovery rejection", { timeout: 45_000 }, async () => {
    const legacy = await startServer({ GPT_REPO_HTTP_MODE: "stateful" });
    await waitForHealth(legacy);

    // The connector trace only recorded the method, lack of session, and 400.
    const discover = await postMcp(legacy.port, { id: 1, method: "server/discover" });
    expect(discover.status).toBe(400);
    expect(await readMcpResponse(discover)).toMatchObject({ error: { code: -32000 } });
    await waitForOutput(legacy, '"error_category":"invalid_session"');

    const statefulTools = await expectLegacyToolFlow(legacy.port, true);
    await stopChild(legacy.child);

    const stateless = await startServer({ GPT_REPO_HTTP_MODE: "stateless" });
    await waitForHealth(stateless);

    // Discovery is offered but it is not a prerequisite for calls or listing.
    const listed = await postModernMcp(stateless.port, { id: 2, method: "tools/list" });
    expect(listed.headers.get("mcp-session-id")).toBeNull();
    const modernTools = await readToolsList(listed);
    expect(modernTools).toContainEqual(expect.objectContaining({ name: "repo_git_ahead_behind" }));

    const called = await postModernMcp(stateless.port, {
      id: 3,
      method: "tools/call",
      params: { name: "repo_list_roots", arguments: {} }
    });
    expect(called.status).toBe(200);
    expect(called.headers.get("mcp-session-id")).toBeNull();
    expect(await readMcpResponse(called)).toMatchObject({
      id: 3,
      result: { resultType: "complete", structuredContent: { repos: [] } }
    });

    const discovered = await postModernMcp(stateless.port, { id: 1, method: "server/discover" });
    expect(discovered.status).toBe(200);
    expect(discovered.headers.get("mcp-session-id")).toBeNull();
    expect(await readMcpResponse(discovered)).toMatchObject({
      id: 1,
      result: {
        supportedVersions: [MODERN_PROTOCOL_VERSION],
        capabilities: { tools: expect.any(Object) },
        instructions: expect.any(String),
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "gpt-repo-mcp", version: packageJson.version } }
      }
    });

    expect(await expectLegacyToolFlow(stateless.port, false)).toEqual(modernTools);
    const expectedTools = statefulTools.map((tool) => {
      const expected = withoutSchemaDialect(tool);
      // v1 explicitly advertises the legacy default; v2 does not use that field.
      expect(expected.execution).toEqual({ taskSupport: "forbidden" });
      delete expected.execution;
      return expected;
    });
    expect(modernTools.map(withoutSchemaDialect)).toEqual(expectedTools);
  });

  test("default HTTP mode serves modern stateless calls across restarts", { timeout: 45_000 }, async () => {
    const before = await startServer();
    await waitForHealth(before);

    const first = await postModernMcp(before.port, listRootsCall(1));
    expect(first.headers.get("mcp-session-id")).toBeNull();
    await expectListRoots(first, 1);
    await stopChild(before.child);

    const after = await startServer({ PORT: String(before.port) });
    await waitForHealth(after);

    // Send a new read-only request without discovery, initialize, or an old HTTP session.
    const next = await postModernMcp(before.port, listRootsCall(2));
    expect(next.headers.get("mcp-session-id")).toBeNull();
    await expectListRoots(next, 2);
  });

  test("HTTP resumes full-sized file chunks after a restart without logging the payload", { timeout: 45_000 }, async () => {
    const sandbox = await createTempDirectory("bridge-http-transfer-");
    const root = join(sandbox, "repo");
    const digest = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");
    onTestFinished(async () => {
      await rm(sandbox, { recursive: true, force: true });
      await rm(join(tmpdir(), `gpt-repo-uploads-${digest(root)}`), { recursive: true, force: true });
    });
    const env = { GPT_REPO_CONFIG: join(sandbox, "config.json") };
    const file = { repo_id: "sample", path: "docs/data.bin" };
    await mkdir(root);
    await writeFile(env.GPT_REPO_CONFIG, JSON.stringify({
      repos: [{ repo_id: file.repo_id, root, display_name: "Sample", writes: { enabled: true } }]
    }));
    const prefix = Buffer.alloc(MAX_CHUNK_BYTES, Buffer.from([0x00, 0xff, 0x87, 0x43]));
    const suffix = Buffer.from("final chunk");
    const bytes = Buffer.concat([prefix, suffix]);
    const key = { ...file, size_bytes: bytes.length, sha256: digest(bytes), create_dirs: true };
    let id = 0;
    const call = async (port: number, name: string, args: Record<string, unknown>) => {
      const response = await postModernMcp(port, { id: ++id, method: "tools/call", params: { name, arguments: args } });
      expect(response.status).toBe(200);
      return readMcpResponse(response);
    };
    const first = await startServer(env);
    await waitForHealth(first);
    const partial = await call(first.port, "repo_upload_file", {
      ...key, offset: 0, chunk_sha256: digest(prefix), data_base64: prefix.toString("base64")
    });
    expect(partial).toMatchObject({ result: { structuredContent: { next_offset: prefix.length, complete: false } } });
    await stopChild(first.child);
    const second = await startServer(env);
    await waitForHealth(second);
    expect(await call(second.port, "repo_upload_file", key)).toMatchObject({
      result: { structuredContent: { next_offset: prefix.length, complete: false } }
    });
    expect(await call(second.port, "repo_upload_file", {
      ...key, offset: prefix.length, data_base64: suffix.toString("base64")
    })).toMatchObject({ result: { structuredContent: { next_offset: bytes.length, complete: true } } });
    expect((await readFile(join(root, file.path))).equals(bytes)).toBe(true);
    for (const [offset, chunk] of [[0, prefix], [prefix.length, suffix]] as const) {
      expect(await call(second.port, "repo_download_file", { ...file, offset, expected_sha256: key.sha256 }))
        .toMatchObject({ result: { structuredContent: {
          offset, chunk_sha256: digest(chunk), data_base64: chunk.toString("base64"), sha256: key.sha256,
          next_offset: offset + chunk.length, complete: offset + chunk.length === bytes.length
        } } });
    }
    expect(first.output() + second.output()).not.toContain(prefix.toString("base64").slice(0, 64));
    expect(first.output() + second.output()).not.toContain(suffix.toString("base64"));
  });

  test("stateless HTTP returns native images and document review text", async () => {
    const server = await startServer({}, {
      "preview.png": Buffer.from(PNG_FIXTURE, "base64"),
      "word.docx": await readFile(new URL("./fixtures/document-review/word.docx", import.meta.url))
    });
    await waitForHealth(server);

    const response = await postModernMcp(server.port, {
      id: 1,
      method: "tools/call",
      params: { name: "repo_preview_image", arguments: { repo_id: "fixture", path: "preview.png" } }
    });
    expect(response.status).toBe(200);
    expect(await readMcpResponse(response)).toMatchObject({
      id: 1,
      result: {
        resultType: "complete",
        content: [
          { type: "text", text: expect.any(String) },
          { type: "image", mimeType: "image/png", data: PNG_FIXTURE }
        ],
        structuredContent: { path: "preview.png", mime_type: "image/png", width: 2, height: 1 }
      }
    });

    const review = await postModernMcp(server.port, {
      id: 2,
      method: "tools/call",
      params: { name: "repo_review_document", arguments: { repo_id: "fixture", path: "word.docx", limit: 1 } }
    });
    expect(review.status).toBe(200);
    expect(await readMcpResponse(review)).toMatchObject({
      id: 2,
      result: {
        resultType: "complete",
        content: [{ type: "text", text: expect.stringContaining("world & friends") }],
        structuredContent: {
          path: "word.docx", format: "docx", unit: "paragraph",
          items: [{ index: 1, text: "Hello\tworld & friends", truncated: false }], next_start: 2
        }
      }
    });
  });

  test("explicit stateful calls require a new initialize after a restart", { timeout: 45_000 }, async () => {
    const env = { GPT_REPO_HTTP_MODE: "stateful" };
    const before = await startServer(env);
    await waitForHealth(before);
    const oldHeaders = await expectLegacyInitialize(before.port, true);
    await expectListRoots(await postMcp(before.port, listRootsCall(3), oldHeaders), 3);
    await stopChild(before.child);

    const after = await startServer({ ...env, PORT: String(before.port) });
    await waitForHealth(after);

    for (const headers of [oldHeaders, { "MCP-Protocol-Version": LEGACY_PROTOCOL_VERSION }]) {
      const rejected = await postMcp(before.port, listRootsCall(4), headers);
      expect(rejected.status).toBe(400);
      expect(await readMcpResponse(rejected)).toMatchObject({ error: { code: -32000 } });
    }

    const newHeaders = await expectLegacyInitialize(before.port, true);
    expect(newHeaders["Mcp-Session-Id"]).not.toBe(oldHeaders["Mcp-Session-Id"]);
    await expectListRoots(await postMcp(before.port, listRootsCall(5), newHeaders), 5);
  });

  test.each(["stateful", "stateless"])("%s mode enforces HTTP access, protocol and tool validation", async (mode) => {
    const token = "synthetic-route-token";
    const path = `/t/${token}/mcp`;
    const server = await startServer({
      GPT_REPO_HTTP_MODE: mode,
      GPT_REPO_PUBLIC_PATH_TOKEN: token
    });
    await waitForHealth(server);

    const legacyHeaders = mode === "stateful" ? await expectLegacyInitialize(server.port, true, path) : {};
    const post = (message: McpRequest, headers: Record<string, string> = {}, route = path) =>
      mode === "stateless"
        ? postModernMcp(server.port, message, { headers, path: route })
        : postMcp(server.port, message, { ...legacyHeaders, ...headers }, route);

    for (const route of ["/mcp", "/t/wrong-token/mcp"]) {
      const unauthorized = await post(listRootsCall(2), {}, route);
      expect(unauthorized.status).toBe(404);
      await unauthorized.text();
    }
    if (mode === "stateless") {
      await expectModernVersionRejections(server, token);
      const unauthorized = await post({ id: 7, method: "server/discover" }, {}, "/t/wrong-token/mcp");
      expect(unauthorized.status).toBe(404);
      await unauthorized.text();
    }
    const foreignOrigin = await post(listRootsCall(3), { Origin: "https://other.example" });
    expect(foreignOrigin.status).toBe(403);
    expect(await foreignOrigin.text()).toBe("Forbidden origin");
    await expectListRoots(await post(listRootsCall(4)), 4);

    const fetchFile = (id: number, filePath: string | number) => ({
      id,
      method: "tools/call",
      params: { name: "repo_fetch_file", arguments: { repo_id: "not-approved", path: filePath } }
    });
    const badArguments = await post(fetchFile(5, 123));
    expect(badArguments.status).toBe(200);
    expect(await readMcpResponse(badArguments)).toMatchObject({
      id: 5,
      result: { isError: true, content: [{ type: "text", text: expect.stringContaining("Invalid arguments for tool") }] }
    });

    const unapprovedRepo = await post(fetchFile(6, "README.md"));
    expect(unapprovedRepo.status).toBe(200);
    expect(await readMcpResponse(unapprovedRepo)).toMatchObject({
      id: 6,
      result: { isError: true, structuredContent: { ok: false, error: { code: "UNKNOWN_REPO" } } }
    });
  });

  test("stateless mode enforces HTTP and body limits without retaining sessions", async () => {
    const server = await startServer({
      GPT_REPO_HTTP_MODE: "stateless",
      GPT_REPO_MAX_SESSIONS: "1"
    });
    await waitForHealth(server);

    for (const method of ["GET", "DELETE"]) {
      for (const sessionId of [undefined, "stale-test-session"]) {
        const headers = new Headers({ Accept: "text/event-stream" });
        if (sessionId) headers.set("MCP-Session-Id", sessionId);
        const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, { method, headers });
        expect(response.status).toBe(405);
        expect(response.headers.get("allow")).toBe("POST");
        await response.text();
      }
    }

    const oversized = await postModernMcp(server.port, {
      id: 1,
      method: "tools/list",
      // The payload exceeds 2 MiB once the JSON envelope is included.
      params: { padding: "x".repeat(2 * 1024 * 1024) }
    });
    expect(oversized.status).toBe(413);
    await oversized.text();
    // The adapter rejects an oversized Content-Length before reading any bytes
    // and closes the socket. Don't race that response with a 2 MiB client write.
    const plain = { "Content-Type": "text/plain" };
    const overLimit = 2 * 1024 * 1024 + 1;
    expect((await httpRequest(server.port, { ...plain, "Content-Length": String(overLimit) }, "")).status).toBe(413);
    // Also exercise the streaming limit with the actual oversized body.
    expect((await httpRequest(server.port, plain, "x".repeat(overLimit))).status).toBe(413);
    expect((await httpRequest(server.port, plain, "not JSON")).status).toBe(415);

    await expectListRoots(await postModernMcp(server.port, listRootsCall(2)), 2);

    const compressed = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "POST",
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "Content-Encoding": "gzip",
        "MCP-Protocol-Version": LEGACY_PROTOCOL_VERSION
      },
      body: new Uint8Array(gzipSync(JSON.stringify({ jsonrpc: "2.0", ...listRootsCall(3) }))),
      signal: AbortSignal.timeout(3_000)
    });
    await expectListRoots(compressed, 3);
    expect(await readMcpRequestAudits(server, compressed)).toMatchObject([
      { event: "mcp_request_start", mcp_method: "tools/call", mcp_tool: "repo_list_roots" },
      { event: "mcp_request_finish", status_code: 200, mcp_method: "tools/call", mcp_tool: "repo_list_roots" }
    ]);

    for (let index = 0; index < 3; index += 1) {
      const initialized = await initializeSession(server.port);
      expect(initialized.status).toBe(200);
      expect(initialized.sessionId).toBeNull();
    }

    expect(server.output()).not.toContain('"error_category":"session_capacity"');
  });

  test("bounds MCP sessions and releases capacity on DELETE", async () => {
    const server = await startServer({ GPT_REPO_HTTP_MODE: "stateful", GPT_REPO_MAX_SESSIONS: "1" });
    await waitForHealth(server);

    const first = await initializeSession(server.port);
    expect(first.status).toBe(200);
    expect(first.sessionId).toEqual(expect.any(String));

    const rejected = await initializeSession(server.port);
    expect(rejected.status).toBe(503);
    await waitForOutput(server, '"error_category":"session_capacity"');

    const deleted = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      method: "DELETE",
      headers: {
        Accept: "application/json, text/event-stream",
        "mcp-session-id": first.sessionId ?? ""
      }
    });
    await deleted.text();
    expect(deleted.ok).toBe(true);

    const replacement = await initializeSession(server.port);
    expect(replacement.status).toBe(200);
    expect(replacement.sessionId).toEqual(expect.any(String));
  });

  test("an initialize rejected by the transport does not consume session capacity", async () => {
    const server = await startServer({ GPT_REPO_HTTP_MODE: "stateful", GPT_REPO_MAX_SESSIONS: "1" });
    await waitForHealth(server);

    const rejected = await postLegacyInitialize(server.port, { Accept: "application/json" });
    expect(rejected.status).toBe(406);
    await rejected.text();
    const initialized = await initializeSession(server.port);
    expect(initialized.status).toBe(200);
    expect(initialized.sessionId).toEqual(expect.any(String));
    expect(await readMcpRequestAudits(server, rejected)).toMatchObject([
      { event: "mcp_request_start" },
      { event: "mcp_request_finish", status_code: 406 }
    ]);
  });

  test.skipIf(process.platform === "win32")("SIGTERM stops the listener with an unfinished HTTP request", async () => {
    const server = await startServer();
    await waitForHealth(server);
    const socket = createConnection({ host: "127.0.0.1", port: server.port });
    try {
      await once(socket, "connect");
      socket.write("POST /mcp HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: 100\r\n\r\n{");
      await waitForHealth(server);

      server.child.kill("SIGTERM");
      expect(await waitForExit(server.child, 3_000)).toBe(true);
      expect(server.child.exitCode).toBe(0);
    } finally {
      socket.destroy();
    }
  });

  test("audits an invalid session with safe category and request correlation", async () => {
    const server = await startServer({ GPT_REPO_HTTP_MODE: "stateful" });
    await waitForHealth(server);

    const response = await fetch(`http://127.0.0.1:${server.port}/mcp`, {
      headers: { "mcp-session-id": "do-not-log-this-session-id" }
    });

    expect(response.status).toBe(400);
    await response.text();
    expect(await readMcpRequestAudits(server, response)).toMatchObject([
      { event: "mcp_request_start" },
      {
        event: "mcp_request_error",
        status_code: 400,
        error_category: "invalid_session",
        http_method: "GET",
        route: "/mcp",
        mcp_session: "present",
        duration_ms: expect.any(Number)
      },
      { event: "mcp_request_finish", status_code: 400 }
    ]);
    expect(server.output()).not.toContain("do-not-log-this-session-id");
  });
});

async function expectModernVersionRejections(server: Awaited<ReturnType<typeof startServer>>, token: string) {
  const path = `/t/${token}/mcp`;
  const unsupportedVersion = "2099-01-01";
  const bodyMarker = "do-not-log-request-body";
  const inboundId = "do-not-log-inbound-request-id";
  const unsupported = await postModernMcp(server.port, {
    id: 1,
    method: "server/discover",
    params: { clientNote: bodyMarker }
  }, {
    path,
    version: unsupportedVersion,
    headers: { "X-Request-Id": inboundId }
  });
  expect(unsupported.status).toBe(400);
  expect(await readMcpResponse(unsupported)).toMatchObject({
    id: 1,
    error: { code: -32022, data: { supported: [MODERN_PROTOCOL_VERSION], requested: unsupportedVersion } }
  });

  const mismatch = await postModernMcp(server.port, { id: 2, method: "tools/list" }, {
    path,
    headers: { "MCP-Protocol-Version": LEGACY_PROTOCOL_VERSION }
  });
  expect(mismatch.status).toBe(400);
  expect(await readMcpResponse(mismatch)).toMatchObject({ id: 2, error: { code: -32020 } });

  for (const rejected of [mismatch, unsupported]) {
    expect(await readMcpRequestAudits(server, rejected)).toMatchObject([
      { event: "mcp_request_start", route: "/t/[token]/mcp" },
      { event: "mcp_request_finish", status_code: 400, route: "/t/[token]/mcp" }
    ]);
  }
  for (const sensitive of [token, bodyMarker, inboundId, unsupportedVersion]) {
    expect(server.output()).not.toContain(sensitive);
  }
}

async function initializeSession(port: number): Promise<{ status: number; sessionId: string | null }> {
  const response = await postLegacyInitialize(port);
  await response.text();
  return {
    status: response.status,
    sessionId: response.headers.get("mcp-session-id")
  };
}

function postLegacyInitialize(port: number, headers?: Record<string, string>, path?: string) {
  return postMcp(port, {
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: LEGACY_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "session-boundary-test", version: "1.0.0" }
    }
  }, headers, path);
}

async function expectLegacyInitialize(port: number, stateful: boolean, path?: string) {
  const initialized = await postLegacyInitialize(port, undefined, path);
  expect(initialized.status).toBe(200);
  expect(await readMcpResponse(initialized)).toMatchObject({
    id: 1,
    result: { protocolVersion: LEGACY_PROTOCOL_VERSION, serverInfo: { name: "gpt-repo-mcp" } }
  });
  const sessionId = initialized.headers.get("mcp-session-id");
  expect(sessionId).toEqual(stateful ? expect.any(String) : null);

  const headers = {
    "MCP-Protocol-Version": LEGACY_PROTOCOL_VERSION,
    ...(sessionId ? { "Mcp-Session-Id": sessionId } : {})
  };
  const notified = await postMcp(port, { method: "notifications/initialized" }, headers, path);
  expect(notified.status).toBe(202);
  expect(await notified.text()).toBe("");

  return headers;
}

async function expectLegacyToolFlow(port: number, stateful: boolean): Promise<ListedTool[]> {
  const headers = await expectLegacyInitialize(port, stateful);
  const listed = await postMcp(port, { id: 2, method: "tools/list", params: {} }, headers);
  const tools = await readToolsList(listed);

  await expectListRoots(await postMcp(port, listRootsCall(3), headers), 3);
  return tools;
}

function listRootsCall(id: number) {
  return {
    id,
    method: "tools/call",
    params: { name: "repo_list_roots", arguments: {} }
  };
}

async function expectListRoots(response: Response, id: number): Promise<void> {
  expect(response.status).toBe(200);
  expect(await readMcpResponse(response)).toMatchObject({
    id,
    result: { structuredContent: { repos: [] } }
  });
}

type ListedTool = { name: string; inputSchema: object; outputSchema: object; execution?: unknown };

async function readToolsList(response: Response): Promise<ListedTool[]> {
  expect(response.status).toBe(200);
  const payload = await readMcpResponse(response) as { result: { tools: ListedTool[] } };
  expect(payload).toMatchObject({
    id: 2,
    result: { tools: expect.arrayContaining([expect.objectContaining({ name: "repo_list_roots" })]) }
  });
  return payload.result.tools;
}

function withoutSchemaDialect(tool: ListedTool): ListedTool {
  const { inputSchema, outputSchema } = tool;
  const omitDialect = (schema: object) => Object.fromEntries(Object.entries(schema).filter(([key]) => key !== "$schema"));
  return { ...tool, inputSchema: omitDialect(inputSchema), outputSchema: omitDialect(outputSchema) };
}

type McpRequest = { id: number; method: string; params?: { name?: string } & Record<string, unknown> };

function postModernMcp(
  port: number,
  message: McpRequest,
  { version = MODERN_PROTOCOL_VERSION, headers, path }: { version?: string; headers?: Record<string, string>; path?: string } = {}
): Promise<Response> {
  return postMcp(port, {
    ...message,
    params: {
      ...message.params,
      _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {}
      }
    }
  }, {
    "MCP-Protocol-Version": version,
    "Mcp-Method": message.method,
    ...(message.params?.name ? { "Mcp-Name": message.params.name } : {}),
    ...headers
  }, path);
}

function postMcp(
  port: number,
  message: { id?: number; method: string; params?: object },
  headers: Record<string, string> = {},
  path = "/mcp"
): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      "Content-Type": "application/json",
      ...headers
    },
    body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    signal: AbortSignal.timeout(3_000)
  });
}

async function readMcpResponse(response: Response): Promise<unknown> {
  if (response.headers.get("content-type")?.startsWith("text/event-stream")) {
    const data = (await response.text()).match(/^data: (.+)$/m)?.[1];
    if (!data) throw new Error("Missing MCP response data in event stream.");
    return JSON.parse(data);
  }
  return response.json();
}

async function startServer(extraEnv: Record<string, string> = {}, files: Record<string, Buffer> = {}) {
  const fixtureRoot = await createTempDirectory("gpt-repo-network-boundary-");
  const configPath = join(fixtureRoot, "config.json");
  const repoRoot = join(fixtureRoot, "repo");
  const port = extraEnv.PORT === undefined ? await freePort() : Number(extraEnv.PORT);
  const repos = [];
  if (Object.keys(files).length) {
    await mkdir(repoRoot);
    await Promise.all(Object.entries(files).map(([path, data]) => writeFile(join(repoRoot, path), data)));
    repos.push({ repo_id: "fixture", display_name: "Fixture", root: repoRoot });
  }
  await writeFile(configPath, JSON.stringify({ repos, limits: {} }), "utf8");
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "src/server.ts"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      GPT_REPO_CONFIG: configPath,
      GPT_REPO_HTTP_MODE: undefined,
      GPT_REPO_PUBLIC_PATH_TOKEN: undefined,
      REPO_READER_PUBLIC_PATH_TOKEN: undefined,
      GPT_REPO_LOG_FORMAT: "json",
      PORT: String(port),
      ...extraEnv
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.add(child);
  child.stdout.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.stderr.on("data", (chunk) => {
    output += chunk.toString();
  });
  child.once("exit", () => {
    children.delete(child);
    void rm(fixtureRoot, { recursive: true, force: true });
  });
  return { child, output: () => output, port };
}

async function waitForHealth(server: Awaited<ReturnType<typeof startServer>>): Promise<void> {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (server.child.exitCode !== null || server.child.signalCode !== null) {
      throw new Error(`Server exited before becoming healthy.\n${server.output()}`.trim());
    }
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
        signal: AbortSignal.timeout(300)
      });
      if (response.ok) {
        return;
      }
    } catch {
      // The server may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Server did not become healthy.\n${server.output()}`.trim());
}

async function waitForOutput(
  server: Awaited<ReturnType<typeof startServer>>,
  expected: string
): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (server.output().includes(expected)) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error(`Server output did not contain ${expected}.\n${server.output()}`);
}

async function readMcpRequestAudits(server: Awaited<ReturnType<typeof startServer>>, response: Response): Promise<unknown[]> {
  const requestId = response.headers.get("x-request-id");
  expect(requestId).toEqual(expect.stringMatching(/^[0-9a-f-]{36}$/));
  const idField = `"request_id":${JSON.stringify(requestId)}`;
  await waitForOutput(server, `"event":"mcp_request_finish",${idField}`);
  return server.output().split("\n")
    .filter((line) => line.startsWith('{"level":"audit","event":"mcp_request_') && line.includes(idField))
    .map((line) => JSON.parse(line));
}

function httpRequest(port: number, headers: Record<string, string>, payload?: string): Promise<{ status?: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path: "/mcp",
      method: payload === undefined ? "GET" : "POST",
      signal: AbortSignal.timeout(3_000),
      headers
    }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
      });
      res.on("end", () => {
        resolve({ status: res.statusCode, body });
      });
    });
    req.once("error", reject);
    if (payload) req.write(payload); // Chunked unless Content-Length is explicit.
    req.end();
  });
}

async function freePort(): Promise<number> {
  const server = createServer();
  const port = await listenOnLoopback(server);
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  });
  return port;
}

async function listenOnLoopback(server: Server): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("Could not reserve a local port.");
  }
  return address.port;
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return true;
  }
  return Promise.race([
    once(child, "exit").then(() => true),
    new Promise<boolean>((resolve) => setTimeout(() => resolve(false), timeoutMs))
  ]);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  child.kill("SIGTERM");
  if (!await waitForExit(child, 1_000)) {
    child.kill("SIGKILL");
    await once(child, "exit");
  }
}
