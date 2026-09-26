# Stage 8C — Live execution and restart evidence

Status: Implemented

Live evidence: [Stage 8C live evidence — 2026-09-19](codex-control-plane-adapter-08c-live-evidence-2026-09-19.md)

## Goal

Validate the real external integration before declaring support.

## Preconditions

Stage 8B is complete. Inherit the [Stage 8 boundaries](codex-control-plane-adapter-08-docs-live-smoke-autostart.md).

## Implementation steps

1. Run the 8B harness on the target Windows environment and inspect RESULT, Git verification, lifecycle completion and deterministic review for the same run.

2. Exercise runner/client stop and restart, and separately an operator-controlled worker stop/restart. Confirm recovery of the same operation, correct degraded diagnostics and preserved terminal decisions. Use additional disposable runs where needed.

3. Inspect retained public artifacts for unintended provider/secret configuration. Record compact actual outcomes and evidence references locally; keep transient run logs out of canonical documentation.

4. Fix adapter contract mismatches within established authority boundaries and rerun affected checks. Do not patch or vendor upstream; an unsupported upstream contract leaves the gate pending.

## Tests and evidence

Require at least one successful real completion/review and demonstrated client/worker restart outcomes.

## Acceptance gate

Live evidence proves the documented path. A skipped smoke or fake-only result cannot mark Stage 8 implemented.
