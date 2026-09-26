# Stage 9C — Resource-key derivation and submission binding

Status: Planned

## Goal

Send only keys justified by scope, lock semantics and evidence isolation.

## Preconditions

Stage 9B is complete. Inherit the [Stage 9 boundaries](codex-control-plane-adapter-09-resource-keys-concurrency.md).

## Implementation steps

1. Implement the deterministic mapper for the eligible inputs proved in 9A/9B. Reuse path utilities and conservative upstream broad defaults; do not introduce a general glob theorem prover.

2. Add only the verified upstream submit field/schema to the adapter. Persist the exact selected scheduling metadata with the original request intent before submission, so restart retries cannot reuse one request id with changed keys.

3. Reject or diagnose changed scope/configuration during reconciliation rather than regenerating narrower keys for an already bound operation. Expose bounded key/fallback diagnostics without raw provider identifiers.

4. Keep the broad fallback in every path where trusted scope, upstream conflict support or evidence isolation is missing. Resource keys never alter task authorization.

## Tests and evidence

Test stable derivation, fallback, adapter payload shape, lost submit ACK with unchanged keys and restart after configuration/scope drift.

## Acceptance gate

Identical logical submissions preserve identical scheduling metadata; unsupported scope remains broadly locked.
