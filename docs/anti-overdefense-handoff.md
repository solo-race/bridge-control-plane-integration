# Anti-overdefense cleanup handoff

Branch: `feat/runner-observability-delegation-transfer`. The cleanup starts after `05bff2b`.

## What changed

- Bridge run detail and reply now rely on the run store for artifact safety checks. Gate and lineage reads distinguish missing evidence from invalid or unreadable evidence; valid orphan gates can still enforce their scope. Regression tests cover unsafe artifacts, malformed gate results, and malformed legacy parent status.
- Bridge removed the unused turn-outcome schema and stale lock aliases, standardized lock acquisition on the snake_case input, and consolidated matching path, filesystem, cursor, and other service helpers. Result review reuses the Git status snapshot for its worktree fingerprint.
- Control-plane removed the redundant `chunks` summary field; use `deepseek_calls` for request counts. Old cached summaries remain readable. Observed turn failures and active queue states now share definitions, including the bindings for the active-work SQL query.

- The follow-up review after `51027b1` consolidated run paths, stale-marker recovery, interaction publication, and product loading. Malformed validation evidence is no longer reported as missing. Corrective tasks can narrow glob scope when containment can be proved; ambiguous patterns still fail closed.
- Control-plane grants use resolved paths, including the real parent of a new directory. Turn reads use the authorized receipt. Local persistence and state-busy failures are no longer treated as upstream rejection or missing history.
- The export check covers both workspaces. Legacy runner metadata remains readable but grants no execution authority. Artifact reads still bound actual bytes, and event appends check for non-regular files because the append target can already exist.

## Verification

At `c72a35c`, 1,636 Bridge tests and 667 control-plane tests passed on Node 24.19.0. The Bridge total includes 28 tests run as a non-root user in a Linux guest because PRoot exposes extra hard-link entries. Both builds, typechecks, linters, the export check, local fixture smokes, Bridge distribution checks and packed control-plane initialization passed.

To rerun on Linux with Node 24.2+ and Corepack:

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm run check:exports
for module in bridge control-plane; do
  corepack pnpm --dir "$module" run typecheck
  corepack pnpm --dir "$module" run lint
done
corepack pnpm --dir bridge test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run build
corepack pnpm --dir bridge run build
(cd bridge && node scripts/smoke-workspace-cli.mjs && node --import tsx scripts/smoke-control-plane.mjs)
corepack pnpm --dir control-plane run smoke
corepack pnpm --dir bridge run verify:dist
```

The fixture smokes use local mock runtimes. The Linux package checks are in `.github/workflows/ci.yml`.
