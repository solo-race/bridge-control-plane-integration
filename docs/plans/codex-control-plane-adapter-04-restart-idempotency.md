# Stage 4 — Restart recovery and idempotency

Status: Planned

## Goal

Make consumer crashes, process restarts, MCP reconnects, and ambiguous submit acknowledgements safe: the same Delegation v3 run must not create a second Codex turn.

## Implementation scope

Implement the filesystem runner lease around the existing `AgentRunnerLockSchema`, preferably as `src/delegation/runner-lock-store.ts`, because the lock is a Delegation control artifact rather than general runtime state. Use exclusive creation, bounded lease refresh, owner identity, lease token, PID/hostname metadata, and stale replacement through the already reserved `runner.lock.json.replace` path. Never steal a live lease.

Create `src/delegation/control-plane-state-store.ts` for a private `.chatgpt/codex-runs/<run_id>/runner.control-plane.json` binding. Persist only control metadata required to resume polling: provider, stable client request id, upstream operation id, optional project/thread/turn/pending-interaction identifiers, external status, and timestamps. Do not persist prompts, model output, environment dumps, credentials, or raw logs. Add this artifact to the internal Delegation control-artifact exclusions.

On restart, first load the binding. If the operation id is absent or submit outcome was ambiguous, resubmit with the identical `client_request_id`; rely on the upstream control plane's idempotency contract to return or recover the existing operation rather than minting a second one.

## Tests

Inject process failure before submit, after submit but before local binding write, after binding write, and during polling. Verify duplicate consumers cannot both own the run, stale leases can be replaced only after the configured threshold, and all retry paths preserve the same client request id.

## Acceptance gate

Repeated start/stop cycles and simulated lost ACKs result in one logical upstream operation per GPT Repo run. Private control artifacts remain inaccessible through generic repository-read workflows and excluded from Git-oriented review evidence.

## Non-goals

No multi-repo daemon scan yet, no interaction round-trip, and no attempt to repair or mutate the upstream SQLite database directly.
