import { randomUUID } from "node:crypto";
import { access, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, describe, expect, test, vi } from "vitest";
import {
  SUPERVISOR_MUTEX_RELATIVE_PATH,
  MUTEX_RECONCILE_WAIT_BUDGET_MS,
  DelegationSupervisorStore,
  type SupervisorPublishInput
} from "../src/delegation/supervisor-store.js";
import type { RepoReaderError } from "../src/runtime/errors.js";

vi.mock("node:fs/promises", { spy: true });

const TEST_TIMEOUT_MS = 30_000;
const REPO_ID = "fixture";
const PUBLISHER = "gpt-repo-runner:2001:contended-publisher";
const BLOCKED_RUN_ID = "2026-09-16T124000Z-contended-target";
const OTHER_BLOCKED_RUN_ID = "2026-09-16T124100Z-contended-other";
/**
 * How long a live publisher holds the acquisition mutex here. It models the
 * real failure an operator reconciliation has to survive: a daemon whose
 * publication critical section stretches while the machine is loaded, which is
 * far longer than one quick retry and far shorter than the reconciliation
 * budget asserted below.
 */
const PUBLICATION_HOLD_MS = 1_000;
const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("supervisor admission-block clear under publication contention", () => {
  test("changes the revision only when the persisted set changes", async () => {
    const store = new DelegationSupervisorStore(await createRoot());
    await expect(store.addAdmissionBlock(BLOCKED_RUN_ID)).resolves.toBeUndefined();
    await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).resolves.toEqual({ state: undefined, cleared: false });
    await store.publish(publishInput());
    const first = await store.addAdmissionBlock(BLOCKED_RUN_ID);
    expect(first).toMatchObject({ revision: 2, blocked_run_ids: [BLOCKED_RUN_ID] });
    await expect(store.addAdmissionBlock(BLOCKED_RUN_ID)).resolves.toEqual(first);
    await expect(store.clearAdmissionBlock(OTHER_BLOCKED_RUN_ID)).resolves.toEqual({ state: first, cleared: false });
    await expect(store.read()).resolves.toEqual(first);
  });

  test("survives a reader blocking replacement without losing another publisher's update", async () => {
    const root = await createRoot();
    const store = new DelegationSupervisorStore(root);
    await writeBlockedState(store);
    const busy = Object.assign(new Error("sharing violation"), { code: "EPERM", syscall: "rename" });
    let publication: Promise<unknown> | undefined;
    vi.mocked(rename).mockImplementationOnce(async () => {
      // While the operator holds the mutex a peer attempts to publish.
      await access(join(root, SUPERVISOR_MUTEX_RELATIVE_PATH));
      publication = new DelegationSupervisorStore(root).publish(publishInput({ status: "running" }));
      throw busy;
    });
    try {
      await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).resolves.toMatchObject({
        cleared: true, state: { revision: 4, blocked_run_ids: [OTHER_BLOCKED_RUN_ID] }
      });
    } finally {
      await publication;
    }
    await expect(store.read()).resolves.toMatchObject({
      revision: 5, status: "running", blocked_run_ids: [OTHER_BLOCKED_RUN_ID]
    });
    await expect(access(join(root, SUPERVISOR_MUTEX_RELATIVE_PATH))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("keeps the block and releases the mutex when replacement stays blocked", async () => {
    const root = await createRoot();
    const store = new DelegationSupervisorStore(root);
    await writeBlockedState(store);
    const busy = Object.assign(new Error("sharing violation"), { code: "EBUSY", syscall: "rename" });
    vi.mocked(rename).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockRejectedValueOnce(busy);
    await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).rejects.toBe(busy);
    await expect(store.read()).resolves.toMatchObject({
      revision: 3, blocked_run_ids: [BLOCKED_RUN_ID, OTHER_BLOCKED_RUN_ID]
    });
    await expect(access(join(root, SUPERVISOR_MUTEX_RELATIVE_PATH))).rejects.toMatchObject({ code: "ENOENT" });
  });

  test.each([false, true])("rechecks ownership after a blocked mutex rename (new holder: %s)", async (replaced) => {
    const root = await createRoot();
    const store = new DelegationSupervisorStore(root);
    await writeBlockedState(store);
    const mutex = join(root, SUPERVISOR_MUTEX_RELATIVE_PATH);
    const nextToken = randomUUID();
    const fs = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
    vi.mocked(rename).mockImplementationOnce(fs.rename).mockImplementationOnce(async (path) => {
      expect(path).toBe(mutex);
      if (replaced) {
        const holder = JSON.parse(await readFile(mutex, "utf8"));
        await writeFile(mutex, JSON.stringify({ ...holder, token: nextToken }));
      }
      throw Object.assign(new Error("sharing violation"), { code: "EPERM", syscall: "rename" });
    });
    await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).resolves.toMatchObject({
      cleared: true, state: { revision: 4, blocked_run_ids: [OTHER_BLOCKED_RUN_ID] }
    });
    if (replaced) expect(JSON.parse(await readFile(mutex, "utf8")).token).toBe(nextToken);
    else await expect(access(mutex)).rejects.toMatchObject({ code: "ENOENT" });
  });

  test("clears the operator's target after a publication hold that outlasts a quick retry", async () => {
    const root = await createRoot();
    const mutexPath = join(root, SUPERVISOR_MUTEX_RELATIVE_PATH);
    const store = new DelegationSupervisorStore(root);
    await writeBlockedState(store);
    await holdMutex(root);
    const released = sleep(PUBLICATION_HOLD_MS).then(() => rm(mutexPath, { force: true }));

    const started = Date.now();
    const cleared = await store.clearAdmissionBlock(BLOCKED_RUN_ID);
    const waited = Date.now() - started;
    await released;

    // The clear waited for the live holder instead of failing on contention,
    // and it removed exactly the requested id.
    expect(cleared.cleared).toBe(true);
    expect(cleared.state?.blocked_run_ids).toEqual([OTHER_BLOCKED_RUN_ID]);
    expect(waited).toBeGreaterThanOrEqual(PUBLICATION_HOLD_MS / 2);
    expect((await store.read())?.blocked_run_ids).toEqual([OTHER_BLOCKED_RUN_ID]);

    // The clear released the acquisition mutex it took, so the record stays
    // writable for whoever publishes next.
    await expect(access(mutexPath)).rejects.toMatchObject({ code: "ENOENT" });
  }, TEST_TIMEOUT_MS);

  test("keeps the publication and the clear from overwriting each other, and keeps the other blocked run", async () => {
    // Both write orders a real daemon/operator pair can produce, plus rounds
    // where the two writers start together and contend for the mutex directly.
    const orders = [
      "publication then clear",
      "clear then publication",
      "concurrent",
      "concurrent",
      "concurrent"
    ] as const;
    for (const order of orders) {
      const root = await createRoot();
      // Two instances model the two processes: the cross-process mutex, not the
      // in-process write queue, is what serializes them.
      const publisher = new DelegationSupervisorStore(root);
      const operator = new DelegationSupervisorStore(root);
      await writeBlockedState(publisher);

      if (order === "publication then clear") {
        await publisher.publish(publishInput({ status: "running" }));
        await operator.clearAdmissionBlock(BLOCKED_RUN_ID);
      } else if (order === "clear then publication") {
        await operator.clearAdmissionBlock(BLOCKED_RUN_ID);
        await publisher.publish(publishInput({ status: "running" }));
      } else {
        const publication = publisher.publish(publishInput({ status: "running" }));
        const clear = operator.clearAdmissionBlock(BLOCKED_RUN_ID);
        await expect(publication).resolves.toMatchObject({ publisher_id: PUBLISHER });
        await expect(clear).resolves.toMatchObject({ cleared: true });
      }

      // Neither write was lost - the two writes above are revisions 4 and 5 on
      // top of the state and two block writes - and the record carries the
      // publication AND the operator's cleared block. A publication that had written
      // a stale in-memory block back would have re-added the cleared id; a
      // clear that had written a stale record back would have dropped the
      // publication's fields.
      await expect(publisher.read()).resolves.toMatchObject({
        repo_id: REPO_ID,
        revision: 5,
        status: "running",
        publisher_id: PUBLISHER,
        blocked_run_ids: [OTHER_BLOCKED_RUN_ID]
      });
    }
  }, TEST_TIMEOUT_MS);

  test("fails closed within the reconciliation budget when a holder never releases", async () => {
    const root = await createRoot();
    const mutexPath = join(root, SUPERVISOR_MUTEX_RELATIVE_PATH);
    const store = new DelegationSupervisorStore(root);
    await writeBlockedState(store);
    await holdMutex(root);

    const started = Date.now();
    await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).rejects.toMatchObject({
      code: "RUNNER_DAEMON_ACTIVE",
      diagnostics: { category: "contended" }
    } satisfies Partial<RepoReaderError>);
    const waited = Date.now() - started;

    // The wait is real but bounded: it outlasts a burst of publications, then
    // reports contention instead of waiting out the staleness horizon.
    expect(waited).toBeGreaterThanOrEqual(MUTEX_RECONCILE_WAIT_BUDGET_MS / 2);
    expect(waited).toBeLessThan(MUTEX_RECONCILE_WAIT_BUDGET_MS + 3_000);

    // The failed clear changed nothing: the holder kept its claim and the
    // record kept every blocked run.
    expect(JSON.parse(await readFile(mutexPath, "utf8"))).toMatchObject({ publisher_id: PUBLISHER });
    expect((await store.read())?.blocked_run_ids).toEqual([BLOCKED_RUN_ID, OTHER_BLOCKED_RUN_ID]);

    // Releasing the holder lets the same reconciliation land.
    await rm(mutexPath, { force: true });
    await expect(store.clearAdmissionBlock(BLOCKED_RUN_ID)).resolves.toMatchObject({
      cleared: true,
      state: { blocked_run_ids: [OTHER_BLOCKED_RUN_ID] }
    });
  }, TEST_TIMEOUT_MS);
});

async function createRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "supervisor-contention-"));
  tempRoots.push(root);
  return root;
}

/** A durable record of this repository with two blocked runs to reconcile. */
async function writeBlockedState(store: DelegationSupervisorStore): Promise<void> {
  await store.publish(publishInput());
  await store.addAdmissionBlock(BLOCKED_RUN_ID);
  await store.addAdmissionBlock(OTHER_BLOCKED_RUN_ID);
}

/**
 * A publication exactly as the owning daemon sends it: the record's own block
 * is preserved because `blocked_run_ids` is deliberately omitted.
 */
function publishInput(overrides: Partial<SupervisorPublishInput> = {}): SupervisorPublishInput {
  const at = new Date().toISOString();
  return {
    repo_id: REPO_ID,
    runner: "codex_app_server",
    status: "ready",
    heartbeat_at: at,
    updated_at: at,
    last_scan_at: at,
    last_claimed_run_id: null,
    active_run_id: null,
    stale_after_ms: 60_000,
    upstream_status: "unknown",
    warnings: [],
    publisher_id: PUBLISHER,
    ...overrides
  };
}

/**
 * Take the acquisition mutex exactly as a live publisher does: a fresh record
 * no other writer may quarantine. This is the contention the operator
 * reconciliation has to survive.
 */
async function holdMutex(root: string): Promise<void> {
  const at = new Date().toISOString();
  await mkdir(dirname(join(root, SUPERVISOR_MUTEX_RELATIVE_PATH)), { recursive: true });
  await writeFile(
    join(root, SUPERVISOR_MUTEX_RELATIVE_PATH),
    `${JSON.stringify({
      schema_version: 1,
      token: randomUUID(),
      publisher_id: PUBLISHER,
      pid: process.pid,
      hostname: hostname(),
      acquired_at: at,
      updated_at: at
    }, null, 2)}\n`,
    { encoding: "utf8", flag: "wx" }
  );
}
