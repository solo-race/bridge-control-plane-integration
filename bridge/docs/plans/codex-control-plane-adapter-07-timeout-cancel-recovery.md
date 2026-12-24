# Stage 7 — Timeout, cancellation, and degraded recovery

Status: Implemented

Runtime budgets, cancel intent and retry windows persist across restarts.
The runner reconciles interrupts with upstream state: a timeout or a request
to cancel is not proof that execution stopped. Uncertain stops remain fenced
against new work. See [runner time limits](../SETUP.md#runner-time-limits).
