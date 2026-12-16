# Stage 9D — Bounded multi-run consumer and recovery

Status: Planned

## Goal

Track multiple independent bindings without duplicating upstream arbitration.

## Preconditions

Stage 9C is complete. Inherit the [Stage 9 boundaries](codex-control-plane-adapter-09-resource-keys-concurrency.md).

## Implementation steps

1. Replace Stage 6 single-operation admission with a small explicit bound on outstanding consumer work for eligible isolated runs. This bounds local polling/claims; upstream still owns execution slots, queue pressure and locks.

2. Track lease, binding, poll deadline, question round, stop intent and finalization independently per repo/run. Isolate one operation's transport/verification failure; recover already bound work before admitting more.

3. Extend supervisor evidence only as needed for bounded active-run summaries, updating its writer/reader and public schema together. Preserve per-repo identity and truthful degraded state.

4. On shutdown stop admission and checkpoint each owned run. Never release upstream resources based solely on local lease expiry or a local uncertain terminal decision; preserve Stage 7 unresolved-work admission restrictions.

## Tests and evidence

Test multiple-operation restart, lease loss, independent replies/cancels, queue pressure, per-run failure and shutdown.

## Acceptance gate

Several isolated operations progress with bounded local resources, stable identities and independent evidence.
