# Stage 6 — Multi-repository runner daemon

Status: Implemented

The local daemon scans configured repositories in rotating order, prioritizes
recovery and publishes per-repository supervisor state. Stopping the daemon
releases its leases without cancelling upstream operations. The worker runs
independently and controls execution. [Stage 9](codex-control-plane-adapter-09-resource-keys-concurrency.md)
defines the admission limit.
