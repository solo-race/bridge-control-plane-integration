# Stage 5 — Pending interaction bridge

Status: Planned

## Goal

Route Codex approvals and user-input requests back through the existing GPT Repo Delegation interaction protocol so ChatGPT can answer a running Codex task without a copied prompt or a second control channel.

## Preconditions

Stages 1–4 are complete. `DelegationInteractionStore`, `repo_agent_runs`, and `repo_write_agent_reply` remain the public interaction boundary.

## Implementation scope

When upstream operation status indicates approval or user input is pending, call `codex_list_pending_interactions`, select only interactions bound to the current upstream operation/thread/turn, sanitize and normalize them into the existing `AgentTurnQuestionSchema`, write the question artifact, and mark runner status `awaiting_input`.

Persist the upstream interaction binding privately in `runner.control-plane.json`; never expose raw provider/thread metadata to ChatGPT. On later scans, detect the exact reply artifact written by `repo_write_agent_reply`, verify turn index and question hash, translate answers to `codex_answer_pending_interaction`, then record consumption and return the run to `running`.

Do not auto-approve risky requests. Unsupported or ambiguous upstream interactions must fail closed or remain awaiting input with a bounded diagnostic rather than inventing an answer.

## Tests

Cover one question, multiple bounded questions, options, stale reply rejection, duplicate reply consumption, upstream interaction disappearance, approval request, user-input request, malformed interaction payload, and daemon restart while awaiting input.

## Acceptance gate

A fake Codex run can transition `running → awaiting_input → running → completed` using only existing GPT Repo public tools on the Chat side; no new public “talk to Codex” tool is required.

## Non-goals

No automatic approval policy changes, no prompt steering outside the pending-interaction contract, and no general Codex chat interface.
