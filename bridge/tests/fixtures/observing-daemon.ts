import { DelegationRunnerDaemon } from "../../src/runner/runner-daemon.js";

/**
 * A refused publication cannot be observed on disk. Keep the white-box
 * access in tests and use the daemon's actual per-repository status logic.
 */
export class ObservingDaemon extends DelegationRunnerDaemon {
  snapshot() {
    const activeRuns = [...this["admitted"].values()].map(({ repoId, runId, parked }) => ({ repoId, runId, parked }));
    const upstream = [...this["upstream"]];
    const degraded = upstream.find(([, state]) => state === "degraded")?.[0];
    const heartbeat = this["lastHeartbeatAtMs"];
    const published = [...this["repoWarnings"].values()].flat();
    return {
      status: this["statusFor"](degraded ?? activeRuns[0]?.repoId ?? this["options"].startup.settings.repoIds[0]),
      admission: !activeRuns.length ? "idle" : activeRuns.every((run) => run.parked) ? "parked" : "active",
      activeRunId: activeRuns[0]?.runId ?? null,
      activeRuns,
      lastScanAt: this["lastPass"]?.scannedAt ?? null,
      lastHeartbeatAt: heartbeat === null ? null : new Date(heartbeat).toISOString(),
      upstreamStatus: degraded ? "degraded" : upstream.length ? "healthy" : "unknown",
      warnings: [...new Set([...this["warnings"], ...published])].slice(0, 20)
    };
  }
}
