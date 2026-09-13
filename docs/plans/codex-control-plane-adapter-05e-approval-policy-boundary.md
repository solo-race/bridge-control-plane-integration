# Stage 5E — Approval policy boundary

Status: Implemented

## Goal

Define safe handling for approval-type interactions without allowing the interaction bridge to silently expand authorization policy.

## Preconditions

Stages 5A–5D define the general interaction lifecycle.

## Architectural boundary

Delegation authorization remains authoritative. Pending interaction handling cannot grant permissions beyond the original task scope.

## Implementation scope

Classify upstream interaction types:

- supported user-input requests
- approval requests requiring explicit policy handling
- unsupported or ambiguous requests

Approval requests must fail closed or remain awaiting input with bounded diagnostics. No implicit approval behavior is introduced.

The supported-type restriction must already be present in 5B and 5D; this slice verifies and completes the policy diagnostics. Approval classification must occur before question publication and answer consumption. Only explicitly supported user-input interaction types may reach the answer submission path.

## Tests

Cover approval request detection, unsupported interaction handling, ambiguous payloads, preservation of authorization boundaries, secret-input rejection, and attempts to approve through free-text replies. Projection crash recovery is tested in 5B/5C.

## Acceptance gate

No pending interaction can cause unauthorized execution or hidden approval behavior.

## Non-goals

No automatic approval system, no policy bypass, no permission expansion.
