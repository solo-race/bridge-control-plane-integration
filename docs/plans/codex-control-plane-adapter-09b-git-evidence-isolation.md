# Stage 9B — Git and review evidence isolation

Status: Planned

## Goal

Prove that concurrent tasks cannot contaminate each other's verification.

## Preconditions

Stage 9A is complete. Inherit the [Stage 9 boundaries](codex-control-plane-adapter-09-resource-keys-concurrency.md).

## Implementation steps

1. Trace queued baseline capture, dirty paths, Stage 3 Git evidence/finalization, validation working directory, RESULT binding, and state-bound final review. Determine whether two same-checkout runs observe each other's edits even when authorized paths are disjoint.

2. Use independently approved repositories as the initial isolated concurrency case. Keep same-checkout runs serialized unless existing execution/workspace contracts can preserve each run's authoritative baseline and evidence.

3. If worktree isolation is needed, specify execution-root binding, task/result paths, validation and review/integration ownership before enabling it. Do not silently add worktree creation, merge or automatic integration to the runner under this plan.

4. Do not filter other-run changes out of scope violations or rebase/refresh task baselines merely to pass review. Preserve detection of real out-of-scope writes. A stale queued baseline must follow existing stale-state rules, including for serial runs.

## Tests and evidence

Test two disjoint same-checkout edits against current finalization, independent repositories, out-of-scope writes and review invalidation after later writes.

## Acceptance gate

The eligible concurrency set has isolated evidence. If same-checkout isolation is unproven, its serialization is an explicit release constraint.
