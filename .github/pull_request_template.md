## Summary

-

## Checks

Run the applicable checks from each module directory after
`corepack pnpm install --frozen-lockfile` at the workspace root.

### Bridge (`bridge/`)

- [ ] `corepack pnpm run typecheck` and `corepack pnpm run lint`
- [ ] `corepack pnpm test`
- [ ] `corepack pnpm run build`

### Control plane (`control-plane/`)

- [ ] `corepack pnpm run typecheck` and `corepack pnpm run lint`
- [ ] `corepack pnpm test`
- [ ] `corepack pnpm run build` and `corepack pnpm run smoke`

### Cross-module changes

- [ ] After both builds, run `node scripts/smoke-workspace-cli.mjs` and
      `node --import tsx scripts/smoke-control-plane.mjs` from `bridge/`.

## Notes

- [ ] Docs updated when public behavior changed

Live Codex Desktop/app-server smoke is required before a maintainer cuts a release.
