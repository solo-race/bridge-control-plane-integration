# Stage 7D — Bounded degraded recovery policy

Status: Implemented

## Goal

Specify retryable failures and the exact exhausted-recovery outcome.

## Preconditions

Stage 7C is complete. Inherit the [Stage 7 boundaries](codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Implementation steps

1. Define a bounded policy for transient SQLite busy, transport reconnect and stale worker health: delayed retry/poll against the same client request or operation binding, with capped intervals and a persisted recovery deadline so restarts cannot reset it.

2. Treat `nextRecommendedAction` as data. Map known observation/retry guidance to existing client methods; unknown or repair-oriented guidance produces a bounded operator diagnostic. No automatic worker restart or database repair.

3. Document and test a status decision table: authoritative completed uses Stage 3; authoritative execution failure uses failed; confirmed stop uses persisted canceled/timed_out reason; orphaned/unknown identity or exhausted unresolvable recovery uses failed with explicit upstream-state uncertainty and retained binding.

4. Keep retryable degradation nonterminal while the recovery window remains open. Distinguish this deadline from task active runtime and human waiting. Terminal decisions remain immutable; operator reconciliation must not silently resubmit or reopen them.

5. Define the repository admission block for possibly live unresolved work as a lifecycle constraint, not a resource scheduler. Allow safe observation to continue and require concrete upstream terminal evidence before admitting conflicting replacement work.

## Tests and evidence

Test busy/reconnect/stale health, repeated restart, guidance rejection, orphan/unknown states, deadline exhaustion, and no duplicate submission.

## Acceptance gate

Every supported degraded path has a deterministic state and retry bound, without implying stopped execution when evidence is missing.
