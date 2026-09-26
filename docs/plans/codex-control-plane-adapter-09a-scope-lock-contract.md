# Stage 9A — Effective scope and upstream lock contract

Status: Planned

## Goal

Prove the inputs and conflict semantics before deriving narrow keys.

## Preconditions

Stages 1–8 are stable in real use. Same-operation recovery, interaction handling, timeout/cancel and real review must already pass. Inherit the [Stage 9 boundaries](codex-control-plane-adapter-09-resource-keys-concurrency.md).

## Implementation steps

1. Trace effective Delegation authorization, preservation/exclusion rules and existing normalized path inputs. Do not derive enforceable narrow keys from free-text intent or an agent-proposed scope. Identify the exact trusted inputs available; otherwise select broad locking.

2. Inspect local upstream submit types and worker lock matching. Verify whether keys conflict by equality, hierarchy or a special broad-lock rule; arbitrary distinct broad/narrow strings do not necessarily conflict.

3. Specify deterministic repository identity and supported Windows path normalization, file/directory overlap, rename source/destination and broad operations. Ambiguous globs, migrations, generated cross-cutting outputs or absent trusted scope fall back to the project broad lock.

4. Verify broad-vs-narrow conflict with a contract test. If the external runtime cannot express it, keep broad locking and report that limitation rather than introducing a GPT Repo lock scheduler or patching upstream.

## Tests and evidence

Test exact file overlap, directory/child paths, equivalent supported Windows paths, ambiguous scope and broad-vs-narrow conflict.

## Acceptance gate

A documented, tested contract identifies which inputs can safely yield keys and when narrowing is impossible.
