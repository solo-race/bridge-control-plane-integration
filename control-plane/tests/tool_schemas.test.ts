import { describe, expect, it } from "vitest";
import { guide_hash } from "../src/agent_contract.js";
import { canonical_json, sha256 } from "../src/common.js";
import {
  COMPATIBILITY_TOOLS, STABLE_TOOLS, TOOLS, codex_get_agent_contract,
  contract_version_block, tool_surface_hash, tools_list_payload,
} from "../src/tool_schemas.js";

// Pin the public contract, including the non-passive repair annotation.
const surfaceHash = "fb3d37791d52d5686ad5d19f8e7b77676dda113f32adf8f8e2614ea8aacc94f5";
const compactHash = "7ef64cb0a6a78a81b873728e869c44a6fdc47813bf3f99d4c3a2a1e3cb836386";

describe("MCP tool surface", () => {
  it("preserves every tool description, input/output schema, annotation, guide field and the listing order", () => {
    expect(tool_surface_hash()).toBe(surfaceHash);
    expect(sha256(canonical_json(tools_list_payload()))).toBe(
      "920f6714dc40db1c62a7bca97bdfc9649a03a5f6c46055076204e2fc80518945",
    );
    expect([...STABLE_TOOLS].some(name => COMPATIBILITY_TOOLS.has(name))).toBe(false);
    expect(new Set(TOOLS.map(tool => tool.name))).toEqual(new Set([...STABLE_TOOLS, ...COMPATIBILITY_TOOLS]));
    expect(TOOLS).toHaveLength(38);
    for (const tool of TOOLS) {
      expect(tool.outputSchema.required).toEqual(["ok"]);
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.annotations.contractGroup).toBe(STABLE_TOOLS.has(tool.name) ? "stable" : "compatibility");
      for (const next of tool.annotations.codexMcp.nextTools) {
        expect(TOOLS.some(candidate => candidate.name === next), next).toBe(true);
      }
    }
  });

  it("exposes inherited defaults and retry-safe writes", () => {
    const byName = Object.fromEntries(TOOLS.map(tool => [tool.name, tool]));
    const submit = byName.codex_submit_task;
    expect(byName.codex_get_operation_status.inputSchema.properties).toMatchObject({
      include_controls: { type: "boolean", default: false }, steer_operation_id: { type: "string", minLength: 1 },
    });
    expect(submit.inputSchema.required).toEqual(["operation_type"]);
    expect(submit.inputSchema.properties).toMatchObject({
      runner: { enum: ["codex_app_server", "pi_rpc"], default: "codex_app_server" },
      worker_admission: { enum: ["require_compatible", "existing_only"] },
      sandbox: { default: null }, approval_policy: { default: null },
    });
    for (const tool of TOOLS) {
      for (const field of ["sandbox", "approval_policy"]) {
        const schema = tool.inputSchema.properties[field];
        if (schema) expect(schema.default, tool.name).toBeNull();
      }
    }
    expect(byName.codex_get_worker_status.inputSchema.properties.runner).toEqual({
      type: "string", enum: ["codex_app_server", "pi_rpc"], default: "codex_app_server",
    });
    expect(submit.annotations.codexMcp).toMatchObject({ preferred: true, mayStartTurn: true, idempotency: "required" });
    expect(byName.codex_start_chat.annotations.codexMcp.preferred).toBe(false);
    expect(byName.codex_repair_issue.inputSchema.properties.dry_run.default).toBe(true);
    expect(byName.codex_repair_issue.annotations.codexMcp.passiveRead).toBe(false);
    expect(byName.codex_get_agent_contract.annotations.codexMcp).toMatchObject({ passiveRead: true, mayStartTurn: false });
  });

  it("advertises the same compact guide in tools/list, agent contract and health version metadata", () => {
    const listed = tools_list_payload();
    expect(listed.codexMcpGuide).toMatchObject({
      version: "codex-mcp-agent-guide/v1", contractVersion: "1", toolSurfaceHash: surfaceHash,
      guideHash: compactHash, clientType: "generic-agent", recommendedStartupFlow: "startup",
      recommendedStartupTool: "codex_health_summary", recommendedPrimaryWriteTool: "codex_submit_task",
    });
    expect(listed.codexMcpGuide).not.toHaveProperty("examples");
    expect(listed.codexMcpGuide).toEqual(codex_get_agent_contract({}).agentContract);
    expect(contract_version_block({ generated_at: "now" })).toMatchObject({
      generatedAt: "now", toolSurfaceHash: surfaceHash, guideHash: compactHash,
      stableToolCount: 24, compatibilityToolCount: 14,
    });
  });

  it("includes examples and client identity in the guide hash, not the surface hash", () => {
    const full = codex_get_agent_contract({ detail: "full" });
    expect(full.guideHash).toBe("b63cb96cb0aa8a5ac783022da72dfb44e8a133b527c725ce05c52e0872e6c013");
    expect(full.agentContract.examples?.safeRecovery.repairDryRun.arguments.dry_run).toBe(true);
    const compact = codex_get_agent_contract({ include_examples: true });
    expect(compact.guideHash).toBe("db3fe8bf290ed252e5b39bb27f52163ad4958b05852cbc787849cb2c28638faa");
    expect(compact.agentContract.examples).toEqual(full.agentContract.examples);
    const custom = codex_get_agent_contract({ client_type: " bridge " }).agentContract;
    expect(custom.clientType).toBe("bridge");
    expect(custom.toolSurfaceHash).toBe(surfaceHash);
    expect(custom.guideHash).not.toBe(compactHash);
    expect(guide_hash(custom)).toBe(custom.guideHash);
    custom.globalRules.length = 0;
    custom.usageFlows[0].steps.length = 0;
    expect(codex_get_agent_contract({}).guideHash).toBe(compactHash);
  });

  it("rejects invalid contract arguments", () => {
    expect(() => codex_get_agent_contract({ detail: "unknown" })).toThrow("detail must be compact or full");
    expect(() => codex_get_agent_contract({ client_type: "x".repeat(101) })).toThrow("client_type is too long.");
  });
});
