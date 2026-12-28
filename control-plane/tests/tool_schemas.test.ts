import { describe, expect, it } from "vitest";
import { guide_hash } from "../src/agent_contract.js";
import { canonical_json, sha256 } from "../src/common.js";
import {
  COMPATIBILITY_TOOLS, STABLE_TOOLS, TOOLS, codex_get_agent_contract,
  contract_version_block, tool_surface_hash, tools_list_payload,
} from "../src/tool_schemas.js";

// Pin the public contract, including the non-passive repair annotation.
const surfaceHash = "2455924af1668e86f04b004d9d3310901ec2713e1fa2f81c8ec5e68b00a8c622";
const compactHash = "2326690e0eee1103dcd62179cd449b5a37f556a0b423884c99224c5082707710";

describe("MCP tool surface", () => {
  it("preserves every tool description, input/output schema, annotation, guide field and the listing order", () => {
    expect(tool_surface_hash()).toBe(surfaceHash);
    expect(sha256(canonical_json(tools_list_payload()))).toBe(
      "bac38da73a3fd71a5bd4bb841e2e34c3b64e50d80b160c90a8874c0d1a34764a",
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

  it("exposes read-only defaults and retry-safe writes", () => {
    const byName = Object.fromEntries(TOOLS.map(tool => [tool.name, tool]));
    const submit = byName.codex_submit_task;
    expect(submit.inputSchema.required).toEqual(["operation_type"]);
    expect(submit.inputSchema.properties).toMatchObject({
      runner: { enum: ["codex_app_server", "pi_rpc"], default: "codex_app_server" },
      sandbox: { default: "read-only" }, approval_policy: { default: "on-request" },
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
    expect(full.guideHash).toBe("609e270a14cde83c42abbcc901c757f39cba8991e6ae26515fb79bbb2b701c04");
    expect(full.agentContract.examples?.safeRecovery.repairDryRun.arguments.dry_run).toBe(true);
    const compact = codex_get_agent_contract({ include_examples: true });
    expect(compact.guideHash).toBe("fddb0a7e61644bfc3f3907643191e1b4dfc3bf5120675b8b3cc0b56a4d08290c");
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
