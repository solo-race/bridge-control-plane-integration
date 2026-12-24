# Stage 9 — Resource keys and bounded concurrency

[Runner configuration](../SETUP.md#run-the-delegation-runner-daemon) sets
`delegation_runner.max_concurrent_tasks` (default `1`). Recoveries take
priority. Waiting for input or retrying still occupies a slot.

- **Locks and evidence (9A–9C):** the worker compares exact lock keys. Keep
  project-wide locks and stable submission IDs. Git verification uses the
  whole checkout, so disjoint file scopes alone cannot isolate reviews.
- **Admission (9D):** overlap only independent repositories. Shared Git
  directories, nested checkouts and unknown identities prevent overlap.
- **Verification (9E):** fixture tests cover overlap, slot reuse, restart,
  lease loss and independent RESULT/Git review. They do not measure live
  throughput or establish safety for narrower locks.
