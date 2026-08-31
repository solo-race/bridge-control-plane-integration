# Stage 3A — Authoritative RESULT.json inspection

Status: Implemented

## Goal

Establish a single-snapshot, read-only inspection contract for the authoritative Delegation v3 `RESULT.json` before any runner terminal-state mutation is allowed.

## Preconditions

Stage 2 is complete. The caller has an approved repository root and an already loaded Delegation v3 run whose `result_json_path` has been validated by `DelegationRunStore`.

## Implementation scope

Create `src/runner/result-finalizer.ts` with a bounded inspection API that reads only the run-bound `result_json_path`. The caller must not be able to supply an alternate result path, arbitrary root, cwd, or raw result text. Use the existing safe run-artifact boundary and reuse `parseDelegationResultV3WithWarnings`; do not define another RESULT schema or a second compatibility normalizer.

The inspection result must distinguish at least `missing`, `valid`, and `invalid` without exposing raw parser dumps or file contents. Unexpected filesystem failures remain errors rather than being normalized into missing evidence.

After schema and repo/run identity validation, bind reported acceptance evidence to the manifest task. A `completed` RESULT must report exactly the expected TAC set, exactly the expected PAC set when product alignment exists, no PAC entries for technical-only work, and `passed` for every reported criterion. A `blocked` RESULT may report partial known criterion evidence, but may not invent TAC/PAC ids outside the task contract. Existing v3 schema rules remain authoritative for blocker/scope-extension semantics and connected-change coverage within the RESULT itself.

## Tests

Cover valid technical and product completion, missing artifact, malformed JSON, repo/run identity mismatch, completed missing/extra/failed/unverified criteria, technical-only PAC injection, valid blocked partial evidence, blocked unknown criterion ids, parser compatibility warnings, and proof that inspection does not mutate runner status/events/lock or task artifacts.

## Acceptance gate

One authoritative RESULT snapshot can be classified without lifecycle mutation, and a `valid` classification means the file is schema-valid, identity-bound, and acceptance-criteria aligned with the Delegation v3 task contract.

## Non-goals

No waiting or retry, no runner status/event writes, no Git inspection, no `completed`/`blocked_verification` mapping, no validation, review, staging, commit, or Stage 4 restart semantics.
