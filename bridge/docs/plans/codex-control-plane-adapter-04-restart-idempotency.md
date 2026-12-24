# Stage 4 — Restart recovery and idempotency

Status: Implemented

Recover an interrupted run only under a valid lease. Reconcile the durable
operation binding and stable request ID before retrying an uncertain submission.
Resume polling, interaction handling or verification without creating another
turn. Never steal a live lease, replay a terminal run or rewrite its decision.
