# Stage 3C — Git evidence and terminal runner state

Status: Implemented

## Goal

Bind a Stage 3B finalization decision to repository evidence and persist the authoritative runner terminal state without creating review evidence or performing Git mutation.

## Preconditions

Stages 3A and 3B are complete. Finalization is entered only after Stage 2 has observed upstream `completed`.

## Implementation scope

Use existing `GitService`, Delegation v3 baseline metadata, and existing path-attribution logic rather than introducing a parallel Git model. `head_before` and `worktree_fingerprint_before` come from the manifest baseline. Capture current `head_after` from `GitService.status()` and `worktree_fingerprint_after` using the same worktree-fingerprint semantics used to create the baseline.

For modern v3 baselines with `initial_path_states`, reuse the existing attribution behavior represented by `correlateCodexReviewPaths` or an equivalent shared helper rather than reimplementing dirty-baseline reasoning. Treat `RESULT.json.changed_files` as claimed task changes and verify them against current repository state. Completion must be blocked when reported changes cannot be attributed to the run, when newly observed changes are unreported, when claimed changes are not observed, or when attributed changes violate effective scope/forbidden-path constraints. Preserve pre-existing dirty paths without assigning them to the run unless their path state changed from the recorded baseline.

Persist through `DelegationRunStore` only. For valid completion with valid Git evidence, write runner `completed`, `result_found=true`, terminal timestamp, baseline/current HEAD and worktree fingerprints, and task-attributed `changed_paths`; append bounded `result_detected` and `completed` evidence. A valid blocked RESULT becomes runner `failed` with `result_found=true` and bounded result-detection/failure evidence. Missing/invalid RESULT or failed Git binding becomes `blocked_verification`; it must not be mislabeled `blocked_policy`. Use existing bounded event types, with `result_detected` only when an artifact was actually detected and `adapter_event` for verification-blocked context where no dedicated verification event exists.

A status write followed by event failure remains fail-closed; do not invent rollback/recovery semantics here. Stage 4 owns restart-safe recovery.

## Tests

Cover clean valid completion, completion with no file change, newly changed paths, modified pre-existing dirty paths, unchanged pre-existing dirty paths, unreported newly observed paths, claimed-but-unobserved paths, out-of-scope/forbidden attribution, baseline HEAD drift, valid blocked RESULT, missing/invalid verification failure, terminal timestamps/revisions, bounded event semantics, and exact persistence of `head_before`, `head_after`, both worktree fingerprints, `changed_paths`, and `result_found`.

## Acceptance gate

A runner reaches `completed` only when RESULT evidence and current Git evidence are both consistent with the Delegation v3 contract. Verification failures are distinguishable as `blocked_verification`, agent-declared blocked work is distinguishable by valid RESULT evidence plus runner `failed`, and Stage 2 execution failures remain unchanged.

## Non-goals

No repository mutation, validation execution, review attestation, staging/commit, interaction bridging, restart recovery, daemon scheduling, or automatic corrective delegation.
