import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  AgentRunnerLockSchema,
  type AgentRunnerLock
} from "../src/delegation/artifact-contracts.js";
import {
  RUNNER_LOCK_STALE_AFTER_MS,
  RunnerLockStore
} from "../src/delegation/runner-lock-store.js";
import { runPaths } from "../src/delegation/run-store.js";

vi.mock("node:fs/promises", { spy: true });

const REPO_ID = "fixture";
const RUN_ID = "2026-08-28T120000Z-runner-lock-store";
const INITIAL_TIME = "2026-08-28T12:00:00.000Z";
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("RunnerLockStore", () => {
  test("rejects an invalid injected clock before creating or expiring a lease", async () => {
    const fixture = await createFixture();
    const store = new RunnerLockStore(fixture.root, { now: () => new Date(NaN) });

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
    expect(() => store.isStale(makeLock({}))).toThrow(/clock/);
    expect(await store.read(REPO_ID, fixture.runId)).toBeUndefined();
  });

  test("acquires the first lease exclusively and persists a schema-valid lock", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);

    const lock = await acquire(store, fixture.runId, "owner-a");

    expect(AgentRunnerLockSchema.parse(lock)).toEqual(lock);
    expect(lock).toMatchObject({
      schema_version: 1,
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: "owner-a",
      acquired_at: INITIAL_TIME,
      updated_at: INITIAL_TIME
    });
    expect(lock).not.toHaveProperty("pid");
    expect(lock).not.toHaveProperty("hostname");
    expect(lock.lease_token).toEqual(expect.any(String));
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(lock);
  });

  test("rejects a second acquire while the existing lease is fresh", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = await acquire(store, fixture.runId, "owner-a");
    clock.advance(1_000);

    await expect(acquire(store, fixture.runId, "owner-b")).rejects.toBeDefined();
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(first);
  });

  test("refreshes only the current owner and advances updated_at", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = await acquire(store, fixture.runId, "owner-a");
    clock.advance(5_000);

    const refreshed = await store.refresh({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: first.owner_id,
      lease_token: first.lease_token
    });

    expect(refreshed).toMatchObject({
      ...first,
      acquired_at: first.acquired_at,
      updated_at: "2026-08-28T12:00:05.000Z"
    });
    expect(refreshed.updated_at).not.toBe(first.updated_at);
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(refreshed);
  });

  test.each(["unchanged", "deleted", "replaced", "expired", "marker changed"])(
    "rechecks lease and marker after a blocked refresh rename: %s", async (race) => {
      const { root, runId } = await createFixture();
      const clock = fakeClock();
      const store = createStore(root, clock);
      const first = await acquire(store, runId, "owner-a");
      clock.advance(1_000);
      const path = lockPath(root, runId);
      const marker = replacementPath(root, runId);
      const peer = makeLock({ owner_id: "owner-b" });
      vi.mocked(rename).mockImplementationOnce(async (source, destination) => {
        expect([source, destination]).toEqual([marker, path]);
        if (race === "deleted") await rm(path);
        if (race === "replaced") writeLockSync(path, peer);
        if (race === "expired") clock.advance(RUNNER_LOCK_STALE_AFTER_MS);
        if (race === "marker changed") writeLockSync(marker, peer);
        throw Object.assign(new Error("sharing violation"), { code: "EPERM", syscall: "rename" });
      });

      if (race === "unchanged") {
        await expect(store.refresh(first)).resolves.toMatchObject({ ...first, updated_at: clock.now().toISOString() });
      } else {
        await expect(store.refresh(first)).rejects.toMatchObject({ code: "RUNNER_LOCK_LOST" });
        const expected = race === "deleted" ? undefined : race === "replaced" ? peer : first;
        expect(await store.read(REPO_ID, runId)).toEqual(expected);
      }
      if (race === "marker changed") expect(JSON.parse(await readFile(marker, "utf8"))).toEqual(peer);
      else expect(await readOptional(marker)).toBeUndefined();
    }
  );

  test("propagates a persistent lease sharing conflict and releases only its own marker", async () => {
    const { root, runId } = await createFixture();
    const store = createStore(root, fakeClock());
    const owned = await acquire(store, runId, "owner-a");
    const busy = Object.assign(new Error("sharing violation"), { code: "EBUSY", syscall: "rename" });
    vi.mocked(rename).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    await expect(store.refresh(owned)).rejects.toBe(busy);
    expect(await store.read(REPO_ID, runId)).toEqual(owned);
    expect(await readOptional(replacementPath(root, runId))).toBeUndefined();
  });

  test("releases the replacement marker after a transient sharing violation on cleanup", async () => {
    const { root, runId } = await createFixture();
    const store = createStore(root, fakeClock());
    const owned = await acquire(store, runId, "owner-a");
    vi.mocked(rename).mockRejectedValueOnce(Object.assign(new Error("sharing violation"), {
      code: "EACCES", syscall: "rename"
    }));
    await store.release(owned);
    expect(await readOptional(replacementPath(root, runId))).toBeUndefined();
    await expect(acquire(store, runId, "owner-b")).resolves.toMatchObject({ owner_id: "owner-b" });
  });

  test("a completed refresh does not unlink a new contender's replacement marker", async () => {
    const { root, runId } = await createFixture();
    const clock = fakeClock();
    const store = createStore(root, clock);
    const original = await acquire(store, runId, "owner-a");
    clock.advance(1_000);
    const next = makeLock({ owner_id: "next-owner" });
    const marker = replacementPath(root, runId);
    const read = store.read.bind(store);
    vi.spyOn(store, "read").mockImplementation(async (repoId, id) => {
      const lock = await read(repoId, id);
      if (lock && lock.updated_at !== original.updated_at) writeLockSync(marker, next);
      return lock;
    });

    await store.refresh(original);
    expect(JSON.parse(await readFile(marker, "utf8"))).toEqual(next);
  });

  test("rejects refresh with a wrong token or owner and preserves the lease", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = await acquire(store, fixture.runId, "owner-a");
    clock.advance(5_000);

    await expect(store.refresh({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: first.owner_id,
      lease_token: "550e8400-e29b-41d4-a716-446655440000"
    })).rejects.toBeDefined();
    await expect(store.refresh({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: "owner-b",
      lease_token: first.lease_token
    })).rejects.toBeDefined();

    expect(await store.read(REPO_ID, fixture.runId)).toEqual(first);
  });

  test("never replaces a fresh lock based on PID or hostname metadata", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = makeLock({
      owner_id: "owner-a",
      pid: 999_999_999,
      hostname: "host-that-is-not-running"
    });
    writeLockSync(lockPath(fixture.root, fixture.runId), first);
    clock.advance(1_000);

    await expect(acquire(store, fixture.runId, "owner-b")).rejects.toBeDefined();
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(first);
  });

  test("replaces a stale lock based on its timestamp, regardless of PID or hostname", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = makeLock({
      owner_id: "owner-a",
      pid: process.pid,
      hostname: "current-host"
    });
    writeLockSync(lockPath(fixture.root, fixture.runId), first);
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);

    const replacement = await acquire(store, fixture.runId, "owner-b");

    expect(replacement.lease_token).not.toBe(first.lease_token);
    expect(replacement).toMatchObject({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: "owner-b",
      acquired_at: staleReplacementTime(),
      updated_at: staleReplacementTime()
    });
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(replacement);
  });

  test("allows exactly one winner when two contenders replace one stale lock", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const storeA = createStore(fixture.root, clock);
    const storeB = createStore(fixture.root, clock);
    await acquire(storeA, fixture.runId, "owner-original");
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);

    const outcomes = await Promise.allSettled([
      acquire(storeA, fixture.runId, "owner-a"),
      acquire(storeB, fixture.runId, "owner-b")
    ]);
    const winners = outcomes.filter((outcome): outcome is PromiseFulfilledResult<AgentRunnerLock> => outcome.status === "fulfilled");
    const losers = outcomes.filter((outcome): outcome is PromiseRejectedResult => outcome.status === "rejected");

    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(1);
    expect(await storeA.read(REPO_ID, fixture.runId)).toEqual(winners[0].value);
    expect(["owner-a", "owner-b"]).toContain(winners[0].value.owner_id);
  });

  test("aborts stale replacement if the original lock changes during preparation", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const originalStore = createStore(fixture.root, clock);
    const original = await acquire(originalStore, fixture.runId, "owner-original");
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);
    const changed = makeLock({
      owner_id: "owner-changed",
      lease_token: "7c1e8f9d-4a4e-4ed7-8dc9-2f8c1c7e4f8a",
      acquired_at: original.acquired_at,
      updated_at: original.updated_at
    });
    const store = createStore(fixture.root, clock);

    const lockPath = join(fixture.root, runPaths(fixture.runId).lock_path);
    let clockReads = 0;
    const racingClock = () => {
      clockReads += 1;
      if (clockReads === 2) {
        writeLockSync(lockPath, changed);
      }
      return clock.now();
    };
    const racingStore = new RunnerLockStore(fixture.root, { now: racingClock });

    await expect(acquire(racingStore, fixture.runId, "owner-replacement")).rejects.toBeDefined();

    expect(clockReads).toBeGreaterThanOrEqual(2);
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(changed);
    expect(await readOptional(join(fixture.root, runPaths(fixture.runId).lock_path) + ".replace")).toBeUndefined();
  });

  test("preserves a fresh orphan replacement marker and blocks acquire", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    const marker = makeLock({
      owner_id: "owner-orphan",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d"
    });
    writeLockSync(markerPath, marker);

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE"
    });
    expect(await readFile(markerPath, "utf8")).toContain(marker.lease_token);
    expect(await readOptional(lockPath(fixture.root, fixture.runId))).toBeUndefined();
  });

  test("recovers a stale orphan replacement marker before acquiring", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    writeLockSync(markerPath, makeLock({
      owner_id: "owner-orphan",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d"
    }));
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);

    const acquired = await acquire(store, fixture.runId, "owner-a");

    expect(acquired.owner_id).toBe("owner-a");
    expect(await readOptional(markerPath)).toBeUndefined();
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(acquired);
  });

  test("recovers a crashed replacement marker before stale-lock takeover", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const original = await acquire(store, fixture.runId, "owner-original");
    const markerPath = replacementPath(fixture.root, fixture.runId);
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);
    writeLockSync(markerPath, makeLock({
      owner_id: "owner-crashed",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d",
      acquired_at: original.acquired_at,
      updated_at: original.updated_at
    }));

    const restartedStore = createStore(fixture.root, clock);
    const recovered = await acquire(restartedStore, fixture.runId, "owner-restarted");

    expect(recovered.owner_id).toBe("owner-restarted");
    expect(recovered.lease_token).not.toBe(original.lease_token);
    expect(await readOptional(markerPath)).toBeUndefined();
    expect(await restartedStore.read(REPO_ID, fixture.runId)).toEqual(recovered);
  });

  test("allows only one winner when contenders recover one stale orphan marker", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const storeA = createStore(fixture.root, clock);
    const storeB = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    writeLockSync(markerPath, makeLock({
      owner_id: "owner-orphan",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d"
    }));
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);

    const outcomes = await Promise.allSettled([
      acquire(storeA, fixture.runId, "owner-a"),
      acquire(storeB, fixture.runId, "owner-b")
    ]);
    const winners = outcomes.filter((outcome): outcome is PromiseFulfilledResult<AgentRunnerLock> => outcome.status === "fulfilled");

    expect(winners).toHaveLength(1);
    expect(["owner-a", "owner-b"]).toContain(winners[0].value.owner_id);
    expect(await readOptional(markerPath)).toBeUndefined();
    expect(await storeA.read(REPO_ID, fixture.runId)).toEqual(winners[0].value);
  });

  test("preserves a replacement marker changed during stale-marker recovery", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const markerPath = replacementPath(fixture.root, fixture.runId);
    const staleMarker = makeLock({
      owner_id: "owner-orphan",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d"
    });
    const changedMarker = makeLock({
      owner_id: "owner-contender",
      lease_token: "9d7f8b63-3f2c-4c73-a465-c9ad9e1ce2b8",
      acquired_at: staleReplacementTime(),
      updated_at: staleReplacementTime()
    });
    writeLockSync(markerPath, staleMarker);
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);
    let clockReads = 0;
    const racingClock = () => {
      clockReads += 1;
      if (clockReads === 2) writeLockSync(markerPath, changedMarker);
      return clock.now();
    };
    const racingStore = new RunnerLockStore(fixture.root, { now: racingClock });

    await expect(acquire(racingStore, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "RUNNER_LOCK_ACTIVE"
    });
    expect(await readFile(markerPath, "utf8")).toContain(changedMarker.lease_token);
    expect(await readOptional(lockPath(fixture.root, fixture.runId))).toBeUndefined();
  });

  test("a contender taking the marker path during quarantine blocks acquisition", async () => {
    const { root, runId } = await createFixture();
    const markerPath = replacementPath(root, runId);
    const contender = makeLock({ owner_id: "new-owner", updated_at: staleReplacementTime() });
    writeLockSync(markerPath, makeLock({}));
    let reads = 0;
    const store = new RunnerLockStore(root, {
      now: () => {
        // The third clock read is the staleness check of the claimed instance.
        if (++reads === 3) writeLockSync(markerPath, contender);
        return new Date(staleReplacementTime());
      }
    });

    await expect(acquire(store, runId, "owner-a")).rejects.toMatchObject({ code: "RUNNER_LOCK_ACTIVE" });
    expect(JSON.parse(await readFile(markerPath, "utf8"))).toEqual(contender);
    expect(await readOptional(lockPath(root, runId))).toBeUndefined();
  });

  test("does not delete a replacement marker that disappears during recovery", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const markerPath = replacementPath(fixture.root, fixture.runId);
    writeLockSync(markerPath, makeLock({
      owner_id: "owner-orphan",
      lease_token: "4c2d7f54-3b68-4cb1-a9f6-bc6f11665a1d"
    }));
    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);
    let clockReads = 0;
    const racingClock = () => {
      clockReads += 1;
      if (clockReads === 2) rmSync(markerPath, { force: false });
      return clock.now();
    };
    const racingStore = new RunnerLockStore(fixture.root, { now: racingClock });

    const acquired = await acquire(racingStore, fixture.runId, "owner-a");

    expect(acquired.owner_id).toBe("owner-a");
    expect(await readOptional(markerPath)).toBeUndefined();
    expect(await racingStore.read(REPO_ID, fixture.runId)).toEqual(acquired);
  });

  test("enforces the byte limit even on otherwise valid lock JSON", async () => {
    const { root, runId } = await createFixture();
    const store = createStore(root, fakeClock());
    const path = lockPath(root, runId);
    const lock = makeLock({});
    const content = JSON.stringify(lock).padEnd(16 * 1024);

    await writeFile(path, content);
    await expect(store.read(REPO_ID, runId)).resolves.toEqual(lock);
    await writeFile(path, `${content} `);
    await expect(store.read(REPO_ID, runId)).rejects.toMatchObject({ code: "AGENT_RUN_ARTIFACT_INVALID" });
  });

  test("fails closed on malformed lock content without replacing it", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const lockPath = join(fixture.root, runPaths(fixture.runId).lock_path);
    const malformed = "{ malformed lock\n";
    await writeFile(lockPath, malformed, "utf8");

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toBeDefined();
    expect(await readFile(lockPath, "utf8")).toBe(malformed);
  });

  test("fails closed on malformed replacement marker without cleaning it", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    const malformed = "{ malformed replacement\n";
    await writeFile(markerPath, malformed, "utf8");

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
    expect(await readFile(markerPath, "utf8")).toBe(malformed);
  });

  test("fails closed on an unsafe replacement marker directory", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    await mkdir(markerPath);

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
  });

  test("fails closed on a symlink replacement marker where the platform permits symlink creation", async ({ skip }) => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const markerPath = replacementPath(fixture.root, fixture.runId);
    const outsideRoot = await mkdtemp(join(tmpdir(), "runner-lock-store-outside-"));
    tempRoots.push(outsideRoot);
    const outsidePath = join(outsideRoot, "outside-replacement.json");
    const outsideContent = "outside replacement content\n";
    await writeFile(outsidePath, outsideContent, "utf8");
    try {
      await symlink(outsidePath, markerPath);
    } catch (error) {
      if (isSymlinkUnavailable(error)) {
        skip("Symlink creation is unavailable on this platform.");
        return;
      }
      throw error;
    }

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toMatchObject({
      code: "AGENT_RUN_ARTIFACT_INVALID"
    });
    expect(await readFile(outsidePath, "utf8")).toBe(outsideContent);
  });

  test("fails closed on an unsafe lock directory", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const lockPath = join(fixture.root, runPaths(fixture.runId).lock_path);
    await mkdir(lockPath);

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toBeDefined();
  });

  test("fails closed on a symlink lock where the platform permits symlink creation", async ({ skip }) => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const lockPath = join(fixture.root, runPaths(fixture.runId).lock_path);
    const outsideRoot = await mkdtemp(join(tmpdir(), "runner-lock-store-outside-"));
    tempRoots.push(outsideRoot);
    const outsidePath = join(outsideRoot, "outside-lock.json");
    const outsideContent = "outside lock content\n";
    await writeFile(outsidePath, outsideContent, "utf8");
    try {
      await symlink(outsidePath, lockPath);
    } catch (error) {
      if (isSymlinkUnavailable(error)) {
        skip("Symlink creation is unavailable on this platform.");
        return;
      }
      throw error;
    }

    await expect(acquire(store, fixture.runId, "owner-a")).rejects.toBeDefined();
    expect(await readFile(outsidePath, "utf8")).toBe(outsideContent);
  });

  test("releases only the current owner lease and allows immediate reacquire", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = await acquire(store, fixture.runId, "owner-a");

    await expect(store.release({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: "owner-b",
      lease_token: first.lease_token
    })).rejects.toBeDefined();
    await expect(store.release({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: first.owner_id,
      lease_token: "550e8400-e29b-41d4-a716-446655440000"
    })).rejects.toBeDefined();
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(first);

    await store.release({
      repo_id: REPO_ID,
      run_id: fixture.runId,
      owner_id: first.owner_id,
      lease_token: first.lease_token
    });
    await expect(store.read(REPO_ID, fixture.runId)).resolves.toBeUndefined();

    const replacement = await acquire(store, fixture.runId, "owner-b");
    expect(replacement.owner_id).toBe("owner-b");
  });

  test("does not allow reacquire after non-release until the lease is stale", async () => {
    const fixture = await createFixture();
    const clock = fakeClock();
    const store = createStore(fixture.root, clock);
    const first = await acquire(store, fixture.runId, "owner-a");
    clock.advance(1_000);

    await expect(acquire(store, fixture.runId, "owner-b")).rejects.toBeDefined();
    expect(await store.read(REPO_ID, fixture.runId)).toEqual(first);

    clock.advance(RUNNER_LOCK_STALE_AFTER_MS + 1);
    const replacement = await acquire(store, fixture.runId, "owner-b");
    expect(replacement.owner_id).toBe("owner-b");
    expect(replacement.lease_token).not.toBe(first.lease_token);
  });
});

type FakeClock = {
  now: () => Date;
  advance: (milliseconds: number) => void;
};

function fakeClock(initial = INITIAL_TIME): FakeClock {
  let current = new Date(initial);
  return {
    now: () => new Date(current),
    advance: (milliseconds) => {
      current = new Date(current.getTime() + milliseconds);
    }
  };
}

function createStore(
  root: string,
  clock: FakeClock,
  options: Omit<ConstructorParameters<typeof RunnerLockStore>[1], "now"> = {}
): RunnerLockStore {
  return new RunnerLockStore(root, { now: clock.now, ...options });
}

function acquire(store: RunnerLockStore, runId: string, ownerId: string): Promise<AgentRunnerLock> {
  return store.acquire({ repo_id: REPO_ID, run_id: runId, owner_id: ownerId });
}

function lockPath(root: string, runId: string): string {
  return join(root, runPaths(runId).lock_path);
}

function replacementPath(root: string, runId: string): string {
  return `${lockPath(root, runId)}.replace`;
}

function staleReplacementTime(): string {
  return new Date(Date.parse(INITIAL_TIME) + RUNNER_LOCK_STALE_AFTER_MS + 1).toISOString();
}

async function createFixture(): Promise<{ root: string; runId: string }> {
  const root = await mkdtemp(join(tmpdir(), "runner-lock-store-"));
  tempRoots.push(root);
  await mkdir(join(root, runPaths(RUN_ID).run_dir), { recursive: true });
  return { root, runId: RUN_ID };
}

function makeLock(overrides: Partial<AgentRunnerLock>): AgentRunnerLock {
  return AgentRunnerLockSchema.parse({
    schema_version: 1,
    repo_id: REPO_ID,
    run_id: RUN_ID,
    owner_id: "owner-original",
    lease_token: "550e8400-e29b-41d4-a716-446655440000",
    pid: null,
    hostname: null,
    acquired_at: INITIAL_TIME,
    updated_at: INITIAL_TIME,
    ...overrides
  });
}

function writeLockSync(path: string, lock: AgentRunnerLock): void {
  writeFileSync(path, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
}

async function readOptional(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (isNotFound(error)) return undefined;
    throw error;
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && error.code === "ENOENT";
}

function isSymlinkUnavailable(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && "code" in error
    && (error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOSYS");
}
