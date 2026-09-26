# Stage 9E — Concurrency proof and closure

Status: Planned

## Goal

Prove safe overlap, serialization and unchanged final review.

## Preconditions

Stage 9D is complete. Inherit the [Stage 9 boundaries](codex-control-plane-adapter-09-resource-keys-concurrency.md).

## Implementation steps

1. Use integration tests against the verified upstream lock semantics: independently isolated runs may overlap; overlapping keys serialize; broad work conflicts with all narrower work in its project.

2. Exercise queue pressure and broad/narrow starvation observation using upstream behavior. Report an upstream limitation rather than adding local priority or lock scheduling.

3. Verify each RESULT/Git/TAC and state-bound review independently after concurrent execution. Include crash/restart, late replies, timeout and uncertain-stop restrictions.

4. Measure actual wall-clock overlap on bounded comparable work; do not claim throughput improvement from enqueue speed alone. Run relevant scope, consumer, finalization and interaction tests plus typecheck, lint and build.

5. Update canonical documentation with the proved eligible concurrency set. Mark 9A–9E and parent implemented only for demonstrated behavior; leave unsupported same-checkout concurrency explicitly excluded.

## Tests and evidence

Require both safe concurrent execution and overlapping-write serialization, with no duplicate turns or weakened review.

## Acceptance gate

Concurrency improves measured throughput for the proven isolated scope while preserving authorization and evidence guarantees.
