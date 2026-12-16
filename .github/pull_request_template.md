## Summary

-

## Checks

Run the applicable checks from each module directory.

### Bridge (`bridge/`)

- [ ] `pnpm run typecheck` and `pnpm run lint`
- [ ] `pnpm test`
- [ ] `pnpm run build`

### Control plane (`control-plane/`)

- [ ] `python -m pytest -q`
- [ ] `python -m compileall -q codex_control_plane_mcp tests scripts`
- [ ] `python scripts/mcp_live_smoke.py --scenario protocol`

## Notes

- [ ] Docs updated when public behavior changed

Live Codex Desktop/app-server smoke is required before a maintainer cuts a release.
