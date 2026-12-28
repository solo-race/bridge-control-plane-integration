import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { afterEach, describe, expect, test, vi } from "vitest";
import { TransportSessionStore } from "../src/runtime/transport-session-store.js";

function testTransport() {
  const transport = new StreamableHTTPServerTransport();
  vi.spyOn(transport, "close");
  return transport;
}

afterEach(() => { vi.restoreAllMocks(); });

describe("TransportSessionStore", () => {
  test("bounds committed sessions and outstanding reservations", async () => {
    const store = new TransportSessionStore({ maxSessions: 2, idleTtlMs: 60_000 });
    const first = await store.reserve();
    const second = await store.reserve();

    expect(first).toBeDefined();
    expect(second).toBeDefined();
    expect(await store.reserve()).toBeUndefined();

    first?.commit("__proto__", testTransport());
    second?.commit("second", testTransport());
    expect(await store.reserve()).toBeUndefined();
    expect(store.get("second")).toBeDefined();
    expect(store.get("__proto__")).toBeInstanceOf(StreamableHTTPServerTransport);
  });

  test("releasing a reservation returns its capacity", async () => {
    const store = new TransportSessionStore({ maxSessions: 1, idleTtlMs: 60_000 });
    const reservation = await store.reserve();
    reservation?.release();

    expect(await store.reserve()).toBeDefined();
  });

  test("expires idle sessions and closes their transports", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000);
    const store = new TransportSessionStore({ maxSessions: 2, idleTtlMs: 100 });
    const idle = testTransport();
    const active = testTransport();
    (await store.reserve())?.commit("idle", idle);
    (await store.reserve())?.commit("active", active);

    now.mockReturnValue(1_080);
    expect(store.get("active")).toBe(active);
    now.mockReturnValue(1_150);
    await store.sweepExpired();

    expect(store.get("idle")).toBeUndefined();
    expect(store.get("active")).toBe(active);
    expect(idle.close).toHaveBeenCalledTimes(1);
    expect(active.close).toHaveBeenCalledTimes(0);
  });

  test("close removes one session and closes its transport exactly once", async () => {
    const store = new TransportSessionStore({ maxSessions: 1, idleTtlMs: 60_000 });
    const transport = testTransport();
    (await store.reserve())?.commit("session", transport);

    await store.close("session");
    await store.close("session");
    expect(store.get("session")).toBeUndefined();
    expect(transport.close).toHaveBeenCalledTimes(1);
  });

  test("closeAll releases every transport during shutdown", async () => {
    const store = new TransportSessionStore({ maxSessions: 2, idleTtlMs: 60_000 });
    const first = testTransport();
    const second = testTransport();
    (await store.reserve())?.commit("first", first);
    (await store.reserve())?.commit("second", second);

    await store.closeAll();
    expect(store.get("first")).toBeUndefined();
    expect(store.get("second")).toBeUndefined();
    expect(first.close).toHaveBeenCalledTimes(1);
    expect(second.close).toHaveBeenCalledTimes(1);
  });

  test("continues shutdown after a failed close without logging sensitive errors", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new TransportSessionStore({ maxSessions: 2, idleTtlMs: 60_000 });
    const first = testTransport();
    const second = testTransport();
    vi.mocked(first.close).mockRejectedValue(new Error("private details"));
    (await store.reserve())?.commit("first", first);
    (await store.reserve())?.commit("second", second);

    await store.closeAll();
    expect(second.close).toHaveBeenCalledTimes(1);
    expect(log.mock.calls).toEqual([["Failed to close 1 MCP session transport(s)."]]);
  });
});
