# Stage 2C — Control-plane submission

Status: Implemented

## Goal

Connect one successfully claimed Delegation run to the Stage 1 `CodexControlPlaneAdapter` and create exactly one bounded upstream Codex operation for that run.

## Preconditions

Stages 2A and 2B are complete. Repository approval, run eligibility, and local ownership have already been established. The external `codex-control-plane-mcp-worker` is operated separately.

## Implementation scope

Construct the Stage 1 adapter only from the approved repository identity and canonical root supplied by the Stage 2 selection boundary, plus the explicitly configured control-plane executable. Perform bounded connection, health, and repository preflight before submission. Treat unhealthy or incompatible control-plane state as a runner failure or block according to the existing error contract; do not compensate by changing task scope or choosing a different repository.

Submit using the existing Stage 1 contract: `start_chat`, new thread, stable `client_request_id=gpt-repo:<repo_id>:<run_id>`, and a message that points Codex to the authoritative run `PROMPT.md` rather than copying or rewriting it. Record only bounded lifecycle facts needed to show that execution has started. The upstream worker remains external and must not be started, restarted, or configured by this consumer.

## Tests

Cover successful connect/preflight/submit, approved-root propagation, stable request identity, preflight identity mismatch, unhealthy or malformed upstream responses, and submission failure. Verify that retries within this slice preserve the stable request identity and that no prompt or authorization content is synthesized by the consumer.

## Acceptance gate

A claimed run can produce one identity-bound upstream `start_chat` operation through the Stage 1 adapter using only the approved repository root and authoritative prompt reference. No additional authority is introduced below the Delegation boundary.

## Non-goals

No general restart idempotency guarantee, no private persisted control-plane binding, no stale-lock recovery, no polling loop, no pending-interaction handling, and no final result verification.
