# Repository development rules

## Module boundaries

GPT Repo MCP is the repository, policy, evidence, and review authority. Keep the public MCP server bounded: do not add arbitrary shell access, automatic push or deployment behavior, or implementation-agent process control to public tool handlers.

Keep `bridge/src/delegation/` focused on Delegation contracts and safe artifact stores. Put external runtime clients and consumer orchestration under `bridge/src/runner/`. The `control-plane/` module provides `codex-control-plane-mcp` and owns runtime sessions, scheduling, worker state, and result handling. Keep its implementation there; the Bridge runner communicates with the configured executable over MCP stdio, not through source imports.

For the Codex Control Plane Adapter work, follow the staged plans under `bridge/docs/plans/codex-control-plane-adapter-01-contract-client.md` through `bridge/docs/plans/codex-control-plane-adapter-09-resource-keys-concurrency.md` in order. Do not implement later-stage concurrency, OpenCode execution, Plan Mode, auto-commit, or service-management features while an earlier stage remains unproven.

Preserve existing Delegation v3 task, review, lineage, path, secret, and stale-state guarantees. GPT Repo MCP remains the source of truth for task scope and final review; the control plane is the source of truth for Codex operation and turn execution. A downstream runtime may add compute capability but must not expand repository authority.

## Setup and validation

- Use Node.js 24.2+ with Corepack. From the repository root run `corepack pnpm install --frozen-lockfile` once for both modules. Maintain the root `pnpm-lock.yaml`; do not create module-local installs.
- Use `corepack pnpm --dir bridge` and `corepack pnpm --dir control-plane` for module scripts. Run the relevant test, typecheck, lint, and build gates before declaring an adapter stage complete.
- Run `corepack pnpm --dir control-plane test` for control-plane tests. For cross-module changes build both modules, then run the local fixture smokes documented in the root README; do not use live runtimes or real credentials for routine validation.
- Prefer targeted tests while iterating. Update canonical documentation only when shipped behavior makes it inaccurate; keep stage-specific design in `bridge/docs/plans/`.
