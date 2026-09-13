# Stage 5 — Pending interaction bridge

Status: Implemented

## Goal

Route supported Codex user-input requests back through the existing GPT Repo Delegation interaction protocol so ChatGPT can answer a running Codex task without a copied prompt or a second control channel. Approval and permission requests are observed and diagnosed, but are not authorized through free-text replies in this stage.

## Preconditions

Stages 1–4 are complete. `DelegationInteractionStore`, `repo_agent_runs`, and `repo_write_agent_reply` remain the public interaction boundary.

## Implementation scope

Stage 5 is implemented through the following ordered slices:

1. [Stage 5A — Pending interaction observation contract](codex-control-plane-adapter-05a-pending-interaction-observation.md): detect upstream pending interactions and validate operation/thread/turn binding without changing runner lifecycle state.
2. [Stage 5B — Question artifact projection](codex-control-plane-adapter-05b-question-artifact-projection.md): normalize validated interactions into GPT Repo interaction artifacts and transition eligible runs into `awaiting_input`.
3. [Stage 5C — Awaiting-input recovery](codex-control-plane-adapter-05c-awaiting-input-recovery.md): restore and reconcile pending interaction state after restart without duplicating questions or losing upstream binding.
4. [Stage 5D — Answer consumption bridge](codex-control-plane-adapter-05d-answer-consumption-bridge.md): consume validated `repo_write_agent_reply` artifacts, submit answers through the upstream interaction API, and return the run to `running`.
5. [Stage 5E — Approval policy boundary](codex-control-plane-adapter-05e-approval-policy-boundary.md): keep approval handling fail-closed and define unsupported interaction behavior.
6. [Stage 5F — End-to-end lifecycle validation](codex-control-plane-adapter-05f-end-to-end-validation.md): prove `running → awaiting_input → running → completed` without introducing a second communication channel.

Persist the upstream interaction binding privately in `runner.control-plane.json`; never expose raw provider/thread metadata to ChatGPT. Do not auto-approve risky requests. Unsupported or ambiguous upstream interactions must fail closed or remain awaiting input with a bounded diagnostic rather than inventing an answer.

Each slice closes before the next. The supported-type restriction applies from 5B/5D onward; 5E verifies that boundary rather than temporarily enabling approvals. Only 5F may mark this parent plan `Implemented` after its acceptance gate passes.

## Tests

Cover one question, multiple bounded questions, options, stale reply rejection, duplicate reply consumption, upstream interaction disappearance, approval request, user-input request, malformed interaction payload, and runner restart while awaiting input.

## Acceptance gate

A fake Codex run can transition `running → awaiting_input → running → completed` using only existing GPT Repo public tools on the Chat side; no new public “talk to Codex” tool is required.

## Non-goals

No automatic approval policy changes, no prompt steering outside the pending-interaction contract, and no general Codex chat interface.
