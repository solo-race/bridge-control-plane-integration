# Stage 6 — Multi-repository runner daemon

Status: Planned

## Goal

Turn the proven single-run consumer into a long-running `gpt-repo-runner` process that discovers eligible queued runs across approved repositories while preserving per-run claims, repository policy, and the upstream control plane's own scheduling authority.

## Implementation scope

Add `src/runner/runner-config.ts` and complete `src/runner/main.ts`. Extend project configuration with an optional, schema-validated `delegation_runner` section. Accept only explicit fields such as enabled/provider/executable path, shared runtime references when required, scan/poll intervals, and stale thresholds. Do not accept arbitrary command arrays, arbitrary environment dictionaries, or shell fragments. Require the control-plane executable to be an absolute path and force MCP client execution mode in code.

The daemon scans approved repo roots through existing repository configuration and `DelegationRunStore`, selecting only non-terminal v3 queued runs whose requested runner is supported by this deployment. Initially support only `codex_app_server`; preserve other public enum values for protocol compatibility but mark them `blocked_policy` in this deployment rather than silently rerouting them.

Reuse `DelegationSupervisorStore` to publish bounded heartbeat, readiness, active run, last scan, last claimed run, and warnings. Let the upstream central worker own queue slots, app-server concurrency, and write resource locks; do not build a second scheduler in GPT Repo MCP.

## Tests

Cover multiple repos, no-work scans, unsupported runners, supervisor heartbeat/revision behavior, degraded upstream health, clean shutdown, and recovery from one repo containing malformed run artifacts without stopping safe repos.

## Acceptance gate

Starting `gpt-repo-runner` is sufficient to discover and progress eligible queued runs across configured repositories, while `repo_agent_runs` exposes bounded supervisor liveness and run state.

## Non-goals

No parallel resource-key optimization, no OpenCode implementation runner, no automatic worker startup, and no service installer yet.
