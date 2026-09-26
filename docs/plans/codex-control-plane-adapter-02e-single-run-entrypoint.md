# Stage 2E — Minimal single-run entrypoint

Status: Implemented

## Goal

Expose the completed Stage 2A–2D flow through a small local runner entrypoint so a developer can explicitly select one approved repository and one Delegation run without turning the runner into a daemon or general command launcher.

## Preconditions

Stages 2A–2D are complete and their selection, claim, submission, and polling boundaries are individually tested.

## Implementation scope

Add a minimal local runner entry path under `src/runner/` that accepts only the bounded configuration needed to identify one `repo_id`, one `run_id`, and the configured Codex control-plane client endpoint or executable required by the Stage 1 adapter. Load repository approval through the existing GPT Repo configuration/`RootRegistry`; do not accept caller-provided arbitrary roots, cwd values, shell commands, unrestricted argument arrays, or arbitrary environment maps.

The entrypoint composes the existing Stage 2 consumer flow rather than reimplementing selection or policy checks. It owns clean adapter shutdown and a bounded process exit outcome suitable for local operation. It must not scan repositories, discover work automatically, manage the external control-plane worker, stage changes, commit, push, or expose a new public MCP execution tool.

## Tests

Add a fake-control-plane end-to-end Stage 2 test covering an eligible queued run from explicit entry selection through claim, submission, polling, and bounded terminal observation. Include representative invalid-selection and upstream-failure cases and prove that public MCP contracts remain unchanged.

## Acceptance gate

A developer can invoke one local runner process for one explicit approved `repo_id` and `run_id` and exercise the complete Stage 2 flow against a fake control plane. The implementation remains a single-run development boundary that can later be hardened by Stages 3–7 and generalized into the Stage 6 daemon.

## Non-goals

No repository scanning, auto-start, service installation, worker supervision, restart recovery guarantee, result verification, interaction round trip, validation, commit, OpenCode runner, or concurrency support.
