# Stage 5F — End-to-end lifecycle validation

Status: Implemented

## Goal

Validate the complete interaction lifecycle from running Codex execution through user response and resumed completion.

## Preconditions

Stages 5A–5E are complete. Observation, projection, recovery, answer consumption, and approval boundaries are individually validated.

## Architectural boundary

This phase integrates existing contracts only. It must not introduce a second scheduler, public communication channel, or alternative interaction protocol.

## Implementation scope

Validate the complete lifecycle:

`running → awaiting_input → running → completed`

using a fake Codex upstream and existing GPT Repo public interaction tools.

Include restart and duplicate-operation scenarios to prove that interaction recovery preserves Stage 4 idempotency guarantees.

Include crash-window validation for:

- after question artifact creation before awaiting-input transition
- after answer submission before upstream acknowledgement
- after acknowledgement before local lifecycle transition

## Tests

Cover one question, multiple questions, options, restart while awaiting input, answer retry, approval request, malformed payload, and completed run convergence.

Include multiple sequential interactions in one upstream turn, secret/unrepresentable input, terminal completion while waiting, and unresolved answer delivery. Run the relevant interaction, Stage 3/4 regression, public-tool, typecheck, lint, and build gates. Mark 5B–5F and the parent implemented only after passing; preserve 5A's existing status and do not claim Stage 6 completion.

## Acceptance gate

A delegated Codex task can complete a human interaction round trip through GPT Repo without copied prompts, duplicate turns, or a second control channel.

## Non-goals

No daemon implementation, no timeout redesign, no concurrent scheduler, no general Codex chat interface.
