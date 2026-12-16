# Stage 6E — Daemon integration and closure

Status: Implemented

## Goal

Prove the long-running entrypoint across multiple repositories.

## Preconditions

Stage 6D is complete. Inherit the [Stage 6 boundaries](codex-control-plane-adapter-06-multi-repo-daemon.md).

## Implementation steps

1. Build a fake-upstream integration harness with two approved repositories, queued and recovering runs, user reply artifacts, and a malformed run. Exercise fair scanning, serial admission, upstream outage and restart.

2. Prove the existing public tool surface still supports queue inspection/replies and final review while all execution remains in the separate local process.

3. Run relevant runner, interaction, policy and supervisor tests plus repository typecheck, lint and build gates. Update canonical setup/configuration docs only for behavior that now ships.

4. Mark 6A–6E and the parent implemented only after the gate passes; leave Stage 7 and later planned.

## Tests and evidence

Include lifecycle completion, no duplicate operations, no worker startup, no auto-commit/push, and clean shutdown/recovery.

## Acceptance gate

Starting the configured daemon progresses approved runs across repositories and reports bounded truthful supervisor state.
