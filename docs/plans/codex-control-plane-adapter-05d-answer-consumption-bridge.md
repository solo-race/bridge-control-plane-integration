# Stage 5D — Answer consumption bridge

Status: Implemented

## Goal

Deliver a validated durable reply to its exact upstream interaction and reconcile uncertain delivery without duplicate execution.

## Preconditions

Stage 5C is complete. `repo_write_agent_reply` remains the only public answer entrypoint.

## Implementation steps

1. Read the validated reply and question through the existing store. Reuse its repo/run/local-round and question-SHA binding and answer-set validation; join the private projection mapping to recover upstream question ids. Do not expect raw interaction identity or a new reply id in the public schema.
2. Check that the current supported user-input interaction matches the private binding and remains pending under the owned run lease. Reject approval/permission/secret and stale targets before delivery. Persist bounded answer-delivery intent before calling `codex_answer_pending_interaction`; avoid copying answer text into control metadata.
3. Verify the upstream answer API's actual duplicate-delivery and acknowledgement contract using local upstream types and a fake-client contract test. Do not assume task-submit `client_request_id` idempotency also applies to answers. After a lost acknowledgement, reconcile the exact interaction/operation; retry only when that contract proves retry safe. Otherwise retain an unresolved delivery diagnostic and require operator resolution, with no replacement turn.
4. Persist consumption and session/status/events only after authoritative evidence establishes consumption. An empty pending list alone is not acknowledgement. If the operation is already terminal, finalize it directly; if a new question is pending, project the next round; return to `running` only for confirmed resumed execution.
5. On restart reconcile delivery intent, acknowledgement, and local consumed marker. A lease loss prevents further answer writes. Use the existing immutable reply path/round and question SHA as local identity.

## Tests

Cover valid answer mapping, stale reply, unsupported type, duplicate scans, lost ACK, retry-safe versus uncertain delivery, lease loss, immediate next question/completion, and crashes before/after each durable consumption write.

## Acceptance gate

One immutable reply targets only its bound interaction. Proven retries converge; ambiguous delivery never creates a second answer or turn. The acceptance claim is constrained by the verified upstream API contract.

## Non-goals

No generated answers, automatic approvals, arbitrary Codex messaging, or assumed exactly-once transport.
