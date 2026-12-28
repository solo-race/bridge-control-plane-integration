import type { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

export type SessionReservation = {
  commit(sessionId: string, transport: StreamableHTTPServerTransport): void;
  release(): void;
};

type SessionEntry = {
  transport: StreamableHTTPServerTransport;
  lastAccessedAt: number;
};

export class TransportSessionStore {
  private readonly sessions = new Map<string, SessionEntry>();
  private reservations = 0;

  constructor(private readonly options: { maxSessions: number; idleTtlMs: number }) {}

  async reserve(): Promise<SessionReservation | undefined> {
    await this.sweepExpired();
    if (this.sessions.size + this.reservations >= this.options.maxSessions) {
      return undefined;
    }
    this.reservations += 1;
    let active = true;
    const release = (): void => {
      if (!active) return;
      active = false;
      this.reservations -= 1;
    };
    return {
      commit: (sessionId, transport) => {
        if (!active) {
          throw new Error("Session reservation is no longer active.");
        }
        release();
        this.sessions.set(sessionId, { transport, lastAccessedAt: Date.now() });
      },
      release
    };
  }

  get(sessionId: string): StreamableHTTPServerTransport | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry) return undefined;
    entry.lastAccessedAt = Date.now();
    return entry.transport;
  }

  remove(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  async sweepExpired(): Promise<void> {
    const deadline = Date.now() - this.options.idleTtlMs;
    const expired: StreamableHTTPServerTransport[] = [];
    for (const [sessionId, entry] of this.sessions) {
      if (entry.lastAccessedAt <= deadline) {
        this.sessions.delete(sessionId);
        expired.push(entry.transport);
      }
    }
    await closeTransports(expired);
  }

  async close(sessionId: string): Promise<void> {
    const entry = this.sessions.get(sessionId);
    if (!entry) return;
    this.sessions.delete(sessionId);
    await entry.transport.close();
  }

  async closeAll(): Promise<void> {
    const transports = Array.from(this.sessions.values(), (entry) => entry.transport);
    this.sessions.clear();
    this.reservations = 0;
    await closeTransports(transports);
  }
}

async function closeTransports(transports: StreamableHTTPServerTransport[]): Promise<void> {
  const results = await Promise.allSettled(transports.map((transport) => transport.close()));
  const failures = results.filter((result) => result.status === "rejected").length;
  if (failures) console.error(`Failed to close ${failures} MCP session transport(s).`);
}
