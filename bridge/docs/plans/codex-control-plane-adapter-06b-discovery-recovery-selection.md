# Stage 6B — Bounded discovery and recovery selection

Status: Implemented

## Goal

Select new work and recoverable work without losing nonterminal runs.

## Preconditions

Stage 6A is complete. Inherit the [Stage 6 boundaries](codex-control-plane-adapter-06-multi-repo-daemon.md).

## Implementation steps

1. Use approved roots and `DelegationRunStore` to enumerate bounded candidates. Include eligible v3 queued runs and recoverable claimed/running/awaiting_input runs with existing bindings; exclude manual/historical and terminal runs.

2. Distinguish unsupported queued runner requests (record `blocked_policy` under the existing lifecycle/ownership rules) from existing bound operations (preserve their identity and diagnose unsupported recovery, never reroute).

3. Define deterministic rotation across roots and bounded per-pass work so malformed artifacts or a waiting question cannot prevent inspection of safe repositories. Catch errors at the smallest affected run/repo boundary and retain only bounded diagnostics.

4. Recheck claim eligibility through the proven consumer immediately before mutation; discovery results are advisory. Existing live run leases are skipped, not stolen.

## Tests and evidence

Test no work, queued plus recoverable states, terminal exclusion, unsupported providers, malformed runs, and repeated multi-repo scans.

## Acceptance gate

Every eligible nonterminal run remains discoverable after restart, while corrupt or ineligible work cannot terminate a safe scan.
