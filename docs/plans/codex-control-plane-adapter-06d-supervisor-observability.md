# Stage 6D — Per-repository supervisor evidence

Status: Implemented

## Goal

Make daemon liveness and readiness observable through the existing public tools.

## Preconditions

Stage 6C is complete. Inherit the [Stage 6 boundaries](codex-control-plane-adapter-06-multi-repo-daemon.md).

## Implementation steps

1. Reuse `DelegationSupervisorStore` and its revision semantics. Publish one bounded state per configured repo, consistent with its current `repo_id` and single `active_run_id`; do not pretend the artifact is a global multi-run record.

2. Define heartbeat, readiness, last scan/claim, active run and warnings for idle, waiting-input, degraded, and stopping states. Distinguish a live daemon from a healthy upstream worker.

3. Specify one publisher per deployment/repo and prevent a second daemon instance from overwriting a live publisher's state; reuse an existing ownership primitive where suitable. Keep supervisor ownership separate from per-run execution leases.

4. Expose no raw upstream ids, prompts, replies, environment values, or worker logs. Update public presentation only where the existing schema cannot represent shipped semantics.

## Tests and evidence

Test revision/heartbeat behavior, duplicate publisher, stale supervisor state, per-repo error isolation, and public `repo_agent_runs` output.

## Acceptance gate

The public view truthfully distinguishes liveness, readiness and run waiting without mixing repositories or leaking private control metadata.
