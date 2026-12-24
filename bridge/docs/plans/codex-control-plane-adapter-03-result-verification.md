# Stage 3 — Result verification and terminal state

Status: Implemented

The runner waits a bounded time for the run's `RESULT.json`, then checks its
schema, identity, acceptance claims and Git evidence against the manifest
baseline. It never substitutes chat output. Missing or inconsistent evidence
blocks verification. `repo_codex_review` remains the final review boundary.
