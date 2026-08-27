# Stage 9 — Resource keys and bounded concurrency

Status: Planned

## Goal

After correctness and recovery are proven, allow safe concurrent Codex execution where Delegation authorization scopes are demonstrably disjoint, while keeping the upstream control plane as the only runtime scheduler.

## Preconditions

Stages 1–8 are stable in real use. Duplicate prevention, interaction recovery, timeout handling, and result verification must already be proven; concurrency must not be used to mask slow single-run behavior.

## Implementation scope

Design a deterministic translation from Delegation v3 effective authorization scope to conservative upstream `resource_keys`. Broad scopes, ambiguous globs, repository-wide operations, migrations, generated cross-cutting changes, or tasks with overlapping keys must fall back to the upstream broad project write lock. Never infer narrower authority than the Delegation task grants and never use resource keys to expand writable scope.

Expose only scheduling metadata needed for diagnosis; do not add a second GPT Repo scheduler. The consumer may submit several independently claimed runs, but the upstream control plane remains responsible for global, per-project, per-agent, per-thread slots and resource-lock arbitration. Preserve the initial safe default of one broad write lock when no trustworthy key can be produced.

## Tests

Cover disjoint path scopes, overlapping scopes, wildcard ambiguity, one broad and one narrow run, lock starvation, restart with multiple operations, and upstream queue pressure. Include an integration test proving that disjoint runs may proceed concurrently while overlapping writes serialize.

## Acceptance gate

Concurrency improves wall-clock throughput for safely disjoint work without changing task authorization, producing duplicate turns, bypassing review, or introducing a second scheduling authority.

## Non-goals

No speculative parallelism, no model-cost optimizer, no OMP orchestration role, and no automatic decomposition of one Delegation task into multiple root runs.
