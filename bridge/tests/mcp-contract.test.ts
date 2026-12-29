import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { describe, expect, onTestFinished, test, vi } from "vitest";
import packageJson from "../package.json" with { type: "json" };
import { SERVER_INSTRUCTIONS } from "../src/instructions.js";
import { createMcpServer } from "../src/register.js";
import { createRuntimeContext } from "../src/runtime/bootstrap.js";
import { invokeTool } from "../src/runtime/direct-invoker.js";
import { RootRegistry } from "../src/services/root-registry.js";
import { ServiceLogsService } from "../src/services/service-logs-service.js";
import type { LogSource } from "../src/services/service-logs/source.js";
import { STDIO_TOOL_PROFILE, STDIO_TOOL_PROFILE_WITH_DELEGATION } from "../src/tools/stdio-tool-profile.js";
import { nonDestructiveMutationAnnotations, readOnlyAnnotations, safeMutationAnnotations, writeAnnotations } from "../src/tools/annotations.js";
import { toolRegistry } from "../src/tools/registry.js";
import { MUTATING_TOOL_NAMES } from "../src/tools/mutating-tools.js";
import { JPEG_FIXTURE, PNG_FIXTURE } from "./fixtures/bitmap-previews.js";

const execFileAsync = promisify(execFile);

describe("MCP contract", () => {
  test("initialize exposes compact safety-complete server instructions", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      expect(client.getServerVersion()).toMatchObject({ name: "gpt-repo-mcp", version: packageJson.version });
      expect(client.getServerCapabilities()).toMatchObject({ tools: {} });
      expect(client.getInstructions()).toBe(SERVER_INSTRUCTIONS);
      expect(Buffer.byteLength(SERVER_INSTRUCTIONS, "utf8")).toBeLessThan(6_000);
      expect(SERVER_INSTRUCTIONS).toContain("Tools with local side effects require the relevant repository write or operations policy");
      for (const toolName of MUTATING_TOOL_NAMES) expect(SERVER_INSTRUCTIONS).toContain(toolName);
      for (const clause of [
        "repo_code_index is a non-destructive idempotent provider/index mutation",
        "repo_prepare_patchset is a non-destructive non-idempotent local metadata mutation",
        "The canonical direct-development path is",
        "The user and ChatGPT choose what to build",
        "continuity_state distinguishes active work, blocked ongoing work, and completed_history",
        "New task creation is Delegation v3 only",
        "Runner completion never constitutes a final product verdict",
        "Agent PAC claims are evidence only",
        "detail=full only for granular dry-run payloads or expert diagnostics",
        "Dry-run is optional preview",
        "Omit optional reason by default",
        "Pull defaults to --no-ff; stop on conflicts",
        "Push only to the user-designated branch",
        "Use force=true (with lease) only on explicit user request",
        "do not push",
        "do not run shell commands"
      ]) expect(SERVER_INSTRUCTIONS).toContain(clause);
      for (const removed of ["repo_next_action", "repo_plan_review", "repo_git_stage", "repo_git_unstage", "repo_git_commit"]) {
        expect(SERVER_INSTRUCTIONS).not.toContain(removed);
      }
    } finally {
      await close();
    }
  });

  test("tools/list exposes schemas and appropriate annotations for every tool", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(toolRegistry.map((tool) => tool.name));

      const mutatingTools = new Set<string>(MUTATING_TOOL_NAMES);
      for (const tool of listed.tools) {
        expect(tool.title).toEqual(expect.any(String));
        expect(tool.description).toEqual(expect.stringMatching(/^Use this when/));
        expect(tool.inputSchema).toBeDefined();
        expect(tool.outputSchema).toBeDefined();
        if (["repo_git_fetch", "repo_git_pull", "repo_git_push"].includes(tool.name)) {
          expect(tool.annotations).toMatchObject({ ...writeAnnotations, openWorldHint: true });
          expect(JSON.stringify([tool.inputSchema, tool.outputSchema])).not.toContain("\\p{");
          expect(tool.outputSchema).toMatchObject({
            type: "object",
            anyOf: [
              { properties: { ok: { const: true } }, required: expect.arrayContaining(["ok", "remote"]) },
              { properties: { ok: { const: false } }, required: ["ok", "error"] }
            ]
          });
        } else if (mutatingTools.has(tool.name)) {
          expect(tool.annotations).toMatchObject(
            tool.name === "repo_code_index"
              ? safeMutationAnnotations
              : tool.name === "repo_prepare_patchset"
                ? nonDestructiveMutationAnnotations
                : writeAnnotations
          );
        } else {
          expect(tool.annotations).toMatchObject(readOnlyAnnotations);
        }
      }
    } finally {
      await close();
    }
  });

  test("listed status and review tools preserve structured errors for missing runs or repositories", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      await client.listTools();
      const run_id = "2026-12-27T120000Z-missing";
      expect(await client.callTool({
        name: "repo_agent_runs", arguments: { repo_id: "fixture", run_id }
      })).toMatchObject({
        isError: true, structuredContent: { ok: false, error: { code: "AGENT_RUN_ARTIFACT_INVALID" } }
      });
      expect(await client.callTool({
        name: "repo_codex_review", arguments: { repo_id: "missing", run_id }
      })).toMatchObject({
        isError: true, structuredContent: { ok: false, error: { code: "UNKNOWN_REPO" } }
      });
    } finally {
      await close();
    }
  });

  test("host-wide service logs require explicit bootstrap opt-in and are never on restricted stdio", async () => {
    onTestFinished(() => { vi.unstubAllEnvs(); });
    for (const value of [undefined, "0", "true"]) {
      vi.stubEnv("GPT_REPO_SERVICE_LOGS", value);
      expect((await createRuntimeContext()).serviceLogs).toBeUndefined();
    }
    vi.stubEnv("GPT_REPO_SERVICE_LOGS", "1");
    expect((await createRuntimeContext()).serviceLogs).toBeInstanceOf(ServiceLogsService);
    for (const profile of [STDIO_TOOL_PROFILE, STDIO_TOOL_PROFILE_WITH_DELEGATION]) {
      expect(profile.map(tool => tool.name)).not.toContain("repo_service_logs");
    }

    const { client, close } = await connectFixtureServer();
    onTestFinished(close);
    await client.listTools();
    expect(await client.callTool({ name: "repo_service_logs", arguments: { service: "worker" } })).toMatchObject({
      isError: true, structuredContent: { ok: false, error: { code: "SERVICE_LOGS_DISABLED" } }
    });
  });

  test("service log MCP calls have strict inputs, bounded results and content-free audits", async () => {
    const name = "repo_service_logs";
    const run_id = "2026-12-29T100000Z-retry";
    const timestamp = "2026-12-29T10:00:00.000Z";
    const read = vi.fn<LogSource["read"]>(async ({ matches, position }) => ({
      lines: position ? [] : [{ timestamp, message: `retry ${run_id} token=hidden-value` }].filter(matches),
      position: "after-first", warnings: [], truncated: false
    }));
    const serviceLogs = new ServiceLogsService({ backend: "journald", read });
    const { client, close } = await connectFixtureServer(serviceLogs);
    onTestFinished(close);
    const audit = vi.spyOn(console, "error").mockImplementation(() => {});
    onTestFinished(() => audit.mockRestore());
    const tool = (await client.listTools()).tools.find(tool => tool.name === name);
    expect(tool?.inputSchema).toMatchObject({ additionalProperties: false, required: ["service"] });
    const args = { service: "runner", since: timestamp, run_id, limit: 1 };
    for (const patch of [{ path: "log.txt" }, { command: "tail" }, { unit: "ssh" }, { service: "ssh" }, { limit: 101 }]) {
      expect((await client.callTool({ name, arguments: { ...args, ...patch } })).isError).toBe(true);
    }
    expect(read).not.toHaveBeenCalled();
    const first = await client.callTool({ name, arguments: args });
    expect(first.structuredContent).toMatchObject({
      ok: true, service: "runner", backend: "journald", returned_count: 1, truncated: false,
      lines: [{ timestamp, message: expect.stringContaining(run_id) }], next_cursor: expect.any(String)
    });
    expect(JSON.stringify(first)).not.toContain("hidden-value");
    const cursor = (first.structuredContent as { next_cursor: string }).next_cursor;
    expect(await client.callTool({ name, arguments: { ...args, cursor } })).toMatchObject({
      structuredContent: { ok: true, lines: [], returned_count: 0 }
    });
    expect(read).toHaveBeenLastCalledWith(expect.objectContaining({ ...args, position: "after-first" }));

    const context = { registry: await RootRegistry.fromConfig({}), serviceLogs };
    expect(await invokeTool(name, { ...args, repo_id: "unexpected-repo" }, context)).toMatchObject({
      isError: true, structuredContent: { error: { code: "VALIDATION_ERROR" } }
    });
    const logs = JSON.stringify(audit.mock.calls);
    expect(logs).toContain(name);
    for (const value of [run_id, cursor, "unexpected-repo", "hidden-value"]) expect(logs).not.toContain(value);
  });

  test("tools/list exposed surface stays stable", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const listed = await client.listTools();

      expect(listed.tools.map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        annotations: tool.annotations,
        inputKeys: Object.keys(tool.inputSchema.properties ?? {}).sort(),
        outputKeys: Object.keys(Array.isArray(tool.outputSchema?.anyOf)
          ? tool.outputSchema.anyOf[0].properties
          : tool.outputSchema?.properties ?? {}).sort()
      }))).toMatchInlineSnapshot(`
        [
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when listing approved repositories without reading files.",
            "inputKeys": [],
            "name": "repo_list_roots",
            "outputKeys": [
              "repos",
            ],
            "title": "List approved repositories",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when checking effective read, write, cleanup, validation and Git policies.",
            "inputKeys": [
              "operation",
              "path",
              "repo_id",
            ],
            "name": "repo_policy_explain",
            "outputKeys": [
              "cleanup",
              "effective_policy",
              "guidance",
              "ok",
              "operations",
              "path",
              "read",
              "repo_id",
              "requested_operation",
              "summary",
              "validation",
              "write",
            ],
            "title": "Explain repository policy",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when resuming after a write or checking what the latest write changed. It returns safe receipt metadata only.",
            "inputKeys": [
              "repo_id",
            ],
            "name": "repo_last_write",
            "outputKeys": [
              "found",
              "next_tool_payloads",
              "ok",
              "receipt",
              "warnings",
            ],
            "title": "Read last write receipt",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when inspecting receipt history. Use repo_last_write for the latest.",
            "inputKeys": [
              "after_operation_id",
              "cursor",
              "limit",
              "repo_id",
            ],
            "name": "repo_operation_ledger",
            "outputKeys": [
              "events",
              "next_cursor",
              "ok",
              "repo_id",
              "warnings",
            ],
            "title": "Read operation ledger",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when browsing repository paths.",
            "inputKeys": [
              "cursor",
              "include_dependencies",
              "include_files",
              "include_generated",
              "max_depth",
              "page_size",
              "path",
              "repo_id",
              "respect_default_excludes",
            ],
            "name": "repo_tree",
            "outputKeys": [
              "entries",
              "excluded_summary",
              "next_cursor",
              "truncated",
            ],
            "title": "Inspect repository tree",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when locating code, text, usages, or likely files. Prefer it before reading multiple files.",
            "inputKeys": [
              "context_lines",
              "cursor",
              "exclude_globs",
              "include_globs",
              "max_results",
              "mode",
              "query",
              "repo_id",
            ],
            "name": "repo_search",
            "outputKeys": [
              "matched_count",
              "next_cursor",
              "results",
              "returned_count",
              "truncated",
              "warnings",
            ],
            "title": "Search repository text",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reading text from one file or line range.",
            "inputKeys": [
              "end_line",
              "max_bytes",
              "override_default_excludes",
              "path",
              "repo_id",
              "start_line",
            ],
            "name": "repo_fetch_file",
            "outputKeys": [
              "end_line",
              "language",
              "path",
              "sha256",
              "size_bytes",
              "start_line",
              "text",
              "total_lines",
              "truncated",
              "warnings",
            ],
            "title": "Fetch one file",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reading exact bytes. Resume with next_offset and expected_sha256.",
            "inputKeys": [
              "expected_sha256",
              "max_bytes",
              "offset",
              "override_default_excludes",
              "path",
              "repo_id",
            ],
            "name": "repo_download_file",
            "outputKeys": [
              "chunk_sha256",
              "complete",
              "data_base64",
              "next_offset",
              "offset",
              "ok",
              "path",
              "sha256",
              "size_bytes",
              "warnings",
            ],
            "title": "Download a verified file chunk",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when uploading base64 chunks. Repeat size and SHA-256 without data to resume.",
            "inputKeys": [
              "abort",
              "chunk_sha256",
              "create_dirs",
              "data_base64",
              "expected_old_sha256",
              "offset",
              "path",
              "repo_id",
              "sha256",
              "size_bytes",
            ],
            "name": "repo_upload_file",
            "outputKeys": [
              "aborted",
              "changed",
              "complete",
              "created",
              "next_offset",
              "ok",
              "path",
              "sha256",
              "size_bytes",
              "warnings",
            ],
            "title": "Upload a verified file chunk",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when viewing a PNG or JPEG.",
            "inputKeys": [
              "override_default_excludes",
              "path",
              "repo_id",
            ],
            "name": "repo_preview_image",
            "outputKeys": [
              "height",
              "mime_type",
              "path",
              "size_bytes",
              "warnings",
              "width",
            ],
            "title": "Preview a PNG or JPEG image",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reviewing PDF pages, DOCX paragraphs, or XLSX rows as text.",
            "inputKeys": [
              "limit",
              "override_default_excludes",
              "path",
              "repo_id",
              "sheet",
              "start",
            ],
            "name": "repo_review_document",
            "outputKeys": [
              "format",
              "items",
              "next_start",
              "path",
              "sheet",
              "sheet_count",
              "unit",
              "warnings",
            ],
            "title": "Read PDF, Word, or Excel text",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reading a bounded known set of files or globs. Do not use it to read an entire repository.",
            "inputKeys": [
              "cursor",
              "exclude_globs",
              "include_globs",
              "max_bytes_per_file",
              "max_files",
              "max_total_bytes",
              "paths",
              "repo_id",
            ],
            "name": "repo_read_many",
            "outputKeys": [
              "files",
              "matched_count",
              "next_cursor",
              "returned_count",
              "skipped",
              "truncated",
            ],
            "title": "Read bounded files",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when mapping file-level impact, imports, dependents, entrypoints, routes, components, or affected tests. Use repo_symbol_context for symbol-level evidence.",
            "inputKeys": [
              "focus_paths",
              "goal",
              "max_files",
              "repo_id",
            ],
            "name": "repo_context_map",
            "outputKeys": [
              "affected_tests",
              "component_signals",
              "dependency_paths",
              "entrypoints",
              "framework_signals",
              "generated_paths",
              "import_edges",
              "reverse_dependents",
              "route_signals",
              "scanned_file_count",
              "truncated",
              "warnings",
            ],
            "title": "Map repository context",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when gathering symbol-level evidence for definitions, references, calls, implementations, reverse dependents, or affected tests. Ask before starting an optional index.",
            "inputKeys": [
              "depth",
              "direction",
              "max_files",
              "max_relations",
              "max_symbols",
              "paths",
              "repo_id",
              "symbols",
            ],
            "name": "repo_symbol_context",
            "outputKeys": [
              "affected_tests",
              "cache",
              "calls",
              "confidence",
              "definitions",
              "exports",
              "implementations",
              "imports",
              "ok",
              "provider",
              "references",
              "repo_id",
              "reverse_dependents",
              "scanned_file_count",
              "truncated",
              "warnings",
            ],
            "title": "Inspect symbol context",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when checking or managing the optional Codebase Memory index. Before action=start, explicitly ask the user; status is safe to inspect without approval.",
            "inputKeys": [
              "action",
              "repo_id",
            ],
            "name": "repo_code_index",
            "outputKeys": [
              "action",
              "events",
              "finished_at",
              "ok",
              "provider",
              "repo_id",
              "started_at",
              "status",
              "warnings",
            ],
            "title": "Manage optional code graph index",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when saved validation evidence needs normalized diagnostics and deterministic correlation. It does not run commands or claim an LLM root cause.",
            "inputKeys": [
              "max_candidates",
              "max_diagnostics",
              "repo_id",
              "scope_paths",
              "validation_id",
            ],
            "name": "repo_failure_diagnose",
            "outputKeys": [
              "candidates",
              "correlations",
              "diagnostics",
              "next_tool_payloads",
              "ok",
              "repo_id",
              "truncated",
              "validation",
              "warnings",
            ],
            "title": "Diagnose repository failure evidence",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when troubleshooting Bridge, Runner or Worker from bounded, redacted host logs. Operator opt-in required.",
            "inputKeys": [
              "cursor",
              "limit",
              "run_id",
              "service",
              "since",
              "until",
            ],
            "name": "repo_service_logs",
            "outputKeys": [
              "backend",
              "lines",
              "next_cursor",
              "ok",
              "returned_count",
              "service",
              "truncated",
              "warnings",
            ],
            "title": "Read service logs",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when current changes need standalone evidence-based semantic risk review. Use repo_ship_review for combined final readiness.",
            "inputKeys": [
              "categories",
              "max_files",
              "max_findings",
              "paths",
              "repo_id",
            ],
            "name": "repo_semantic_review",
            "outputKeys": [
              "findings",
              "next_tool_payloads",
              "ok",
              "repo_id",
              "reviewed_paths",
              "ship_readiness",
              "summary",
              "truncated",
              "warnings",
            ],
            "title": "Review semantic change risks",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when combined final readiness across Git, validation, semantic, and delegation gates is needed before ship. Compact is default; detail=full adds granular expert evidence and payloads.",
            "inputKeys": [
              "categories",
              "detail",
              "max_files",
              "max_findings",
              "paths",
              "repo_id",
              "run_id",
            ],
            "name": "repo_ship_review",
            "outputKeys": [
              "delegation_gate",
              "detail",
              "failure_diagnosis",
              "git_review",
              "next_tool_payloads",
              "ok",
              "repo_id",
              "review_loop",
              "run_id",
              "semantic_review",
              "ship_readiness",
              "truncated",
              "warnings",
            ],
            "title": "Review ship readiness",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when checking branch, HEAD or changed paths.",
            "inputKeys": [
              "repo_id",
            ],
            "name": "repo_git_status",
            "outputKeys": [
              "branch",
              "clean",
              "counts",
              "files",
              "head_sha",
            ],
            "title": "Read git status",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when comparing HEAD to a cached origin branch without fetching.",
            "inputKeys": [
              "origin_branch",
              "repo_id",
            ],
            "name": "repo_git_ahead_behind",
            "outputKeys": [
              "ahead",
              "behind",
              "origin_ref",
            ],
            "title": "Compare local HEAD with cached origin",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": false,
            },
            "description": "Use this when refreshing remote-tracking branches without merging (ship mode).",
            "inputKeys": [
              "branch",
              "remote",
              "repo_id",
            ],
            "name": "repo_git_fetch",
            "outputKeys": [
              "branch",
              "fetched_sha",
              "ok",
              "remote",
            ],
            "title": "Fetch remote branches",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": false,
            },
            "description": "Use this when pulling into the current branch (ship mode). Defaults to --no-ff; stop on conflicts.",
            "inputKeys": [
              "branch",
              "expected_head_sha",
              "ff_only",
              "remote",
              "repo_id",
            ],
            "name": "repo_git_pull",
            "outputKeys": [
              "branch",
              "fetched_sha",
              "head_after",
              "head_before",
              "local_branch",
              "ok",
              "remote",
              "strategy",
            ],
            "title": "Pull into the current branch",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": true,
              "readOnlyHint": false,
            },
            "description": "Use this when asked to push HEAD to one designated branch (ship mode). Force only by explicit user request, with lease.",
            "inputKeys": [
              "branch",
              "expected_head_sha",
              "force",
              "remote",
              "repo_id",
            ],
            "name": "repo_git_push",
            "outputKeys": [
              "branch",
              "force_with_lease",
              "head_sha",
              "ok",
              "remote",
            ],
            "title": "Push HEAD to one branch",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when raw Git diff content is requested. Default first call should pass only repo_id; add filters only for a second pass.",
            "inputKeys": [
              "base",
              "compare",
              "context_lines",
              "max_bytes",
              "max_files",
              "paths",
              "repo_id",
              "staged",
              "unstaged",
            ],
            "name": "repo_git_diff",
            "outputKeys": [
              "base",
              "compare",
              "files",
              "staged",
              "total_file_count",
              "truncated",
              "truncation_reason",
              "unstaged",
              "warnings",
            ],
            "title": "Read git diff",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reviewing Git state or planning commit and recovery. Compact by default; detail=full adds dry-run and granular payloads.",
            "inputKeys": [
              "detail",
              "max_files",
              "mode",
              "paths",
              "repo_id",
            ],
            "name": "repo_git_review",
            "outputKeys": [
              "branch",
              "changed_paths",
              "clean",
              "delegation_gate",
              "detail",
              "diff_summary",
              "head_sha",
              "next_tool_payloads",
              "ok",
              "recommendation",
              "ship_readiness",
            ],
            "title": "Plan git review",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when restoring reviewed unstaged paths separately. Prefer repo_write_recover.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "paths",
              "reason",
              "repo_id",
            ],
            "name": "repo_git_restore_paths",
            "outputKeys": [
              "dry_run",
              "head_sha",
              "ok",
              "restored_paths",
              "skipped",
              "warnings",
            ],
            "title": "Restore explicit worktree paths",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when staging reviewed paths separately. Prefer repo_write_stage_commit.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "paths",
              "reason",
              "repo_id",
            ],
            "name": "repo_write_stage",
            "outputKeys": [
              "dry_run",
              "head_sha",
              "ok",
              "skipped",
              "staged_paths",
              "warnings",
            ],
            "title": "Stage reviewed paths",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when unstaging reviewed paths separately. Prefer repo_write_recover.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "paths",
              "reason",
              "repo_id",
            ],
            "name": "repo_write_unstage",
            "outputKeys": [
              "dry_run",
              "head_sha",
              "ok",
              "skipped",
              "unstaged_paths",
              "warnings",
            ],
            "title": "Unstage reviewed paths",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when committing an exact staged set locally. Never pushes.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "expected_staged_paths",
              "message",
              "reason",
              "repo_id",
            ],
            "name": "repo_write_commit",
            "outputKeys": [
              "commit_sha",
              "committed_paths",
              "dry_run",
              "head_after",
              "head_before",
              "ok",
              "warnings",
            ],
            "title": "Create reviewed local commit",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when review returns the canonical stage-and-commit payload: explicit paths, or just review_pathset_id for multi-run integration. Rechecks HEAD, bytes, paths, gates and staged set; commits locally, never pushes.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "message",
              "paths",
              "reason",
              "repo_id",
              "review_pathset_id",
            ],
            "name": "repo_write_stage_commit",
            "outputKeys": [
              "clean_after",
              "commit_sha",
              "committed_paths",
              "dry_run",
              "head_after",
              "head_before",
              "ok",
              "remaining_changes",
              "review_pathset_id",
              "staged_paths",
              "warnings",
            ],
            "title": "Stage and commit reviewed paths",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when review returns canonical composite recovery for explicit unstage, restore, cleanup, or discard paths. It never resets, stashes, pushes, or runs a shell.",
            "inputKeys": [
              "cleanup_paths",
              "discard_paths",
              "dry_run",
              "expected_head_sha",
              "reason",
              "repo_id",
              "restore_paths",
              "unstage_paths",
            ],
            "name": "repo_write_recover",
            "outputKeys": [
              "clean_after",
              "deleted",
              "discarded",
              "dry_run",
              "head_sha",
              "ok",
              "remaining_changes",
              "restored_paths",
              "skipped",
              "unstaged_paths",
              "warnings",
            ],
            "title": "Recover reviewed paths",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when separately deleting reviewed untracked generated or local artifacts allowed by cleanup policy. Prefer composite recovery when available.",
            "inputKeys": [
              "dry_run",
              "paths",
              "reason",
              "repo_id",
            ],
            "name": "repo_cleanup_paths",
            "outputKeys": [
              "deleted",
              "dry_run",
              "ok",
              "skipped",
              "warnings",
            ],
            "title": "Clean up generated paths",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when onboarding into or summarizing a repository. It returns repository-owned product context before technical metadata and never chooses the next goal.",
            "inputKeys": [
              "include",
              "repo_id",
            ],
            "name": "repo_project_brief",
            "outputKeys": [
              "entrypoint_signals",
              "framework_signals",
              "key_docs",
              "languages",
              "likely_entrypoints",
              "package_managers",
              "product_brief",
              "project_type",
              "repo",
              "scripts",
              "test_commands",
              "truncated",
              "warnings",
            ],
            "title": "Create project brief",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when the user explicitly requests TODO, FIXME, checkbox, roadmap, or backlog evidence. It returns candidates, not priority.",
            "inputKeys": [
              "cursor",
              "exclude_globs",
              "include_globs",
              "labels",
              "max_results",
              "repo_id",
            ],
            "name": "repo_task_inventory",
            "outputKeys": [
              "matched_count",
              "next_cursor",
              "returned_count",
              "scan_complete",
              "scanned_file_count",
              "tasks",
              "truncated",
              "warnings",
            ],
            "title": "Inventory repository tasks",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when architecture rationale, conventions, or historical decisions are requested. It is supporting evidence, not product or active-work authority.",
            "inputKeys": [
              "include_sources",
              "repo_id",
            ],
            "name": "repo_decision_memory",
            "outputKeys": [
              "conventions",
              "decisions",
              "gaps",
              "warnings",
            ],
            "title": "Extract decision memory",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when the user and ChatGPT have already chosen an implementation goal. It plans how to execute that goal but never selects alternative work.",
            "inputKeys": [
              "goal",
              "include_globs",
              "max_files_to_inspect",
              "planning_depth",
              "repo_id",
            ],
            "name": "repo_change_plan",
            "outputKeys": [
              "estimated_cost",
              "goal",
              "open_questions",
              "proposed_steps",
              "relevant_files",
              "scan_complete",
              "test_strategy",
              "warnings",
            ],
            "title": "Plan repository change",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when previewing a scoped prompt or structured Delegation v3 task before writing it.",
            "inputKeys": [
              "assignment",
              "authorization_scope",
              "explicit_exclusions",
              "forbidden_paths",
              "hard_constraints",
              "lineage",
              "must_preserve",
              "outcome",
              "product_alignment",
              "prompt",
              "relevant_context",
              "repo_id",
              "run_id",
              "runner",
              "security_context",
              "starting_points",
              "task_kind",
              "technical_acceptance_criteria",
              "technical_context",
              "title",
              "validation",
            ],
            "name": "repo_prepare_codex_task",
            "outputKeys": [
              "delegation_audit",
              "lineage",
              "manifest_path",
              "ok",
              "product_contract_sha256",
              "prompt_path",
              "repo_id",
              "result_json_path",
              "review_gate_path",
              "review_requirement",
              "run_id",
              "schema_version",
              "task_kind",
              "warnings",
            ],
            "title": "Prepare Delegation v3 task",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when asked for durable Codex or Pi delegation. Supply prompt, authorization_scope and runner. No runner starts here.",
            "inputKeys": [
              "assignment",
              "authorization_scope",
              "dry_run",
              "explicit_exclusions",
              "forbidden_paths",
              "hard_constraints",
              "lineage",
              "must_preserve",
              "outcome",
              "product_alignment",
              "prompt",
              "reason",
              "relevant_context",
              "repo_id",
              "run_id",
              "runner",
              "security_context",
              "starting_points",
              "task_kind",
              "technical_acceptance_criteria",
              "technical_context",
              "title",
              "validation",
            ],
            "name": "repo_write_codex_task",
            "outputKeys": [
              "delegation_audit",
              "dry_run",
              "lineage",
              "manifest_path",
              "next_tool_payloads",
              "ok",
              "product_contract_sha256",
              "prompt_path",
              "repo_id",
              "result_json_path",
              "review_gate_path",
              "review_requirement",
              "run_id",
              "schema_version",
              "task_kind",
              "warnings",
              "written_paths",
            ],
            "title": "Write Delegation v3 task",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when checking live activity, last failure, stale observations, runtime, questions or results.",
            "inputKeys": [
              "cursor",
              "events_after",
              "max_events",
              "page_size",
              "repo_id",
              "run_id",
              "statuses",
              "wait_after_revision",
              "wait_timeout_ms",
            ],
            "name": "repo_agent_runs",
            "outputKeys": [
              "drift_summary",
              "matched_count",
              "mode",
              "next_cursor",
              "next_tool_payloads",
              "ok",
              "repo_id",
              "returned_count",
              "revision",
              "run",
              "runs",
              "supervisor",
              "truncated",
              "warnings",
            ],
            "title": "Inspect agent runs",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when answering current structured questions. Replies must be complete.",
            "inputKeys": [
              "answers",
              "expected_question_sha256",
              "repo_id",
              "run_id",
              "turn_index",
            ],
            "name": "repo_write_agent_reply",
            "outputKeys": [
              "agent_run",
              "next_tool_payloads",
              "ok",
              "repo_id",
              "run_id",
              "turn_index",
              "warnings",
              "written_path",
            ],
            "title": "Reply to an agent run",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when the user approves steering the bound Codex or Pi RPC turn within scope. Accepted is not delivered.",
            "inputKeys": [
              "message",
              "repo_id",
              "run_id",
            ],
            "name": "repo_steer_codex_turn",
            "outputKeys": [
              "delivery",
              "ok",
              "operationId",
              "status",
              "steerState",
            ],
            "title": "Steer the current Codex or Pi turn",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when canceling queued or active work. Confirm via repo_agent_runs.",
            "inputKeys": [
              "repo_id",
              "run_id",
            ],
            "name": "repo_cancel_codex_task",
            "outputKeys": [
              "cancel_state",
              "lease",
              "ok",
              "reason",
              "repo_id",
              "requested_at",
              "run_id",
              "status",
            ],
            "title": "Request cancellation of a bound run",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reviewing execution evidence, scope, Git changes and any requested criteria. Not acceptance.",
            "inputKeys": [
              "max_files",
              "repo_id",
              "run_id",
            ],
            "name": "repo_codex_review",
            "outputKeys": [
              "acceptance_evidence",
              "codex_result",
              "git_review",
              "integrity",
              "legacy_result_path",
              "next_steps",
              "next_tool_payloads",
              "ok",
              "outcomes",
              "product_acceptance_evidence",
              "product_evidence",
              "product_review",
              "repo_id",
              "result_found",
              "result_json_path",
              "result_source",
              "review_attestation",
              "review_loop",
              "review_state",
              "run_id",
              "scope_evidence",
              "technical_acceptance_evidence",
              "technical_readiness",
              "warnings",
            ],
            "title": "Review Codex result",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when recording the state-bound verdict from repo_codex_review. Never commits.",
            "inputKeys": [
              "dry_run",
              "evidence",
              "expected_review_state_sha256",
              "product_verdict",
              "rationale",
              "reason",
              "repo_id",
              "run_id",
            ],
            "name": "repo_write_codex_review",
            "outputKeys": [
              "dry_run",
              "next_steps",
              "ok",
              "product_verdict",
              "repo_id",
              "review_gate_path",
              "review_gate_sha256",
              "review_path",
              "review_requirement",
              "review_sha256",
              "review_state_sha256",
              "reviewed_at",
              "run_id",
              "technical_readiness_status",
              "warnings",
              "written_paths",
            ],
            "title": "Write state-bound Codex review",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when the owner approves integrating multiple attested runs in one worktree. Verifies exact HEAD, paths, scope, validation and verdicts before issuing a local commit pathset.",
            "inputKeys": [
              "commit_message",
              "dry_run",
              "expected_head_sha",
              "reason",
              "repo_id",
              "run_ids",
              "validation_id",
            ],
            "name": "repo_write_integration_review",
            "outputKeys": [
              "dry_run",
              "head_sha",
              "integration_id",
              "integration_path",
              "next_tool_payloads",
              "ok",
              "path_count",
              "pathset_fingerprint",
              "repo_id",
              "review_pathset_id",
              "reviewed_paths",
              "run_ids",
              "validation_id",
              "warnings",
              "written_paths",
            ],
            "title": "Write multi-run integration review",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when preparing an atomic create, modify, edit, delete, or rename patchset. It writes only local manifest metadata, not target files.",
            "inputKeys": [
              "base_head_sha",
              "files",
              "intent",
              "repo_id",
              "work_session_id",
            ],
            "name": "repo_prepare_patchset",
            "outputKeys": [
              "affected_paths",
              "manifest",
              "manifest_path",
              "next_tool_payloads",
              "ok",
              "patchset_id",
              "warnings",
            ],
            "title": "Prepare patchset",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when applying a prepared patchset atomically with stale-state guards. A HEAD-bound apply returns first-class rollback guidance.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "patchset_id",
              "repo_id",
            ],
            "name": "repo_apply_patchset",
            "outputKeys": [
              "changed_paths",
              "counts",
              "created_paths",
              "deleted_paths",
              "dry_run",
              "hunk_diagnostics",
              "modified_paths",
              "next_tool_payloads",
              "ok",
              "operation_id",
              "operation_receipt",
              "patchset_id",
              "renamed_paths",
              "rollback_hint",
              "warnings",
            ],
            "title": "Apply patchset",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when reviewing a prepared or applied patchset and its ledger/Git state. It does not mutate files or Git.",
            "inputKeys": [
              "max_files",
              "patchset_id",
              "repo_id",
            ],
            "name": "repo_review_patchset",
            "outputKeys": [
              "applied",
              "git_review",
              "manifest",
              "manifest_path",
              "ok",
              "patchset_id",
              "rolled_back",
              "warnings",
            ],
            "title": "Review patchset",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when the user explicitly approves rollback of an uncommitted, unchanged applied patchset. It requires the expected HEAD.",
            "inputKeys": [
              "dry_run",
              "expected_head_sha",
              "patchset_id",
              "repo_id",
            ],
            "name": "repo_rollback_patchset",
            "outputKeys": [
              "counts",
              "deleted_paths",
              "dry_run",
              "next_tool_payloads",
              "ok",
              "operation_id",
              "operation_receipt",
              "patchset_id",
              "restored_paths",
              "skipped",
              "warnings",
            ],
            "title": "Rollback patchset",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when running an allowlisted test, build, lint, typecheck, smoke, or all profile. A declared repo-owned make target takes priority; npm and safe pytest are fallbacks. Output is streamed into a bounded tail without a shell or arbitrary commands.",
            "inputKeys": [
              "dry_run",
              "profile",
              "repo_id",
              "test_paths",
              "timeout_ms",
            ],
            "name": "repo_validate",
            "outputKeys": [
              "commands",
              "counts",
              "dry_run",
              "focused",
              "ok",
              "profile",
              "repo_id",
              "status",
              "test_paths",
              "validation_artifact",
              "validation_id",
              "warnings",
            ],
            "title": "Validate repository",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when starting a focused multi-step slice that benefits from content-free local progress state.",
            "inputKeys": [
              "constraints",
              "dry_run",
              "files_inspected",
              "next_action",
              "objective",
              "repo_id",
              "title",
              "touched_files",
              "work_session_id",
            ],
            "name": "repo_start_work_session",
            "outputKeys": [
              "current_path",
              "dry_run",
              "next_tool_payloads",
              "ok",
              "session",
              "session_path",
              "warnings",
              "work_session_id",
            ],
            "title": "Start work session",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when appending decisions, inspected or touched paths, validation refs, risks, status, or next action to a work session.",
            "inputKeys": [
              "append_assumptions",
              "append_decisions",
              "append_files_inspected",
              "append_pending_patchsets",
              "append_touched_files",
              "append_unresolved_risks",
              "append_validation_results",
              "dry_run",
              "next_action",
              "repo_id",
              "status",
              "work_session_id",
            ],
            "name": "repo_update_work_session",
            "outputKeys": [
              "current_path",
              "dry_run",
              "next_tool_payloads",
              "ok",
              "session",
              "session_path",
              "warnings",
              "work_session_id",
            ],
            "title": "Update work session",
          },
          {
            "annotations": {
              "destructiveHint": false,
              "idempotentHint": true,
              "openWorldHint": false,
              "readOnlyHint": true,
            },
            "description": "Use this when resuming repository continuity. Current active or blocked work is full; completed history is compact unless work_session_id is supplied.",
            "inputKeys": [
              "repo_id",
              "work_session_id",
            ],
            "name": "repo_current_work_session",
            "outputKeys": [
              "continuity_state",
              "current_path",
              "found",
              "lookup_source",
              "ok",
              "repo_id",
              "session",
              "session_path",
              "warnings",
              "work_session_id",
            ],
            "title": "Read current work session",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when directly creating or precisely editing one allowed repository file. It supports stale-state guards and never runs Git, Codex, or a shell.",
            "inputKeys": [
              "action",
              "content",
              "create_dirs",
              "dry_run",
              "expected_head_sha",
              "expected_missing",
              "expected_old_sha256",
              "find",
              "path",
              "reason",
              "replace",
              "repo_id",
            ],
            "name": "repo_write_file",
            "outputKeys": [
              "action",
              "bytes_written",
              "changed",
              "created",
              "dry_run",
              "new_sha256",
              "ok",
              "old_sha256",
              "operation_receipt",
              "path",
              "summary",
              "warnings",
            ],
            "title": "Write one repository file",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when directly applying one cohesive multi-file write/edit pack. It supports stale-state guards and never stages, commits, restores, or runs a shell.",
            "inputKeys": [
              "changes",
              "dry_run",
              "expected_head_sha",
              "reason",
              "repo_id",
            ],
            "name": "repo_write_changes",
            "outputKeys": [
              "changed_paths",
              "counts",
              "dry_run",
              "files",
              "next_steps",
              "ok",
              "operation_receipt",
              "summary",
              "warnings",
            ],
            "title": "Apply repository edit pack",
          },
          {
            "annotations": {
              "destructiveHint": true,
              "idempotentHint": false,
              "openWorldHint": false,
              "readOnlyHint": false,
            },
            "description": "Use this when the user asks for a local-only ChatGPT handoff: skapa handoff, create handoff, skriv handoff, session handoff, or resume note. It writes .chatgpt/handoffs/*.local.md and updates current.local.md without Git mutation.",
            "inputKeys": [
              "completed_work",
              "constraints",
              "current_state",
              "current_track",
              "decisions",
              "dry_run",
              "important_files",
              "next_steps",
              "open_questions",
              "repo_id",
              "risks",
              "title",
              "update_current",
              "why",
              "workflow",
            ],
            "name": "repo_write_handoff",
            "outputKeys": [
              "branch",
              "clean",
              "current_next_step",
              "current_path",
              "dry_run",
              "handoff_path",
              "head_sha",
              "ok",
              "startup_prompt",
              "updated_current",
              "warnings",
            ],
            "title": "Create ChatGPT handoff",
          },
        ]
      `);
    } finally {
      await close();
    }
  });

  test("tools/call returns structuredContent matching the advertised output", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_list_roots",
        arguments: {}
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        repos: [
          expect.objectContaining({
            repo_id: "fixture",
            display_name: "Fixture Repo",
            root: expect.any(String)
          })
        ]
      });
      expect(result.content).toEqual([{ type: "text", text: "1 approved repositories available." }]);
    } finally {
      await close();
    }
  });

  test("public review tools default to compact and expose full only when requested", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const compactGit = await client.callTool({
        name: "repo_git_review",
        arguments: { repo_id: "fixture" }
      });
      expect(compactGit.structuredContent).toMatchObject({ ok: true, detail: "compact" });

      const fullGit = await client.callTool({
        name: "repo_git_review",
        arguments: { repo_id: "fixture", detail: "full" }
      });
      expect(fullGit.structuredContent).toMatchObject({ ok: true, detail: "full" });

      const compactShip = await client.callTool({
        name: "repo_ship_review",
        arguments: { repo_id: "fixture" }
      });
      expect(compactShip.structuredContent).toMatchObject({ ok: true, detail: "compact" });
      expect(compactShip.structuredContent).not.toHaveProperty("delegation_gate");
      expect(compactShip.structuredContent).not.toHaveProperty("review_loop");

      const fullShip = await client.callTool({
        name: "repo_ship_review",
        arguments: { repo_id: "fixture", detail: "full" }
      });
      expect(fullShip.structuredContent).toMatchObject({ ok: true, detail: "full" });
      expect(fullShip.structuredContent).toHaveProperty("delegation_gate");
      expect(fullShip.structuredContent).toHaveProperty("review_loop");
    } finally {
      await close();
    }
  });

  test("repo_write_changes prevalidation prevents partial writes", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_write_changes",
        arguments: {
          repo_id: "fixture",
          changes: [
            { type: "write", path: "docs/applied-a.md", content: "A\n" },
            { type: "append", path: "docs/ARCHITECTURE.md", content: "Applied\n" },
            { type: "replace", path: "src/app.ts", find: "missingNeedle", replace: "safeFetch" }
          ]
        }
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toMatchObject({
        ok: false,
        error: {
          code: "WRITE_FIND_NOT_FOUND",
          retryable: false
        }
      });
      const serialized = JSON.stringify(result.structuredContent);
      expect(serialized).not.toContain("/Users/");
      expect(serialized).not.toContain("A\\n");
      expect(serialized).not.toContain("Applied\\n");
    } finally {
      await close();
    }
  });

  test("repo_last_write returns missing receipt when no write receipt exists", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_last_write",
        arguments: { repo_id: "fixture" }
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toEqual({
        ok: true,
        found: false,
        next_tool_payloads: {},
        warnings: ["NO_LAST_WRITE_RECEIPT"]
      });
    } finally {
      await close();
    }
  });

  test("transfers exact binary ranges and resumes interrupted uploads without a task", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      await client.listTools();
      const file = { repo_id: "fixture", path: "docs/example.bin" };
      const bytes = Buffer.from([0, 255, 10, 128, 1, 2, 3, 4]);
      const digest = (data: Buffer) => createHash("sha256").update(data).digest("hex");
      const id = { ...file, size_bytes: bytes.length, sha256: digest(bytes) };
      const upload = (args: Record<string, unknown>) =>
        client.callTool({ name: "repo_upload_file", arguments: { ...id, ...args } });
      const download = (args: Record<string, unknown>) =>
        client.callTool({ name: "repo_download_file", arguments: { ...file, ...args } });
      const first = bytes.subarray(0, 4);
      const rest = bytes.subarray(4);
      const partial = await upload({ offset: 0, data_base64: first.toString("base64"), chunk_sha256: digest(first) });
      expect(partial.structuredContent).toMatchObject({ next_offset: 4, complete: false, changed: false });
      expect(JSON.stringify(partial)).not.toContain(first.toString("base64"));
      expect((await download({})).isError).toBe(true);
      expect(await upload({ offset: 5, data_base64: "AQ==" })).toMatchObject({
        isError: true, structuredContent: { error: { diagnostics: { reason: "UPLOAD_OFFSET_MISMATCH", next_offset: 4 } } }
      });
      expect((await upload({})).structuredContent).toMatchObject({ next_offset: 4, complete: false });
      expect((await upload({ offset: 4, data_base64: rest.toString("base64") })).structuredContent)
        .toMatchObject({ next_offset: 8, complete: true, created: true, sha256: id.sha256 });
      expect((await download({ max_bytes: 4 })).structuredContent)
        .toMatchObject({ next_offset: 4, data_base64: first.toString("base64"), chunk_sha256: digest(first), sha256: id.sha256 });
      expect((await download({ offset: 4, expected_sha256: id.sha256 })).structuredContent)
        .toMatchObject({ next_offset: 8, complete: true, chunk_sha256: digest(rest), data_base64: rest.toString("base64") });
      expect((await download({ offset: 4 })).isError).toBe(true);
      expect((await upload({ path: "forbidden.bin", offset: 0, data_base64: bytes.toString("base64") })).isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("actual repo_write_file creates last write receipt", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const write = await client.callTool({
        name: "repo_write_file",
        arguments: {
          repo_id: "fixture",
          path: "docs/write-file-actual.md",
          content: "actual\n"
        }
      });
      expect(write.isError).toBeUndefined();
      expect(write.structuredContent).toMatchObject({
        operation_receipt: {
          operation_id: expect.stringMatching(/^write-/),
          path: ".chatgpt/operations/last-write.json"
        }
      });

      const result = await client.callTool({
        name: "repo_last_write",
        arguments: { repo_id: "fixture" }
      });

      expect(result.structuredContent).toMatchObject({
        ok: true,
        found: true,
        receipt: {
          tool: "repo_write_file",
          repo_id: "fixture",
          touched_paths: ["docs/write-file-actual.md"],
          changed_paths: ["docs/write-file-actual.md"],
          created_paths: ["docs/write-file-actual.md"],
          modified_paths: [],
          counts: { requested: 1, changed: 1, created: 1, unchanged: 0 },
          summary: "Created docs/write-file-actual.md."
        },
        next_tool_payloads: {
          repo_git_review: { repo_id: "fixture" }
        },
        warnings: []
      });
      const serialized = JSON.stringify(result.structuredContent);
      expect(serialized).not.toContain("actual\\n");
      expect(serialized).not.toContain("/tmp/");
    } finally {
      await close();
    }
  });

  test("repo_write_changes creates receipt and dry-run failed and no-op writes do not overwrite it", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const writeChanges = await client.callTool({
        name: "repo_write_changes",
        arguments: {
          repo_id: "fixture",
          changes: [
            { type: "write", path: "docs/new-receipt.md", content: "new\n" },
            { type: "append", path: "docs/ARCHITECTURE.md", content: "changed\n" }
          ]
        }
      });
      expect(writeChanges.isError).toBeUndefined();

      const firstReceipt = await client.callTool({
        name: "repo_last_write",
        arguments: { repo_id: "fixture" }
      });
      expect(firstReceipt.structuredContent).toMatchObject({
        found: true,
        receipt: {
          tool: "repo_write_changes",
          touched_paths: ["docs/new-receipt.md", "docs/ARCHITECTURE.md"],
          changed_paths: ["docs/new-receipt.md", "docs/ARCHITECTURE.md"],
          created_paths: ["docs/new-receipt.md"],
          modified_paths: ["docs/ARCHITECTURE.md"],
          counts: { requested: 2, changed: 2, created: 1, unchanged: 0 },
          summary: "Applied 2 changes across 2 files."
        }
      });
      const firstOperationId = (firstReceipt.structuredContent as {
        receipt?: { operation_id?: string };
      }).receipt?.operation_id;

      await client.callTool({
        name: "repo_write_file",
        arguments: {
          repo_id: "fixture",
          path: "docs/dry-run-no-receipt.md",
          content: "dry\n",
          dry_run: true
        }
      });
      await client.callTool({
        name: "repo_write_file",
        arguments: {
          repo_id: "fixture",
          path: "secrets/blocked.md",
          content: "blocked\n"
        }
      });
      await client.callTool({
        name: "repo_write_file",
        arguments: {
          repo_id: "fixture",
          path: "docs/ARCHITECTURE.md",
          content: "# Architecture\nDecision: keep tools read-only.\nConvention: use contracts first.\nchanged\n"
        }
      });

      const finalReceipt = await client.callTool({
        name: "repo_last_write",
        arguments: { repo_id: "fixture" }
      });

      expect((finalReceipt.structuredContent as {
        receipt?: { operation_id?: string };
      }).receipt?.operation_id).toBe(firstOperationId);
    } finally {
      await close();
    }
  });

  test("repo_write_handoff returns success envelope from HandoffService", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_write_handoff",
        arguments: {
          repo_id: "fixture",
          title: "MCP Handoff",
          current_state: "Tool wiring is under test.",
          why: "The next ChatGPT session needs local resume context.",
          next_steps: [{ title: "Continue Slice v2.2" }],
          dry_run: true
        }
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        ok: true,
        dry_run: true,
        handoff_path: expect.stringMatching(/^\.chatgpt\/handoffs\/\d{4}-\d{2}-\d{2}-\d{4}-mcp-handoff\.local\.md$/),
        current_path: ".chatgpt/handoffs/current.local.md",
        updated_current: true,
        branch: expect.any(String),
        head_sha: expect.any(String),
        clean: false,
        startup_prompt: expect.stringContaining("repo_id `fixture`"),
        current_next_step: "Continue Slice v2.2",
        warnings: []
      });
      expect(result.content).toEqual([
        { type: "text", text: expect.stringContaining("Dry run checked handoff") }
      ]);
    } finally {
      await close();
    }
  });

  test("repo_validate tools/call runs an allowlisted validation profile", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_validate",
        arguments: {
          repo_id: "fixture",
          profile: "smoke"
        }
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        ok: true,
        repo_id: "fixture",
        profile: "smoke",
        dry_run: false,
        status: "passed",
        commands: [{
          profile: "smoke",
          script: "smoke",
          command: "npm run smoke",
          status: "passed",
          exit_code: 0,
          stdout_tail: expect.stringContaining("smoke ok")
        }],
        counts: { total: 1, passed: 1, failed: 0, skipped: 0 },
        warnings: []
      });
      const definition = toolRegistry.find((tool) => tool.name === "repo_validate");
      expect(definition?.outputSchema.safeParse(result.structuredContent).success).toBe(true);
    } finally {
      await close();
    }
  });

  test("work session tools create, update, and read structured local state", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const started = await client.callTool({
        name: "repo_start_work_session",
        arguments: {
          repo_id: "fixture",
          title: "MCP Work Session",
          objective: "Track MCP contract progress.",
          files_inspected: ["docs/ARCHITECTURE.md"],
          next_action: "Update session"
        }
      });
      expect(started.isError).toBeUndefined();
      const workSessionId = String((started.structuredContent as { work_session_id: string }).work_session_id);

      const updated = await client.callTool({
        name: "repo_update_work_session",
        arguments: {
          repo_id: "fixture",
          work_session_id: workSessionId,
          append_decisions: ["Keep session content-free"],
          append_touched_files: ["src/services/work-session-service.ts"],
          next_action: "Read session"
        }
      });
      expect(updated.isError).toBeUndefined();

      const current = await client.callTool({
        name: "repo_current_work_session",
        arguments: { repo_id: "fixture" }
      });

      expect(current.isError).toBeUndefined();
      expect(current.structuredContent).toMatchObject({
        ok: true,
        repo_id: "fixture",
        found: true,
        work_session_id: workSessionId,
        session: {
          objective: "Track MCP contract progress.",
          files_inspected: ["docs/ARCHITECTURE.md"],
          decisions: ["Keep session content-free"],
          touched_files: ["src/services/work-session-service.ts"],
          next_action: "Read session"
        },
        warnings: []
      });
      for (const name of ["repo_start_work_session", "repo_update_work_session", "repo_current_work_session"]) {
        const definition = toolRegistry.find((tool) => tool.name === name);
        const result = name === "repo_start_work_session" ? started : name === "repo_update_work_session" ? updated : current;
        expect(definition?.outputSchema.safeParse(result.structuredContent).success, name).toBe(true);
      }
    } finally {
      await close();
    }
  });

  test("legacy v2 creation fields are rejected at the public schema boundary", async () => {
    const { client, close } = await connectFixtureServer();
    try {
      const result = await client.callTool({
        name: "repo_prepare_codex_task",
        arguments: {
          repo_id: "fixture",
          title: "Legacy task",
          objective: "Change exactly one file.",
          inspect_first: ["src/app.ts"],
          allowed_paths: ["src/app.ts"]
        }
      });

      expect(result.isError).toBe(true);
      expect(result.structuredContent).toBeUndefined();
      expect(result.content).toEqual(expect.arrayContaining([
        expect.objectContaining({
          type: "text",
          text: expect.stringMatching(/invalid|argument|schema/i)
        })
      ]));
      const definition = toolRegistry.find((tool) => tool.name === "repo_prepare_codex_task");
      expect(definition?.description).toContain("Delegation v3");
      expect(definition?.inputSchema.safeParse({
        repo_id: "fixture",
        title: "Legacy task",
        objective: "legacy"
      }).success).toBe(false);
    } finally {
      await close();
    }
  });

  test("bitmap previews preserve PNG and JPEG bytes without changing source reads", async () => {
    const { client, close, root } = await connectFixtureServer();
    try {
      for (const [path, mimeType, data] of [
        ["preview.png", "image/png", PNG_FIXTURE],
        ["preview.JPG", "image/jpeg", JPEG_FIXTURE],
        ["preview.jpeg", "image/jpeg", JPEG_FIXTURE]
      ]) {
        const bytes = Buffer.from(data, "base64");
        await writeFile(join(root, path), bytes);
        const args = { repo_id: "fixture", path };
        const result = await client.callTool({ name: "repo_preview_image", arguments: args });
        expect(result.isError).toBeUndefined();
        expect(result.structuredContent).toEqual({
          path, mime_type: mimeType, size_bytes: bytes.length, width: 2, height: 1, warnings: []
        });
        expect(result.content).toEqual([
          { type: "text", text: expect.any(String) },
          { type: "image", mimeType, data }
        ]);

        const source = await client.callTool({ name: "repo_fetch_file", arguments: args });
        expect(source.isError).toBe(true);
        expect(source.structuredContent).toMatchObject({ error: { code: "BINARY_FILE_REJECTED" } });
      }
    } finally {
      await close();
    }
  });

  test("bitmap previews enforce read policy, format, and limits", async () => {
    const { client, close, root } = await connectFixtureServer();
    try {
      const preview = (path: string, args?: Record<string, unknown>) =>
        client.callTool({ name: "repo_preview_image", arguments: { repo_id: "fixture", path, ...args } });
      const png = Buffer.from(PNG_FIXTURE, "base64");
      const oversizedDimensions = Buffer.from(png);
      oversizedDimensions.writeUInt32BE(16_000_001, 16);
      const internalDir = ".chatgpt/codex-runs/run";
      await Promise.all([internalDir, "dist", "secrets", "directory.png"].map(
        (path) => mkdir(join(root, path), { recursive: true })
      ));
      await Promise.all([
        ["valid.png", png],
        ["pretend.png", "not a bitmap"],
        ["mismatch.jpeg", png],
        ["truncated.png", png.subarray(0, -1)],
        ["huge.png", oversizedDimensions],
        ["large.png", Buffer.alloc(1024 * 1024 + 1)],
        ["dist/preview.png", png],
        ["secrets/preview.png", png],
        [`${internalDir}/runner.session.json.tmp-preview.png`, png]
      ].map(([path, bytes]) => writeFile(join(root, String(path)), bytes)));
      await Promise.all([
        symlink(tmpdir(), join(root, "outside"), "dir"),
        symlink(join(root, "secrets"), join(root, "secret-alias"), "dir"),
        symlink(join(root, "dist"), join(root, "dist-alias"), "dir")
      ]);

      for (const [path, code, options] of [
        ["valid.png", "UNKNOWN_REPO", { repo_id: "unapproved" }],
        ["../valid.png", "PATH_TRAVERSAL_REJECTED", {}],
        [join(root, "valid.png"), "ABSOLUTE_PATH_REJECTED", {}],
        ["outside", "SYMLINK_ESCAPE_REJECTED", {}],
        ["README.md", "UNSUPPORTED_FILE_TYPE", {}],
        ["directory.png", "UNSUPPORTED_FILE_TYPE", {}],
        ["pretend.png", "UNSUPPORTED_FILE_TYPE", {}],
        ["mismatch.jpeg", "UNSUPPORTED_FILE_TYPE", {}],
        ["truncated.png", "UNSUPPORTED_FILE_TYPE", {}],
        ["huge.png", "SIZE_LIMIT_EXCEEDED", {}],
        ["large.png", "SIZE_LIMIT_EXCEEDED", {}],
        ["dist/preview.png", "DEFAULT_EXCLUDE_BLOCKED", {}],
        ["dist-alias/preview.png", "DEFAULT_EXCLUDE_BLOCKED", {}],
        ["secret-alias/preview.png", "SECRET_CANDIDATE_BLOCKED", { override_default_excludes: true }],
        [`${internalDir}/runner.session.json.tmp-preview.png`, "INTERNAL_ARTIFACT_BLOCKED", { override_default_excludes: true }]
      ] as const) {
        const blocked = await preview(path, options);
        expect(blocked.isError, path).toBe(true);
        expect(blocked.structuredContent, path).toMatchObject({ error: { code } });
        expect(blocked.content, path).toEqual([{ type: "text", text: expect.any(String) }]);
      }
      const allowed = await preview("dist/preview.png", { override_default_excludes: true });
      expect(allowed.isError).toBeUndefined();
      expect(allowed.structuredContent).toMatchObject({ warnings: [expect.stringContaining("override")] });
      expect(allowed.content).toContainEqual({ type: "image", mimeType: "image/png", data: PNG_FIXTURE });

      const extra = await preview("valid.png", { max_bytes: 1_000_000 });
      expect(extra.isError).toBe(true);
    } finally {
      await close();
    }
  });

  test("document review returns paginated text for PDF, Word and Excel", { timeout: 20_000 }, async () => {
    const { client, close, root } = await connectFixtureServer();
    try {
      await Promise.all(["report.pdf", "word.docx", "spreadsheet.xlsx"].map((name) => copyDocument(root, name)));
      const review = async (path: string, options = {}) => {
        const result = await client.callTool({
          name: "repo_review_document", arguments: { repo_id: "fixture", path, ...options }
        });
        expect(result.isError, path).toBeUndefined();
        expect(result.content).toEqual([{ type: "text", text: JSON.stringify(result.structuredContent) }]);
        return result.structuredContent;
      };
      expect(await review("report.pdf", { limit: 1 })).toEqual({
        path: "report.pdf", format: "pdf", unit: "page", warnings: [],
        items: [{ index: 1, text: "First page", truncated: false }], next_start: 2
      });
      expect(await review("report.pdf", { start: 2 })).toMatchObject({
        items: [{ index: 2, text: "X".repeat(4000), truncated: true }, { index: 3, text: "", truncated: false }],
        next_start: null
      });
      expect(await review("word.docx", { limit: 1 })).toMatchObject({
        format: "docx", unit: "paragraph", items: [{ index: 1, text: "Hello\tworld & friends", truncated: false }],
        next_start: 2
      });
      expect(await review("word.docx", { start: 2 })).toMatchObject({
        items: [{ index: 2, text: "Table text; password=[REDACTED_SECRET]", truncated: false }], next_start: null
      });
      expect(await review("spreadsheet.xlsx")).toMatchObject({
        items: [], next_start: null, sheet: { index: 1, name: "Skip" }, sheet_count: 2
      });
      expect(await review("spreadsheet.xlsx", { sheet: 2, limit: 1 })).toMatchObject({
        format: "xlsx", unit: "row", sheet: { index: 2, name: "Selected" }, sheet_count: 2,
        items: [{ index: 2, text: "A2: rich shared\tC2: 42", truncated: false }], next_start: 8
      });
      expect(await review("spreadsheet.xlsx", { sheet: 2, start: 8 })).toMatchObject({
        items: [{ index: 8, text: "A8: Inline", truncated: false }, { index: 100, text: "A100: 11", truncated: false }],
        next_start: null
      });
      for (const path of ["report.pdf", "word.docx", "spreadsheet.xlsx"]) {
        const source = await client.callTool({ name: "repo_fetch_file", arguments: { repo_id: "fixture", path } });
        expect(source.structuredContent).toMatchObject({ error: { code: "BINARY_FILE_REJECTED" } });
      }
    } finally {
      await close();
    }
  });

  test("document review enforces policy, bounds, and supported formats", async () => {
    const { client, close, root } = await connectFixtureServer();
    try {
      const review = (path: string, options = {}) => client.callTool({
        name: "repo_review_document", arguments: { repo_id: "fixture", path, ...options }
      });
      await Promise.all(["dist", "secrets"].map((dir) => mkdir(join(root, dir))));
      await Promise.all([
        copyDocument(root, "word.docx", "dist/word.docx"),
        copyDocument(root, "word.docx", "secrets/word.docx"),
        copyDocument(root, "word-dtd.docx"),
        copyDocument(root, "spreadsheet-external.xlsx"),
        copyDocument(root, "spreadsheet.xlsx"),
        symlink(join(root, "secrets"), join(root, "secret-alias"), "dir"),
        writeFile(join(root, "malformed.pdf"), "not a PDF"),
        writeFile(join(root, "large.docx"), Buffer.alloc(8 * 1024 * 1024 + 1))
      ]);
      for (const [path, code, options] of [
        ["dist/word.docx", "DEFAULT_EXCLUDE_BLOCKED", {}],
        ["secret-alias/word.docx", "SECRET_CANDIDATE_BLOCKED", { override_default_excludes: true }],
        ["../word.docx", "PATH_TRAVERSAL_REJECTED", {}],
        ["word.docx", "UNKNOWN_REPO", { repo_id: "unapproved" }],
        ["README.md", "UNSUPPORTED_FILE_TYPE", {}],
        ["malformed.pdf", "UNSUPPORTED_FILE_TYPE", {}],
        ["word-dtd.docx", "UNSUPPORTED_FILE_TYPE", {}],
        ["spreadsheet-external.xlsx", "UNSUPPORTED_FILE_TYPE", { sheet: 2 }],
        ["large.docx", "SIZE_LIMIT_EXCEEDED", {}],
        ["dist/word.docx", "VALIDATION_ERROR", { override_default_excludes: true, sheet: 1 }],
        ["spreadsheet.xlsx", "VALIDATION_ERROR", { sheet: 3 }]
      ] as const) {
        const result = await review(path, options);
        expect(result.isError, path).toBe(true);
        expect(result.structuredContent, path).toMatchObject({ error: { code } });
      }
      expect((await review("dist/word.docx", { override_default_excludes: true })).structuredContent).toMatchObject({
        warnings: [expect.stringContaining("override")],
        items: expect.arrayContaining([expect.objectContaining({ index: 1 })])
      });
      for (const options of [{ limit: 51 }, { start: 0 }, { sheet: 0 }, { download: true }]) {
        expect((await review("spreadsheet.xlsx", options)).isError).toBe(true);
      }
    } finally {
      await close();
    }
  });

  // This case initializes a Git fixture and exercises the full catalog serially.
  test("representative calls for every tool match their output schema", { timeout: 30_000 }, async () => {
    const { client, close, head, root } = await connectFixtureServer();
    try {
      await writeFile(join(root, "preview.png"), PNG_FIXTURE, "base64");
      await copyDocument(root, "word.docx");
      await execFileAsync("git", ["update-ref", "refs/remotes/origin/main", head], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
      const calls = {
        ...representativeCalls(head),
        repo_write_codex_review: await representativeReviewWriteArgs(client)
      };
      for (const [name, args] of Object.entries(calls)) {
        const result = await client.callTool({ name, arguments: args });
        expect(result.isError, name).toBeUndefined();
        expect(result.structuredContent, name).toBeDefined();

        const definition = toolRegistry.find((tool) => tool.name === name);
        expect(definition, name).toBeDefined();
        const parsed = definition!.outputSchema.safeParse(result.structuredContent);
        expect(parsed.error?.issues, name).toBeUndefined();
        expect(result.content, name).toEqual([
          expect.objectContaining({ type: "text", text: expect.any(String) }),
          ...(name === "repo_preview_image" ? [{ type: "image", mimeType: "image/png", data: PNG_FIXTURE }] : [])
        ]);
      }
    } finally {
      await close();
    }
  });

  test("repo_rollback_patchset tools/call returns structuredContent matching the advertised output", async () => {
    const { client, close, head } = await connectFixtureServer();
    try {
      const prepared = await client.callTool({
        name: "repo_prepare_patchset",
        arguments: {
          repo_id: "fixture",
          intent: "Rollback MCP contract",
          base_head_sha: head,
          files: [
            {
              path: "docs/ARCHITECTURE.md",
              operation: "modify",
              content: "# Architecture\nDecision: allow rollback.\nConvention: use contracts first.\n",
              expected_old_sha256: sha256("# Architecture\nDecision: keep tools read-only.\nConvention: use contracts first.\n")
            },
            {
              path: "docs/rollback-mcp.md",
              operation: "create",
              content: "Rollback\n",
              expected_missing: true
            }
          ]
        }
      });
      const patchsetId = String((prepared.structuredContent as { patchset_id: string }).patchset_id);
      const applied = await client.callTool({
        name: "repo_apply_patchset",
        arguments: { repo_id: "fixture", patchset_id: patchsetId, expected_head_sha: head }
      });
      expect(applied.isError).toBeUndefined();

      const result = await client.callTool({
        name: "repo_rollback_patchset",
        arguments: {
          repo_id: "fixture",
          patchset_id: patchsetId,
          expected_head_sha: head,
          dry_run: true
        }
      });

      expect(result.isError).toBeUndefined();
      expect(result.structuredContent).toMatchObject({
        ok: true,
        dry_run: true,
        patchset_id: patchsetId,
        restored_paths: ["docs/ARCHITECTURE.md"],
        deleted_paths: ["docs/rollback-mcp.md"],
        counts: { restored: 1, deleted: 1, skipped: 0 }
      });
      const definition = toolRegistry.find((tool) => tool.name === "repo_rollback_patchset");
      expect(definition?.outputSchema.safeParse(result.structuredContent).success).toBe(true);
    } finally {
      await close();
    }
  });
});

function copyDocument(root: string, fixture: string, path = fixture) {
  return copyFile(new URL(`./fixtures/document-review/${fixture}`, import.meta.url), join(root, path));
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function representativeReviewWriteArgs(client: Client): Promise<Record<string, unknown>> {
  const runId = "2026-07-19T132500Z-representative-review";
  const task = await client.callTool({
    name: "repo_write_codex_task",
    arguments: {
      repo_id: "fixture",
      run_id: runId,
      title: "Representative review attestation",
      task_kind: "technical_infrastructure",
      assignment: "Create a technically complete no-change review fixture.",
      outcome: {
        beneficiary: "Repository operator",
        current_problem: "The review-write MCP output needs a live contract fixture.",
        desired_outcome: "A state-bound technical-only review can be dry-run through MCP.",
        why_now: "The RNV-03B public tool is being verified."
      },
      technical_context: {
        enabling_value: "Verify the state-bound review-write tool without mutating project files."
      },
      starting_points: ["docs/ARCHITECTURE.md"],
      authorization_scope: ["docs/**"],
      forbidden_paths: [],
      hard_constraints: ["Do not change project content."],
      must_preserve: ["Git happy paths remain closed."],
      explicit_exclusions: ["Do not push."],
      technical_acceptance_criteria: ["The no-change technical result is strictly bound."],
      runner: { mode: "manual" }
    }
  });
  expect(task.isError).toBeUndefined();
  const taskOutput = task.structuredContent as { result_json_path: string };
  const resultJson = {
    schema_version: 3,
    repo_id: "fixture",
    run_id: runId,
    status: "completed",
    summary: "Completed the no-change technical review fixture.",
    changed_files: [],
    connected_changes: [],
    commands_run: [],
    tests: [],
    product_acceptance_criteria: [],
    technical_acceptance_criteria: [{
      id: "TAC-1",
      status: "passed",
      evidence: "The strict no-change result matches the manifest."
    }],
    scope_extension_required: [],
    blockers: [],
    followups: []
  };
  const resultWrite = await client.callTool({
    name: "repo_write_file",
    arguments: {
      repo_id: "fixture",
      path: taskOutput.result_json_path,
      content: `${JSON.stringify(resultJson, null, 2)}\n`,
      expected_missing: true
    }
  });
  expect(resultWrite.isError).toBeUndefined();
  const review = await client.callTool({
    name: "repo_codex_review",
    arguments: { repo_id: "fixture", run_id: runId }
  });
  expect(review.isError).toBeUndefined();
  const state = (review.structuredContent as { review_state: { status: string; state_sha256?: string } }).review_state;
  expect(state.status).toBe("available");
  expect(state.state_sha256).toMatch(/^[a-f0-9]{64}$/);
  return {
    repo_id: "fixture",
    run_id: runId,
    expected_review_state_sha256: state.state_sha256,
    product_verdict: "not_applicable",
    rationale: "The manifest is technical-only and the deterministic technical review passed.",
    evidence: [],
    dry_run: true
  };
}

function representativeCalls(head: string): Record<string, Record<string, unknown>> {
  return {
  repo_list_roots: {},
  repo_last_write: { repo_id: "fixture" },
  repo_tree: { repo_id: "fixture", path: ".", max_depth: 2, page_size: 10 },
  repo_search: { repo_id: "fixture", query: "Fixture", max_results: 5 },
  repo_fetch_file: { repo_id: "fixture", path: "README.md", start_line: 1, end_line: 5 },
  repo_preview_image: { repo_id: "fixture", path: "preview.png" },
  repo_review_document: { repo_id: "fixture", path: "word.docx" },
  repo_read_many: { repo_id: "fixture", paths: ["README.md", "src/app.ts"], max_files: 2 },
  repo_symbol_context: { repo_id: "fixture", paths: ["src/app.ts"], max_files: 20 },
  repo_code_index: { repo_id: "fixture", action: "status" },
  repo_failure_diagnose: { repo_id: "fixture", max_diagnostics: 10, max_candidates: 5 },
  repo_semantic_review: { repo_id: "fixture", max_findings: 10, max_files: 20 },
  repo_ship_review: { repo_id: "fixture", max_findings: 10, max_files: 20 },
  repo_git_status: { repo_id: "fixture" },
  repo_git_ahead_behind: { repo_id: "fixture", origin_branch: "main" },
  repo_git_diff: { repo_id: "fixture" },
  repo_git_review: { repo_id: "fixture" },
  repo_git_restore_paths: { repo_id: "fixture", paths: ["docs/write-dry-run.md"], expected_head_sha: head, dry_run: true },
  repo_write_stage: { repo_id: "fixture", paths: ["docs/write-dry-run.md"], expected_head_sha: head, dry_run: true },
  repo_write_unstage: { repo_id: "fixture", paths: ["docs/staged.md"], expected_head_sha: head, dry_run: true },
  repo_write_commit: { repo_id: "fixture", message: "Update staged docs", expected_head_sha: head, expected_staged_paths: ["docs/staged.md"], dry_run: true },
  repo_write_stage_commit: { repo_id: "fixture", paths: ["docs/staged.md"], message: "Update staged docs", expected_head_sha: head, dry_run: true },
  repo_write_recover: { repo_id: "fixture", restore_paths: ["docs/write-dry-run.md"], cleanup_paths: [".chatgpt/tool-tests/cleanup.txt"], expected_head_sha: head, dry_run: true },
  repo_cleanup_paths: { repo_id: "fixture", paths: [".chatgpt/tool-tests/cleanup.txt"], dry_run: true },
  repo_validate: { repo_id: "fixture", profile: "smoke", dry_run: true },
  repo_start_work_session: {
    repo_id: "fixture",
    work_session_id: "representative-work-session",
    title: "Representative Work Session",
    objective: "Track representative MCP calls.",
    next_action: "Update representative work session"
  },
  repo_update_work_session: {
    repo_id: "fixture",
    work_session_id: "representative-work-session",
    append_decisions: ["Representative decision"],
    next_action: "Read representative work session"
  },
  repo_current_work_session: {
    repo_id: "fixture"
  },
  repo_project_brief: { repo_id: "fixture" },
  repo_task_inventory: { repo_id: "fixture", max_results: 5 },
  repo_decision_memory: { repo_id: "fixture" },
  repo_change_plan: { repo_id: "fixture", goal: "Add fixture validation", planning_depth: "quick" },
  repo_prepare_codex_task: {
    repo_id: "fixture",
    title: "Strengthen fixture delegation",
    task_kind: "technical_infrastructure",
    assignment: "Create a coherent technical outcome without prescribing every internal implementation step.",
    outcome: {
      beneficiary: "Repository operator",
      current_problem: "The fixture lacks a product-aware delegation contract.",
      desired_outcome: "The repository can prepare a bounded v3 task with explicit operational value.",
      why_now: "The public task surface is being verified after the v3 cutover."
    },
    technical_context: {
      enabling_value: "Provide one safe and reviewable delegation contract for repository work."
    },
    starting_points: ["docs/ARCHITECTURE.md"],
    authorization_scope: ["docs/**"],
    forbidden_paths: [],
    hard_constraints: ["Preserve existing repository safety boundaries."],
    must_preserve: ["Historical v1 and v2 runs remain reviewable."],
    explicit_exclusions: ["Do not add arbitrary shell execution."],
    technical_acceptance_criteria: ["The task validates against the public v3 contract."],
    runner: { mode: "manual" }
  },
  repo_write_codex_task: {
    repo_id: "fixture",
    title: "Strengthen fixture delegation",
    task_kind: "technical_infrastructure",
    assignment: "Create a coherent technical outcome without prescribing every internal implementation step.",
    outcome: {
      beneficiary: "Repository operator",
      current_problem: "The fixture lacks a product-aware delegation contract.",
      desired_outcome: "The repository can write a bounded v3 task with explicit operational value.",
      why_now: "The public task surface is being verified after the v3 cutover."
    },
    technical_context: {
      enabling_value: "Provide one safe and reviewable delegation contract for repository work."
    },
    starting_points: ["docs/ARCHITECTURE.md"],
    authorization_scope: ["docs/**"],
    forbidden_paths: [],
    hard_constraints: ["Preserve existing repository safety boundaries."],
    must_preserve: ["Historical v1 and v2 runs remain reviewable."],
    explicit_exclusions: ["Do not add arbitrary shell execution."],
    technical_acceptance_criteria: ["The task validates against the public v3 contract."],
    runner: { mode: "manual" },
    dry_run: true
  },
  repo_codex_review: {
    repo_id: "fixture",
    run_id: "2026-06-04T081500Z-fix-fixture-docs"
  },
  repo_write_file: { repo_id: "fixture", path: "docs/write-file-dry-run.md", content: "planned\n", dry_run: true },
  repo_write_changes: {
    repo_id: "fixture",
    changes: [
      { type: "write", path: "docs/write-changes-dry-run.md", content: "planned\n" },
      {
        type: "edit",
        path: "docs/ARCHITECTURE.md",
        edits: [
          { type: "replace", find: "Decision: keep tools read-only.", replace: "Decision: keep tools safe by default." },
          { type: "insert_after", find: "Convention: use contracts first.", content: "\nConvention: review grouped edits through git." }
        ]
      }
    ],
    dry_run: true
  },
  repo_write_handoff: {
    repo_id: "fixture",
    title: "Representative Handoff",
    current_state: "Representative MCP contract call is running.",
    why: "Output schema should validate for the handoff tool.",
    next_steps: [{ title: "Review handoff output" }],
    dry_run: true
  }
  };
}

async function connectFixtureServer(serviceLogs?: ServiceLogsService) {
  const root = await createRepoRoot();
  const head = (await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: root, env: { PATH: process.env.PATH ?? "" } })).stdout.trim();
  const registry = await RootRegistry.fromConfig({
    repos: [{
      repo_id: "fixture",
      display_name: "Fixture Repo",
      root,
      writes: { enabled: true, allowed_globs: ["docs/**", "src/**", ".chatgpt/**"] },
      operations: {
        enabled: true,
        git_stage_enabled: true,
        git_commit_enabled: true,
        cleanup_enabled: true,
        validation_enabled: true
      }
    }],
    limits: {}
  });
  const server = createMcpServer({ registry, serviceLogs });
  const client = new Client({ name: "contract-test-client", version: "0.1.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport)
  ]);

  return {
    client,
    head,
    root,
    close: async () => {
      await client.close();
      await server.close();
    }
  };
}

async function createRepoRoot() {
  const root = await mkdtemp(join(tmpdir(), "gpt-repo-mcp-contract-"));
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, ".chatgpt", "tool-tests"), { recursive: true });
  await writeFile(join(root, "README.md"), "# Fixture\n");
  await writeFile(join(root, "docs", "ARCHITECTURE.md"), "# Architecture\nDecision: keep tools read-only.\nConvention: use contracts first.\n");
  await writeFile(join(root, "TODO.md"), "- [ ] Wire repo_task_inventory\n");
  await writeFile(join(root, "package.json"), JSON.stringify({
    type: "module",
    scripts: {
      build: "tsc",
      test: "vitest",
      smoke: "node -e \"console.log('smoke ok')\""
    },
    dependencies: {
      "@modelcontextprotocol/sdk": "^1.0.0"
    }
  }, null, 2));
  await writeFile(join(root, "src", "app.ts"), "export const fixture = true;\n");
  await execFileAsync("git", ["init"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["config", "user.email", "test@example.com"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["config", "user.name", "Test User"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["add", "--", "README.md", "docs/ARCHITECTURE.md", "TODO.md", "package.json", "src/app.ts"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  await execFileAsync("git", ["commit", "-m", "initial"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  await writeFile(join(root, "src-placeholder.txt"), "changed\n");
  await writeFile(join(root, "docs", "staged.md"), "staged\n");
  await writeFile(join(root, "docs", "write-dry-run.md"), "planned\n");
  await writeFile(join(root, ".chatgpt", "tool-tests", "cleanup.txt"), "temporary\n");
  await execFileAsync("git", ["add", "--", "docs/staged.md"], { cwd: root, env: { PATH: process.env.PATH ?? "" } });
  return root;
}
