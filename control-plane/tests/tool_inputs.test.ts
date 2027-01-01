import { mkdtempSync, mkdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { type Payload } from "../src/common.js";
import { canonical_existing_path, ServerConfig } from "../src/config.js";
import {
  apply_operation_policy, collaboration_mode,
  extract_structured_report, image_input_detail, normalize_local_image_input, normalize_remote_image_input,
  runtime_policy, redacted_preview, report_for_status, runtime_policy_public_fields, safe_digest,
  stored_final_report_json, turn_start_input_items, validate_output_schema,
} from "../src/tool_inputs.js";

describe("image inputs", () => {
  test("retains the remote URL only in private runtime inputs", () => {
    const url = "https://example.org/secret?a=1";
    const options = { detail: image_input_detail(null, { index: 1 }), index: 1 };
    const [raw, safe, dedup] = normalize_remote_image_input({ url }, options);
    expect(raw).toEqual({ type: "image", url, detail: "auto" });
    expect(dedup).toEqual({ type: "image", detail: "auto", urlHash: "6d5ff225f59fcb053cf67a59de8fc94a" });
    expect(safe).toEqual({ ...dedup, urlScheme: "https" });
    expect(() => image_input_detail("full", { index: 1 })).toThrow("Unsupported image detail");
    for (const url of ["file:///tmp/test", "data:image/png;base64,abc", "https:/bad", "http:///", "https://" + "x".repeat(8192)]) {
      expect(() => normalize_remote_image_input({ url }, options)).toThrow("image url");
    }
    expect(turn_start_input_items("hello", {})).toEqual([{ type: "text", text: "hello" }]);
    const input = turn_start_input_items("ignored", { _input_items: [raw] });
    input[0].url = "changed";
    expect(raw.url).toBe(url);
  });

  test("checks canonical target, allowlist, extension and size before exposing an image", () => {
    const root = mkdtempSync(join(tmpdir(), "image-input-"));
    try {
      const cwd = join(root, "project");
      mkdirSync(cwd);
      const file = join(cwd, "img.PNG");
      writeFileSync(file, "abc");
      writeFileSync(join(cwd, "bad.svg"), "");
      writeFileSync(join(root, "outside.png"), "");
      const opts = { detail: "low", index: 0, cwd, allowed_roots: [cwd], max_bytes: 3 };
      const [raw, safe, dedup] = normalize_local_image_input({ path: "img.PNG" }, opts);
      expect(raw).toEqual({ type: "localImage", path: canonical_existing_path(file), detail: "low" });
      expect(safe).toEqual({ type: "localImage", detail: "low", extension: ".png", sizeBytes: 3, pathHash: expect.stringMatching(/^[a-f0-9]{32}$/) });
      expect(dedup).toEqual({ ...safe, mtimeNs: statSync(file, { bigint: true }).mtimeNs });
      expect(() => normalize_local_image_input({ path: file }, { ...opts, max_bytes: 2 })).toThrow("too large");
      expect(() => normalize_local_image_input({ path: "img.PNG" }, { ...opts, cwd: "" })).toThrow("resolved cwd");
      expect(() => normalize_local_image_input({ path: "bad.svg" }, opts)).toThrow("extension");
      expect(() => normalize_local_image_input({ path: "../outside.png" }, opts)).toThrow("allowlist");
      expect(() => normalize_local_image_input({ path: "missing.jpg" }, opts)).toThrow("not found");
      expect(() => normalize_local_image_input({ path: cwd }, opts)).toThrow("must point to a file");
      if (process.platform !== "win32") {
        symlinkSync(join(root, "outside.png"), join(cwd, "link.png"));
        expect(() => normalize_local_image_input({ path: "link.png" }, opts)).toThrow("allowlist");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("preserves legacy nanosecond deduplication hashes", () => {
    const dedup = { type: "localImage", detail: "auto", extension: ".png", sizeBytes: 8, pathHash: "abc", mtimeNs: 1713631371000000123n };
    expect(safe_digest([dedup])).toBe("a2c99ede82b9470cb28bcaa1b2d38424");
    expect(safe_digest([dedup])).not.toBe(safe_digest([{ ...dedup, mtimeNs: dedup.mtimeNs + 1n }]));
  });
});

describe("strict output and structured final reports", () => {
  test("calculates schema sizes in code points and hashes canonical UTF-8", () => {
    const value = {
      type: "object", required: ["answer"], additionalProperties: false,
      properties: { answer: { type: ["string", "null"], description: "🌳" } },
    };
    const [schema, metadata] = validate_output_schema(value);
    expect(schema).toEqual(value);
    expect(schema).not.toBe(value);
    expect(metadata).toEqual({
      provided: true, applied: true, source: "request", parseStatus: "pending",
      schemaHash: "cf5a28b7dbc60c6dab793752ef781a60", schemaChars: 137,
    });
    expect(validate_output_schema(null)).toEqual([null, null]);
    expect(() => validate_output_schema({})).toThrow("empty");
    expect(() => validate_output_schema({ description: "x".repeat(50_000) })).toThrow("too large");
  });

  test("validates nested strict objects inside definitions, arrays and schema variants", () => {
    const open = { type: ["object", "null"] };
    for (const parent of [
      { items: open }, { items: [open] }, { $defs: { item: open } }, { definitions: { item: open } },
      { allOf: [open] }, { anyOf: [open] }, { oneOf: [open] },
    ]) expect(() => validate_output_schema(parent)).toThrow("additionalProperties=false");
    const invalid = { properties: { b: {}, a: {} }, additionalProperties: false };
    expect(() => validate_output_schema({ oneOf: [{ items: invalid }] })).toThrow(expect.objectContaining({
      code: "INVALID_ARGUMENT", details: { path: "$.oneOf[0].items", missingRequired: ["a", "b"] },
    }));
    for (const value of [{ type: "bogus" }, { type: [1] }, { required: [""] }, { $defs: [] }, { properties: 1 }]) {
      expect(() => validate_output_schema(value)).toThrow("output_schema");
    }
  });

  test("uses the first valid raw/fenced object, retaining text when JSON cannot be safely persisted", () => {
    expect(extract_structured_report("\n ")).toEqual([null, "empty"]);
    expect(extract_structured_report("```oops```\n```JSON\n{}\n```")).toEqual([{}, "valid_json"]);
    for (const raw of [
      "[]", "null", "{\"x\":1e999}", '{"x":"\\ud800"}', '{"\\ud800":"value"}',
      '{"x":' + "[".repeat(65) + "0" + "]".repeat(65) + "}",
    ]) expect(extract_structured_report(raw)).toEqual([null, "plain_text"]);
  });

  test("persists the complete report but suppresses structured data when display is truncated", () => {
    const final_text = 'Report:\n```json\n{"answer":"🌳"}\n```';
    const [hash, json] = stored_final_report_json({ final_text, thread_id: "abc", turn_id: "xyz", source: null, schema_hash: "test" });
    expect(hash).toBe("d9352560f36671e4801d66049b66954f8720f6f3b06d0fa4b708e72f47a9fda7");
    const stored = JSON.parse(json);
    expect(report_for_status(stored, { message_max_chars: 6 })).toMatchObject({
      text: "Report...", summary: "Report...", truncated: true, structured: null, structuredStatus: "parsed",
      structuredTruncated: true, returnedChars: 6, readFullVia: "codex_get_chat",
    });
    expect(report_for_status(stored, { message_max_chars: 100 })).toMatchObject({
      text: final_text, structured: { answer: "🌳" }, truncated: false, source: "storage",
    });
  });
});

describe("runtime policy", () => {
  test("uses native defaults and never raises explicitly requested Plan Mode permissions", () => {
    const config = new ServerConfig();
    const inherited: Payload = { collaboration_mode: "plan" };
    apply_operation_policy(inherited, config);
    expect(inherited._runtime_policy).toMatchObject({
      source: "codex", runtimePolicyAdjusted: false, effectiveSandbox: null, effectiveApprovalPolicy: null,
    });
    expect(inherited).not.toHaveProperty("sandbox");
    expect(inherited).not.toHaveProperty("approval_policy");
    config.inherit_permissions = false;
    const args: Payload = { collaboration_mode: "plan" };
    apply_operation_policy(args, config);
    expect(args).toMatchObject({ sandbox: "workspace-write", approval_policy: "on-request" });
    expect(runtime_policy_public_fields(args._runtime_policy)).toMatchObject({
      requestedSandbox: null, effectiveSandbox: "workspace-write", runtimePolicyAdjusted: true,
    });
    const historical = {
      mode: "plan", requestedSandbox: "read-only", effectiveSandbox: "workspace-write",
      requestedApprovalPolicy: "on-request", effectiveApprovalPolicy: "on-request",
      runtimePolicyAdjusted: true, sandboxFloor: "workspace-write", sandboxPolicyAdjusted: true,
      approvalPolicyAdjusted: false, adjustmentReason: "plan_mode_requires_workspace_write",
    };
    for (const key of ["sandboxFloor", "sandboxPolicyAdjusted", "approvalPolicyAdjusted", "adjustmentReason"]) {
      expect(args._runtime_policy).not.toHaveProperty(key);
    }
    expect(runtime_policy_public_fields(historical).runtimePolicy).toEqual(historical);
    config.default_sandbox_policy = { type: "dangerFullAccess" };
    config.default_approval_policy = "never";
    expect(runtime_policy({ collaboration_mode: "plan", sandbox: "read-only", approval_policy: "on-request" }, config)).toMatchObject({
      requestedSandbox: "read-only", effectiveSandbox: "read-only", effectiveApprovalPolicy: "on-request",
      runtimePolicyAdjusted: false,
    });
    expect(runtime_policy({ collaboration_mode: "plan" }, config)).toMatchObject({
      effectiveSandbox: "danger-full-access", runtimePolicyAdjusted: false,
    });
  });

  test("defers respect_existing to the resumed thread, validates aliases and rejects unknown policies", () => {
    const config = new ServerConfig({ inherit_permissions: false });
    expect(runtime_policy({ sandbox: "respect_existing", approval_policy: "respect_existing" }, config))
      .toMatchObject({ effectiveSandbox: null, effectiveApprovalPolicy: null });
    expect(runtime_policy({ approval_policy: "never_auto_approve" }, config)).toMatchObject({
      requestedApprovalPolicy: "never_auto_approve", effectiveApprovalPolicy: "never",
    });
    expect(() => runtime_policy({ sandbox: "bad" }, config)).toThrow("Unsupported sandbox");
    expect(() => runtime_policy({ approval_policy: "bad" }, config)).toThrow("Unsupported approval_policy");
    const mode = { model: null, reasoning_effort: "low", config: new ServerConfig({ default_model: "example" }) };
    expect(collaboration_mode("plan", mode)).toEqual({ mode: "plan", settings: { model: "example", reasoning_effort: "low", developer_instructions: null } });
    expect(() => collaboration_mode("unsupported", mode)).toThrow("Unsupported collaboration_mode");
  });

  test("redacts previews prior to Unicode-aware truncation", () => {
    expect(redacted_preview("api-key: hidden\nsecret=also-hidden sk-" + "abcdefghijkl 12345678:abcdefghijklmnopqrst"))
      .toBe("api-key=[redacted] secret=[redacted] sk-[redacted] [telegram-token-redacted]");
    expect(redacted_preview("🌳🌳!", 1)).toBe("🌳...");
  });
});
