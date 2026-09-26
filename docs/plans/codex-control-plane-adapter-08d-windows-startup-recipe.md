# Stage 8D — Inspectable Windows startup recipe

Status: Planned

## Goal

Provide explicit start/stop operation for the two independent processes.

## Preconditions

Stage 8C is complete. Inherit the [Stage 8 boundaries](codex-control-plane-adapter-08-docs-live-smoke-autostart.md).

## Implementation steps

1. Provide a simple Task Scheduler or equivalent local recipe for separate runner and worker tasks, with absolute executable/config paths, working directories, intended user identity and existing credential access.

2. Specify no-duplicate-instance behavior, bounded restart-on-failure settings, log location/retention, exit-code diagnostics and independent health checks. Startup ordering must tolerate a temporarily unavailable worker through Stage 7.

3. Document enable/disable, stop, removal and configuration-update steps. Stopping the runner preserves task bindings; stopping the worker is a separate operator action. No task installation or enablement as an implicit consequence of build or runner startup.

4. Verify quoting for paths containing spaces and run in the target noninteractive task context. A manually launched foreground smoke alone does not validate Task Scheduler operation.

## Tests and evidence

Validate start, restart, duplicate launch prevention, stop/disable/remove and health diagnosis on Windows.

## Acceptance gate

An operator can inspect and independently manage both startup tasks; neither process silently owns the other.
