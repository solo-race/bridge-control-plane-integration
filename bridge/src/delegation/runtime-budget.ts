export type DelegationRuntimeBudget = {
  requested_max_runtime_ms: number | null;
  effective_max_runtime_ms: number | null;
  active_runtime_ms: number;
  remaining_runtime_ms: number | null;
};

export function describeAgentRuntimeBudget(
  requestedMaxRuntimeMs: number | undefined,
  activeRuntimeMs: number,
  persistedMaxRuntimeMs?: number
): DelegationRuntimeBudget {
  const effectiveMaxRuntimeMs = requestedMaxRuntimeMs === undefined || persistedMaxRuntimeMs === undefined
    ? requestedMaxRuntimeMs ?? persistedMaxRuntimeMs ?? null
    : Math.min(requestedMaxRuntimeMs, persistedMaxRuntimeMs);
  const normalizedActiveRuntimeMs = Math.max(0, Math.trunc(activeRuntimeMs));
  return {
    requested_max_runtime_ms: requestedMaxRuntimeMs ?? null,
    effective_max_runtime_ms: effectiveMaxRuntimeMs,
    active_runtime_ms: normalizedActiveRuntimeMs,
    remaining_runtime_ms: effectiveMaxRuntimeMs === null
      ? null
      : Math.max(0, effectiveMaxRuntimeMs - normalizedActiveRuntimeMs)
  };
}
