# Stage 8B — Disposable live-smoke harness

Status: Implemented

## Goal

Implement an opt-in end-to-end test with bounded work and reviewable evidence.

## Preconditions

Stage 8A is complete. Inherit the [Stage 8 boundaries](codex-control-plane-adapter-08-docs-live-smoke-autostart.md).

## Implementation steps

1. Create a disposable Git repository with a known baseline and one trivial bounded edit. Register only that root for the smoke and create a genuine queued v3 task with RESULT and acceptance requirements.

2. Drive runner → upstream client → worker → Codex app-server; then inspect `repo_agent_runs` and invoke `repo_codex_review`. Do not equate deterministic review with qualitative attestation or auto-commit/push.

3. Set a finite smoke deadline using Stage 7 cleanup/cancel behavior. Report missing runtime/authentication as not run, distinct from a passing smoke.

4. Retain a bounded local evidence record linking actual repo/run identity, tested runtime versions, lifecycle outcome, RESULT and review references. Keep raw provider logs/secrets out. On failure preserve diagnostic evidence and any possible-live-operation binding; remove only harness-owned disposable resources after execution is confirmed stopped.

## Tests and evidence

Test harness setup/cleanup and missing prerequisites without live Codex; keep the real run out of ordinary CI unless explicitly enabled.

## Acceptance gate

The harness exercises the real supported path and produces inspectable evidence or an explicit failure, with no impact on ordinary repositories.
