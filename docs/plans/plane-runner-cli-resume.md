# Plane Runner — Ubuntu CLI and session continuity

Status: Static implementation recorded on this branch; automated and live acceptance pending.

Base: main 43c9232. Dot's access to the existing Ubuntu MCP bridge is already verified by the operator and is not part of this work.

## Scope and acceptance

1. Extend Stage 8D with an explicit Ubuntu systemd user-service recipe. Keep worker and runner independent, reuse the existing config/runtime environment, provide `plane start/stop/status/logs/enable/disable`, and make installation separate from enable/start. Test unit rendering, paths with spaces, failure propagation, real startup, repeated start, stop and runner-only restart. Do not claim Windows 8D/8E closure.
2. Add explicit session continuation for queued Codex app-server Delegation v3 tasks. Use a repo-local prior run ID, resolve its authoritative completed operation and thread, and submit a new operation with `send_message` / `continue_thread`. Preserve task authorization, baseline, review, immutable prior runs, client-request idempotency, restart recovery and explicit error reporting. Default tasks continue to create new threads. No automatic resurrection of an interrupted turn.
3. Run targeted and regression tests, typecheck, lint and build. On Ubuntu, prove a completed task, a worker/runner restart with the same runtime paths, then a new task on the same thread with a different run/operation ID. Verify the new task follows its own prompt and scope. Missing or invalid source must not fall back to a new thread.

No changes to Dot, public shell/process-management tools, upstream runtime, concurrent scheduling, auto-commit or push.

Additional usability acceptance: new threads get an explicit readable name at
creation; the name is persisted across retries and exposed by `repo_agent_runs`
without exposing private upstream identities. A resumed run retains the source
thread name. Verify the name appears in the real local `codex resume` picker.
