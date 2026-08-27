# Stage 1 — Adapter contract and MCP client

Status: Implemented

## Goal

Establish the smallest stable boundary between GPT Repo MCP and `codex-control-plane-mcp` without adding a public GPT Repo MCP tool or importing the upstream Python package. The result is a typed TypeScript adapter that can connect to the upstream MCP server in `client` execution mode, verify health, preflight a repository, submit one durable Codex operation, and poll it.

## Architectural boundary

`gpt-repo-mcp` remains the repository and Delegation v3 authority. `codex-control-plane-mcp` remains an external runtime dependency and is not modified or vendored. The adapter lives under a new `src/runner/` process boundary; `src/delegation/*` continues to own artifact contracts and stores only. The adapter talks to the upstream server over MCP stdio and must force `CODEX_MCP_EXECUTION_MODE=client`.

## Implementation scope

Create `src/runner/control-plane-contracts.ts`, `src/runner/control-plane-client.ts`, and `src/runner/codex-control-plane-adapter.ts`. Define only the upstream fields required by this integration; accept additive unknown upstream response fields while validating required identities and status fields. Implement `connect`, `health`, `preflight`, `submit`, `getStatus`, `listPendingInteractions`, `answerInteraction`, `interrupt`, and `close`, but only health/preflight/submit/status need to be exercised in this stage.

Submission must use `operation_type=start_chat`, `thread_mode=new_thread`, stable `client_request_id=gpt-repo:<repo_id>:<run_id>`, and a message directing Codex to the run's authoritative `PROMPT.md` rather than duplicating its contents. Do not supply arbitrary command strings, arbitrary environment maps, or unrestricted upstream arguments.

## Tests

Use a fake MCP stdio server or transport fixture. Prove startup initialization, forced client mode, stable request identity, payload translation, status parsing, additive-field compatibility, malformed-response rejection, process-exit handling, and close semantics. No real Codex process is required for ordinary tests.

## Acceptance gate

The adapter can submit and poll one fake durable operation with deterministic request identity; retries reuse the same identity; no existing public MCP contract changes; no upstream source is copied or modified; relevant tests, typecheck, lint, and build pass.

## Non-goals

No daemon scan loop, no run claiming, no RESULT verification, no interaction round-trip, no Plan Mode, no review workflow, no OpenCode runner, no worker lifecycle management, and no automatic Git operation.
