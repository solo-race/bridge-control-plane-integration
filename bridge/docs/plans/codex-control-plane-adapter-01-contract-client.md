# Stage 1 — Adapter contract and MCP client

Status: Implemented

The TypeScript adapter under `src/runner/` connects to the configured control
plane over MCP stdio in client mode. It checks health and repository readiness,
submits a durable operation pointing to the run's `PROMPT.md`, and polls by ID.

Bridge owns scope, artifacts and review. The control plane owns execution.
Neither the Python implementation nor process controls enter public MCP tools.
