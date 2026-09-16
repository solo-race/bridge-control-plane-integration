# Stage 6A — Validated configuration and daemon entrypoint

Status: Implemented

## Goal

Define how the operator starts the daemon and selects approved repositories.

## Preconditions

Stage 5 has passed its full gate. Stage 4 recovery and Stage 3 verification remain authoritative. Inherit the [Stage 6 boundaries](codex-control-plane-adapter-06-multi-repo-daemon.md).

## Implementation steps

1. Add `src/runner/runner-config.ts` and `src/runner/main.ts` using the existing single-run entrypoint and client configuration contracts. Define the package executable/build entry and bounded CLI inputs.

2. Add optional schema-validated `delegation_runner` configuration at the appropriate existing project configuration boundary. Keep repository opt-in separate from process-wide client/runtime settings; explicitly resolve precedence and reject conflicting shared-runtime settings. Missing configuration disables automatic consumption.

3. Validate supported provider, absolute executable path, explicit shared runtime references, positive bounded scan/poll intervals, and compatible heartbeat/stale thresholds. Force MCP client mode in code. No arbitrary root, shell, command-array, or environment-dictionary inputs.

4. Load an explicit startup configuration snapshot; configuration changes take effect on restart in this stage. Resolve repo ids through the existing root registry and check existing Delegation policy before side effects.

## Tests and evidence

Test disabled/missing and invalid configuration, executable paths containing spaces, precedence, unknown repo/provider, and CLI/build entry loading.

## Acceptance gate

The executable can start or report a bounded configuration error; a disabled deployment creates no claims or upstream work.
