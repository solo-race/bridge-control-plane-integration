# Contributing

Thanks for helping improve `codex-control-plane-mcp`.

## Development setup

Use Git and a current Node.js 24 release (minimum 24.2.0) with Corepack.
From the **workspace root**, install both modules' development dependencies
using the shared lockfile and build the TypeScript control plane:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
```

Run the core checks from the same directory before sending a pull request:

```powershell
corepack pnpm --dir control-plane run typecheck
corepack pnpm --dir control-plane run lint
corepack pnpm --dir control-plane test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run build
corepack pnpm --dir control-plane run smoke
corepack pnpm --dir control-plane run check:public
git diff --check
```

The unit tests use local fixtures. The protocol smoke runs the compiled
server with temporary state, not a real model. Rebuild after changing
`control-plane/src/` before running anything in `control-plane/dist/`.
For changes across modules, also run the [workspace checks](../README.md#verify-the-checkout).

## Design rules

- Keep Codex write/control operations on the Codex app-server path and Pi
  operations on the opt-in Pi RPC path. Bridge communicates over MCP stdio.
- Do not mutate Codex internal SQLite databases or transcript files.
- Durable work must be asynchronous and pollable.
- Public tool errors must use structured MCP payloads.
- Do not log secrets, raw API keys, raw secret answers, or full sensitive prompts.
- Keep server stdout reserved for MCP JSON-RPC frames.

## Pull requests

Good pull requests include:

- a small behavior summary
- tests for changed behavior
- documentation updates when public behavior changes
- the output of the checks above

Live tests that use a real Codex Desktop/app-server environment are optional for
external contributors, but required before maintainers cut a release.
