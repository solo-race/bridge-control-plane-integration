# Stage 2 — Single-run Delegation consumer

Status: Implemented

The consumer resolves an approved root through `RootRegistry`, loads the
Delegation v3 run and claims eligible queued `codex_app_server` work exclusively.
It submits the authoritative prompt with a stable `gpt-repo:<repo_id>:<run_id>`
request ID and observes the bound operation. Upstream completion starts
verification; it does not mark the run complete.
