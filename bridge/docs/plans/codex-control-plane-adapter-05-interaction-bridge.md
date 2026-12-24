# Stage 5 — Pending interaction bridge

Status: Implemented

The runner checks operation, thread and turn identity before publishing a
pending question through `repo_agent_runs`. A run in `awaiting_input` retains
its binding across restarts. Only a matching `repo_write_agent_reply` answer
can advance it. Free-text replies cannot grant permissions or approvals.
