# Local Runtime 01 — Direct local tool invocation

Status: Implemented

Baseline: `feature-local-runtime` from the clean `main` line. This workstream is independent of the Codex control-plane/runner branch.

## Goal

Expose the existing GPT Repo repository-control capabilities as a direct local process interface so a local caller can invoke the same registered tools without starting the HTTP server, opening a localhost port, creating an MCP session, or copying service logic into standalone scripts.

The local interface must reuse the existing canonical chain:

```text
tool contracts -> tool registry -> handlers -> services -> repository/policy boundary
```

The MCP server remains a separate adapter over the same core. Local invocation is an additional transport/entry boundary, not a second implementation of repository operations.

## Project boundary

This plan belongs only to `gpt-repo-mcp`. It must not modify, vendor, import, or assume the layout of `global-skill-set`, `codex-control-plane-mcp`, or any other consumer project. A future external skill may consume the stable local command, but this repository must not contain that skill or reach into another workspace to install or edit it.

This work also does not depend on `feature-plane-runner`. Do not copy runner/control-plane code from that branch into this branch. If a future merge brings additional registered GPT Repo tools into `main`, the local runtime should inherit them through the canonical registry rather than through special-case integration.

## Architectural decisions

### D1 — One implementation, two adapters

`src/tools/registry.ts`, package definitions, handlers, contracts, services, policies, and result envelopes remain the single implementation authority. The existing MCP registration path and the new local process path both consume that authority.

Target shape:

```text
                         +-> MCP registration -> HTTP/MCP transport
contracts -> registry --|
                         +-> direct invoker -> local CLI/stdin/stdout
                                  |
                              handlers
                                  |
                              services
                                  |
                    repo/path/write/git policies
```

Do not create parallel `repo_search`, `repo_read`, `repo_git`, `repo_write`, or validation scripts that reimplement service behavior.

### D2 — No HTTP or MCP transport in the local execution path

A local invocation must not import or start `src/server.ts`, Express, `StreamableHTTPServerTransport`, session storage, MCP route handling, origin checks, tunnel logic, or `/health`. It may continue to use shared TypeScript types already present in the package, but no network listener or MCP handshake may be required to execute a repository tool.

The MCP server remains unchanged in behavior and remains supported independently.

### D3 — Exact registered tool authority

The local runtime must resolve tools from `toolRegistry`; it must not maintain a second tool-name allowlist or second mapping from names to handlers. Unknown tool names fail closed. Registry completeness, package ownership, annotations, Zod contracts, `safeTool` parsing, errors, audit behavior, stale-state guards, and handler/service policy checks remain authoritative.

The local catalog must therefore converge automatically when the canonical registry changes. A future new tool should require no local-runtime handler registration beyond satisfying the normal registry contract.

### D4 — Existing repository policy remains mandatory

Direct local invocation does not mean unrestricted filesystem or shell access. `RootRegistry`, `PathSandbox`, ignore/secret handling, `WritePolicy`, `OperationsPolicy`, explicit Git path guards, validation profiles, expected-HEAD guards, and all existing service-level safety rules remain in force.

The local runtime must never add arbitrary shell execution, arbitrary cwd/root parameters, arbitrary environment forwarding, generic Git passthrough, automatic push/deploy, or an escape hatch around configured repository permissions.

Repository selection continues to use `repo_id` resolved through the configured `RootRegistry`; a tool input cannot replace an approved root with a caller-supplied filesystem path.

### D5 — Local process trust boundary is explicit

The local runtime is a local process interface, not an OS sandbox against a hostile process owner. It enforces GPT Repo policy for the configuration it is bootstrapped with, but it must not claim to protect against a caller that can replace the executable, rewrite the configuration file, or arbitrarily control the parent process itself.

Configuration selection is bootstrap state, not a field inside an individual tool invocation. Do not add `repo_root`, `cwd`, `config`, environment maps, or similar authority-bearing overrides to the tool JSON protocol.

### D6 — JSON over stdin/stdout, not command-line payloads

The primary local invocation form must pass the tool name as a bounded command token and the tool input as one UTF-8 JSON object on stdin. This avoids Windows command-line length/quoting problems and avoids placing write content or other tool arguments in process-list command lines.

Conceptual interface:

```text
gpt-repo-local invoke repo_search
<stdin: {"repo_id":"example","query":"needle"}>
<stdout: one JSON result envelope>
```

Stdout is reserved for the machine-readable result. Human diagnostics and existing audit output belong on stderr. The CLI must consume one bounded JSON document and reject malformed, oversized, empty, or multiple-document input.

### D7 — Preserve the existing result envelope

Do not invent a parallel local result schema for normal tool execution. Serialize the same handler result shape already returned by the canonical tool path: `structuredContent`, bounded text `content`, optional `_meta`, and `isError` when applicable. `structuredContent` remains the machine-authoritative payload.

The process exit code may distinguish successful tool completion from a returned tool error and CLI/bootstrap failure, but it must not replace or contradict the structured error envelope.

### D8 — Consumer-neutral capability discovery

Provide one bounded local catalog/capability command generated from `toolRegistry`, sufficient for an external caller to determine protocol version and available tool names without parsing source files or starting MCP. It must not duplicate full tool bodies or become a second registry.

A suitable v1 catalog contains only stable local-runtime metadata such as protocol version, package version, canonical tool names, package/tier classification, annotations, and required capability names. Full input/output schemas remain owned by the existing contracts and do not need to be copied into a second static document unless implementation evidence proves a consumer requires them.

## Implementation sequence

### LR1 — Shared runtime bootstrap

Create a small runtime bootstrap/factory that constructs `RuntimeContext` independently of `src/server.ts`. Reuse `RootRegistry` and the existing optional `CodeIntelligenceService` setup. The server and the local CLI must both use the same bootstrap logic where practical so code-intelligence initialization and repository configuration cannot drift.

Requirements:

- preserve current server configuration behavior;
- do not start HTTP/MCP from the bootstrap;
- keep configuration parsing/realpath normalization in existing config and `RootRegistry` services;
- make optional code-intelligence initialization identical for MCP and local invocation;
- do not expose a repository root override through the invocation API;
- keep bootstrap errors bounded and structured at the CLI boundary.

Likely implementation area: `src/runtime/` for shared context construction. `src/server.ts` may be changed only enough to consume the extracted bootstrap without altering transport behavior.

Tests must prove the same fixture configuration produces equivalent repository registry state for server-side and local context construction, including paths containing spaces and optional code-intelligence disabled/enabled configuration shapes.

### LR2 — Direct tool invoker

Add a transport-neutral invocation function that accepts a tool name, unknown input, and `RuntimeContext`, resolves exactly one definition from `toolRegistry`, and calls its existing handler. It must not call `registerCatalogTool`, construct `McpServer`, or duplicate `safeTool` parsing.

Required behavior:

1. Validate/resolve the requested name against the canonical registry.
2. Reject unknown/malformed names before any handler side effect.
3. Invoke the existing definition's handler with the existing context.
4. Preserve returned success/error envelopes byte-semantically at the structured-object level.
5. Preserve handler audit/error behavior.
6. Never reinterpret a tool error as CLI success data or throw away its stable error code.
7. Do not special-case read/write/git tools in the invoker; policy remains in their existing handlers/services.

Add direct-invocation unit tests with representative read, write-policy denial, stale-HEAD, unknown-repo, validation, and Git review cases. Compare direct invocation with the same handler call rather than recreating expected business behavior in test-only code.

### LR3 — Versioned local CLI protocol

Add a dedicated executable entrypoint, tentatively `src/cli/local-tool.ts`, built as `gpt-repo-local`. Keep it separate from the existing human configuration CLI (`gpt-repo` / `connect-gpt`). The configuration CLI manages repository configuration; the local tool CLI executes registered capabilities.

Minimum command surface:

```text
gpt-repo-local catalog
gpt-repo-local invoke <tool-name>
gpt-repo-local --version
```

Do not add generic shell/subprocess commands.

`catalog` must be generated dynamically from the registry. `invoke` reads one bounded JSON object from stdin. Define a local protocol version starting at `1`; protocol versioning covers CLI framing/exit semantics, not the internal business schema of every tool.

CLI discipline:

- stdout: exactly one JSON document for `catalog` and `invoke`;
- stderr: usage/bootstrap diagnostics and audit logs;
- no progress banners on stdout;
- bounded stdin, initially no larger than the existing HTTP JSON request ceiling unless a smaller existing tool limit already makes the request impossible;
- reject trailing second JSON documents or non-whitespace garbage;
- do not accept tool input from positional JSON arguments;
- no caller-supplied repo root/cwd/environment map;
- do not silently fall back to starting the MCP server if local execution fails.

Exit-code contract should be small and documented in tests: `0` for a successful invocation/catalog operation; one stable nonzero code for a valid tool invocation that returns `isError`; a distinct nonzero class for CLI/bootstrap/protocol failure. Avoid a large bespoke exit-code taxonomy because the structured envelope remains authoritative.

### LR4 — Configuration and installation contract

Make local execution usable when invoked outside the source-repository cwd. The runtime must have a deterministic way to locate the GPT Repo configuration without requiring a consumer skill to know or modify this repository's source layout.

Use existing configuration semantics where they are safe, but define the local-runtime precedence explicitly. Preferred direction:

1. operator-provided runtime environment/config binding when already supported by GPT Repo;
2. package/install-root `config.local.json` for a checkout/build installation where that remains the existing user model;
3. fail with a bounded configuration error rather than guessing an unrelated project-local config.

Do not make the target repository's cwd implicitly authoritative merely because a caller happens to execute the binary from that repository. The selected repository still comes from configured `repo_id` approval.

This slice must document the trust implication of environment/config overrides. It does not need to invent a system service, registry daemon, credential store, or machine-wide installer. If deterministic config discovery cannot be made safe with the existing model, stop and narrow the first release to an explicit operator bootstrap requirement rather than adding hidden global state.

### LR5 — Build/distribution integration

Extend `package.json`/build output so `gpt-repo-local` is built alongside existing CLIs. The local binary must be runnable from `dist` without `tsx`, without starting the HTTP server, and without requiring a development-only import path.

Add distribution smoke coverage that:

- builds the package;
- invokes `gpt-repo-local catalog` from the built output;
- invokes at least one read-only tool against a fixture configuration;
- proves the command works while the normal HTTP port is already occupied, demonstrating it does not bind the server port;
- proves no MCP session/initialize call is needed;
- handles Windows paths with spaces;
- preserves stdout as parseable JSON.

Where practical, add a dependency/import regression asserting the local CLI does not import `server.ts`, `register.ts`, Express, or Streamable HTTP transport. This is a guard against later accidentally turning the local path into localhost-in-disguise.

### LR6 — Policy and parity regression matrix

Run a focused parity suite against representative capabilities rather than writing one bespoke test per tool implementation. Required coverage:

**Registry parity** — local catalog tool names equal `CANONICAL_TOOL_ORDER` exactly; no missing, extra, or reordered shadow registry exists.

**Read path** — `repo_list_roots`, `repo_search`, and one bounded file read return the same structured shape as their existing handlers and continue to enforce approved roots/path safety.

**Write path** — one allowed write/dry-run path succeeds only under existing repo write policy; a denied path remains denied; secret/path guards remain unchanged. The local runtime itself performs no extra write authorization logic and no bypass.

**Git path** — read-only status/review and at least one policy-denied mutating Git case preserve existing HEAD/path policy semantics. No generic Git arguments become available.

**Validation path** — an allowlisted fixture validation profile can run; an undeclared/arbitrary command cannot be injected through the local CLI.

**Error parity** — unknown repo, malformed input, stale HEAD, denied write, unsafe path, and representative service failure retain stable GPT Repo error codes and redacted diagnostics.

**Protocol robustness** — empty stdin, malformed JSON, oversized input, extra trailing JSON, unknown tool, closed stdout/consumer interruption, and configuration failure terminate boundedly without starting a server.

**No-network execution** — local invocation succeeds with no tunnel and no localhost MCP endpoint. An occupied server port does not affect it.

### LR7 — Documentation and closure

Only after behavior and tests are stable, update long-lived documentation where the new capability changes user/developer decisions:

- `docs/ARCHITECTURE.md`: describe MCP adapter versus direct local adapter over the same registry/handlers/services;
- `README.md`: add the local-runtime command only if it is intended as a supported user/operator interface;
- `docs/SECURITY.md`: state that local invocation preserves repository policy but is not a hostile-local-process sandbox;
- `docs/TOOL_SURFACE.md` or setup documentation only where consumers need to understand that the same tool surface is available without MCP transport;
- package command/build documentation as required.

Do not add `global-skill-set` installation instructions here. Consumer-specific routing and skill authoring belong to the consumer project.

## Acceptance gate

Local Runtime 01 is complete only when all of the following are true:

1. A built `gpt-repo-local` command invokes a canonical registered GPT Repo tool without starting HTTP, localhost, a tunnel, or an MCP session.
2. The local runtime uses the same `toolRegistry`, handlers, contracts, services, result envelopes, repository registry, and policy services as the MCP path; no duplicate repository-operation implementation exists.
3. Local catalog names equal the canonical tool order and update from the registry rather than from a parallel static list.
4. Tool JSON is supplied through bounded stdin and one machine-readable JSON result is emitted on stdout; Windows quoting/command-line payload size is not part of the protocol.
5. Approved-root, path, secret, write, operations, validation, Git, stale-state, and redaction behavior remains enforced by existing core logic.
6. Representative read/write/Git/validation/error parity tests pass, including denied and stale cases.
7. Built-output smoke proves local invocation works with the normal HTTP port occupied and without any MCP handshake.
8. Existing MCP/server tests remain green and the public MCP tool surface is unchanged by this feature.
9. Typecheck, lint, build, focused local-runtime tests, relevant existing tool-contract tests, and distribution smoke all pass.
10. No file in another repository is modified, and this branch contains no dependency on control-plane runner implementation or consumer-specific skill code.

## Explicit non-goals

- No `global-skill-set` module or skill implementation.
- No cross-repository installation or file copying into another project.
- No control-plane runner, Codex process control, delegation daemon, or Stage 5/6/7 plane behavior.
- No localhost fallback, HTTP proxy, hidden MCP client, or tunnel dependency for local invocation.
- No arbitrary shell, PowerShell, command execution, generic Git passthrough, push, deploy, checkout, merge, reset, rebase, stash, or branch management.
- No duplicated Python/PowerShell implementations of existing GPT Repo services.
- No new repository authority beyond the configured `RootRegistry` and existing per-repo policies.
- No claim that this process boundary defeats a hostile local operator who controls the executable/configuration/process environment.
- No service/autostart/daemon installer in the first release.

## Recommended implementation order

Implement and close the slices in this order: `LR1 shared bootstrap -> LR2 direct invoker -> LR3 CLI protocol -> LR4 config/install contract -> LR5 dist integration -> LR6 parity/security regression -> LR7 docs/closure`. Keep each slice independently reviewable. During implementation use targeted tests first; run the repository's broader validation gates before marking this plan Implemented. Do not stage, commit, or merge unrelated plane work into this branch.
