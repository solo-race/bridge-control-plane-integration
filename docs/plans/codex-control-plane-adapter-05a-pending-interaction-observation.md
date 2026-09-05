# Stage 5A — Pending interaction observation contract

Status: Implemented

## Goal

Add a bounded observation layer that detects pending Codex interactions and proves that an interaction belongs to the current Delegation run before any GPT Repo lifecycle mutation occurs.

## Preconditions

Stage 4 is complete. The runner already has durable upstream operation binding and can recover the exact Codex operation identity after restart. Public interaction writes remain owned by `DelegationInteractionStore` and `repo_write_agent_reply`.

## Architectural boundary

The upstream control plane remains authoritative for Codex interaction identity and pending state. GPT Repo MCP may observe and normalize interaction metadata required for the bridge, but must not expose raw provider identifiers, mutate upstream state, or answer interactions during this phase.

## Implementation scope

Add bounded pending-interaction discovery through `codex_list_pending_interactions`. Validate every returned interaction against the durable control-plane binding:

- upstream operation identity
- thread identity
- upstream turn identity (`turnId`, an opaque string)
- interaction type

Reject stale, ambiguous, malformed, or unrelated interactions without producing GPT Repo artifacts. This phase must remain observation-only so later projection can rely on a validated input contract.

Interaction identity must be derived from stable upstream identity fields and must not be inferred from question content. The minimum identity contract includes:

- interaction identity
- upstream operation identity
- thread identity
- upstream turn identity (`turnId`, an opaque string)

The upstream turn identity is distinct from the numeric local interaction
round used by later GPT Repo interaction artifacts. Observation does not infer,
assign, or persist a local round from an upstream `turnId`.

Observation rejection is non-mutating. Rejected observations must not advance lifecycle state or create interaction artifacts.

## Tests

Cover unrelated interaction filtering, stale operation rejection, malformed payload rejection, multiple pending interactions, and observation after runner restart.

## Acceptance gate

A fake upstream operation can expose pending interactions, and GPT Repo can deterministically identify only interactions belonging to the current Delegation run without changing runner state.

## Non-goals

No question artifact creation, no awaiting-input transition, no answer submission, no approval handling policy.
