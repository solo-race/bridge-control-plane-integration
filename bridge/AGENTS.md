# Repository development rules

GPT Repo MCP is the repository, policy, evidence, and review authority. Keep the public MCP server bounded: do not add arbitrary shell access, automatic push or deployment behavior, or implementation-agent process control to public tool handlers.

Queued implementation-agent execution is being added through a separate local runner process. Keep `src/delegation/*` focused on Delegation contracts and safe artifact stores; put external runtime clients and consumer orchestration under `src/runner/*`. The sibling `../control-plane/` module provides `codex-control-plane-mcp`. Keep its implementation there; the runner communicates with the configured executable over MCP stdio, not through source imports.

For the Codex Control Plane Adapter work, follow the staged plans under `docs/plans/codex-control-plane-adapter-01-contract-client.md` through `docs/plans/codex-control-plane-adapter-09-resource-keys-concurrency.md` in order. Do not implement later-stage concurrency, OpenCode execution, Plan Mode, auto-commit, or service-management features while an earlier stage remains unproven.

Preserve existing Delegation v3 task, review, lineage, path, secret, and stale-state guarantees. GPT Repo MCP remains the source of truth for task scope and final review; the control plane is the source of truth for Codex operation and turn execution. A downstream runtime may add compute capability but must not expand repository authority.

During implementation, prefer targeted tests while iterating and run the Bridge module's relevant test, typecheck, lint, and build gates before declaring a stage complete. Update canonical documentation only when shipped behavior makes it inaccurate; keep stage-specific design and work detail in `docs/plans/`.
