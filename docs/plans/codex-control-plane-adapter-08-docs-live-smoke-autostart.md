# Stage 8 — Documentation, live smoke, and Windows operation

Status: Planned

## Goal

Make the completed adapter and consumer usable and supportable on the target Windows environment without turning canonical product documentation into an implementation log.

## Implementation scope

Update canonical docs only where behavior has become true: setup for the external control-plane client and separately operated central worker; security boundary between ChatGPT, GPT Repo MCP, the local runner, upstream control plane, Codex, and repository roots; Delegation artifact lifecycle for queued execution; troubleshooting for worker/client health. Keep detailed historical decisions in the stage plans rather than README or architecture prose.

Add a live-smoke harness or documented script that uses a disposable Git repository and exercises the real path: create a queued Delegation v3 task → runner consumer → upstream client → central worker → Codex app-server → trivial bounded edit → strict RESULT.json → `repo_agent_runs` completion → `repo_codex_review`. Keep this out of ordinary unit CI unless the environment explicitly opts in.

Define a Windows startup approach for the two long-running processes. Prefer a simple, inspectable Task Scheduler or equivalent local startup recipe. The GPT Repo runner must not own or silently restart the upstream central worker; health checking and operator guidance remain separate.

## Tests and evidence

Run the repository's ordinary test, typecheck, lint, and build gates plus at least one recorded local live smoke against a disposable repository. Verify restart behavior of both client and worker processes and confirm no secret/provider configuration is copied into GPT Repo artifacts.

## Acceptance gate

A fresh Windows operator can install and configure the upstream control plane, start its worker and `gpt-repo-runner`, run one end-to-end delegated task, inspect its lifecycle through GPT Repo tools, and recover from a stopped process using documented steps.

## Non-goals

No hosted runner, automatic software updater, or upstream fork maintenance process.
