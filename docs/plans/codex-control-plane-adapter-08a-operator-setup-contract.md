# Stage 8A — Operator setup and prerequisites

Status: Implemented

## Goal

Define the smallest reproducible external setup.

## Preconditions

Stages 1–7 have passed their gates. This stage validates actual runtime integration; missing external prerequisites leave live acceptance unproven. Inherit the [Stage 8 boundaries](codex-control-plane-adapter-08-docs-live-smoke-autostart.md).

## Implementation steps

1. Use the installed upstream package's local documentation/types to identify the supported executable, MCP client mode, separately run worker, shared runtime location, authentication prerequisites and health checks. Record actually tested dependency references; do not invent versions.

2. Specify runner build/entrypoint, approved disposable repo registration, Delegation policy, absolute configuration location and process working directory. Keep provider credentials in their existing upstream configuration boundary.

3. Prepare canonical setup/troubleshooting changes against shipped Stage 6/7 behavior. Keep implementation history in plans and mark unverified live steps pending until 8C.

## Tests and evidence

Check setup examples against configuration/CLI schemas and missing-dependency diagnostics.

## Acceptance gate

An operator has explicit prerequisites and independent runner/worker start commands without a hidden supervisor dependency.
