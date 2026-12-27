# Anti-overdefense cleanup handoff

Branch: `feat/runner-observability-delegation-transfer`. The cleanup starts after `05bff2b`.

## What changed

- Bridge run detail and reply now rely on the run store for artifact safety checks. Gate and lineage reads distinguish missing evidence from invalid or unreadable evidence; valid orphan gates can still enforce their scope. Regression tests cover unsafe artifacts, malformed gate results, and malformed legacy parent status.
- Bridge removed the unused turn-outcome schema and stale lock aliases, standardized lock acquisition on the snake_case input, and consolidated matching path, filesystem, cursor, and other service helpers. Result review reuses the Git status snapshot for its worktree fingerprint.
- Control-plane removed the redundant `chunks` summary field; use `deepseek_calls` for request counts. Old cached summaries remain readable. Observed turn failures and active queue states now share definitions, including the bindings for the active-work SQL query.

## Verification and next steps

Passed here: typecheck and lint for both modules, control-plane build and protocol smoke, and targeted Bridge tests for legacy v2, the control-plane adapter, code intelligence, and the isolated v3 review case.

Not yet verified: both full test suites, the full Bridge build, and the Bridge fixture smokes. The local Termux/PRoot session aborted during process execution (including Node `ResetStdio` and libuv `uv__spawn_and_init_child` assertions), so those attempts did not produce complete results. Rerun on a regular Linux checkout with Node 24.2+ and Corepack:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --dir bridge test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run build
corepack pnpm --dir bridge run build
(cd bridge && node scripts/smoke-workspace-cli.mjs && node --import tsx scripts/smoke-control-plane.mjs)
corepack pnpm --dir control-plane run smoke
```

The fixture smokes use local mock runtimes. If resuming the broader cleanup after verification, one candidate not changed here is the outer `ProductContractService.load()` fallback in `bridge/src/services/delegation-drift-service.ts`; the loader already classifies missing and invalid contracts.
