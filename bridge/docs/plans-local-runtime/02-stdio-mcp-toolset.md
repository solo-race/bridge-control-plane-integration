# Local Runtime 02 — Native stdio MCP toolset

Status: Implemented

Baseline: `feature-local-runtime-stdio` from the clean `main` line. This workstream extends Local Runtime 01 without changing the direct local invocation contract.

## Goal

Expose GPT Repo repository-control capabilities as a native stdio MCP tool set so Codex and other MCP-compatible local clients can discover and invoke registered tools through MCP schemas instead of consuming a long skill description that duplicates tool contracts.

The target architecture keeps one implementation authority:

```text
tool contracts -> tool registry -> handlers -> services -> repository/policy boundary
                         |
                         +-> HTTP MCP adapter
                         +-> stdio MCP adapter
                         +-> direct local CLI adapter
```

The stdio adapter is a transport addition only. It must not become another repository-control implementation.

## Project boundary

This plan belongs only to `gpt-repo-mcp`. It must not modify `global-skill-set`, Codex configuration repositories, or consumer projects. Consumers may later configure or install this tool set, but the MCP server itself must remain independent.

This feature is separate from Local Runtime 01. `gpt-repo-local` remains supported for direct invocation and debugging. The stdio MCP server is a separate adapter intended for native tool discovery.

## Architectural decisions

### D1 — MCP stdio consumes the existing registry

The stdio entrypoint must construct the same runtime context and MCP server registration path already used by the project. Tool definitions, JSON schemas, descriptions, annotations, packages, tiers, and handlers must come from the canonical registry.

Do not create a second schema layer, tool manifest, or manually maintained Codex tool description file.

### D2 — Separate transport boundaries

The new entrypoint must not start HTTP services or import network-specific behavior.

Allowed:

```text
stdio process
    -> createRuntimeContext
    -> create MCP server instance
    -> register canonical tools
    -> StdioServerTransport
```

Not allowed:

```text
stdio process
    -> HTTP server
    -> localhost endpoint
    -> session manager
    -> duplicated tool handlers
```

### D3 — Tool exposure policy

The first stdio release should expose tools through an explicit consumer profile rather than exposing every registered specialist capability by default.

The profile must reuse existing tool metadata (`tier`, package ownership, annotations) where possible. It must not bypass server-side authorization or policy checks.

The stdio adapter may support a future allowlist mechanism, but the registry remains the authority for available tools.

### D4 — Compact instructions, schema-driven discovery

The current long skill-style adapter text must not become the runtime contract. MCP tool schemas and descriptions are the source of invocation knowledge.

Any MCP server instructions should only describe cross-tool invariants:

- repository access remains policy controlled;
- write operations require their existing guards;
- tools should be selected according to their descriptions.

Do not embed JSON schemas, argument lists, or duplicated tool documentation in instructions.

### D5 — Preserve Local Runtime 01 contract

The existing `gpt-repo-local catalog` and `invoke` interfaces remain stable. Existing direct callers must continue working.

The new feature must share bootstrap logic where appropriate but must not force CLI consumers through MCP framing.

## Implementation phases

### Phase 1 — Inspect existing MCP registration path

Confirm the reusable boundaries:

- MCP server construction;
- tool registration;
- runtime context creation;
- configuration resolution;
- package entrypoints.

Identify the smallest adapter surface needed for stdio transport.

### Phase 2 — Add stdio MCP entrypoint

Create a dedicated executable entrypoint that:

1. resolves local configuration;
2. creates runtime context;
3. creates MCP server instance;
4. attaches stdio transport;
5. exits cleanly on stdin termination.

No HTTP listener, port, or browser/session logic may be introduced.

### Phase 3 — Add tool exposure profile

Define how Codex-facing tool exposure is controlled.

Requirements:

- no duplicated handler map;
- no duplicated Zod schema;
- no bypass of annotations/policy;
- deterministic output from `tools/list`.

Prefer existing metadata over new configuration concepts.

### Phase 4 — Packaging and consumer readiness

Add the required package/bin metadata so a local MCP client can launch the tool set directly.

Document the minimal MCP configuration required by consumers. Do not add consumer-specific installation logic to this repository.

## Validation plan

Required validation:

1. Build/typecheck succeeds.
2. Existing MCP transport tests remain green.
3. Existing `gpt-repo-local` tests remain green.
4. stdio MCP handshake succeeds.
5. `tools/list` returns canonical registered tools.
6. A representative read tool works through MCP.
7. A representative guarded write flow still enforces repository policy.
8. Unknown tool names fail closed.
9. Configuration cannot be overridden through individual tool arguments.

## Explicit exclusions

This feature does not:

- modify global skill files;
- install tools into Codex automatically;
- replace the existing MCP HTTP server;
- redesign repository policies;
- create a new tool protocol;
- duplicate tool documentation as prompt text;
- merge with control-plane/runner functionality.

## Completion criteria

Local Runtime 02 is complete when a Codex MCP configuration can launch GPT Repo as a stdio MCP server and receive native tool definitions without loading a large skill adapter, while all existing repository safety boundaries and Local Runtime 01 behavior remain unchanged.
