# Codex workspace

Bridge and the Codex control plane share a Git history so changes to both sides
of the MCP contract can be reviewed together. They build and run separately.

| Module | Responsibility | License |
| --- | --- | --- |
| [Bridge](bridge/README.md) · TypeScript | Repository access, task scope, evidence and review | [MIT](bridge/LICENSE) |
| [Control plane](control-plane/README.md) · Python | Codex operations, turns and worker state | [Apache-2.0](control-plane/LICENSE) |

## Local development

Run each block from the workspace root. Each module owns its dependencies,
lockfile and build output.

**Bridge** — Node.js 24 with Corepack:

```sh
cd bridge
corepack pnpm install --frozen-lockfile
corepack pnpm run typecheck
corepack pnpm run lint
corepack pnpm test --maxWorkers=3 --testTimeout=30000
corepack pnpm run build
```

**Control plane** — Python 3.11+ with uv:

```sh
cd control-plane
uv sync --frozen --extra dev
uv run --frozen --extra dev python -m pytest -q
uv run --frozen --extra dev python scripts/mcp_live_smoke.py --scenario protocol
uv build
```

## Connect the modules

After installing both modules, run this from the workspace root to check the
MCP contract against the local server. It queues disposable tasks in a
temporary database without launching a worker or a model.

```sh
cd bridge
node --import tsx scripts/smoke-control-plane.mjs
```

The optional [Bridge runner](bridge/docs/SETUP.md#run-the-delegation-runner-daemon)
communicates with the control plane over MCP stdio. Set
`delegation_runner.control_plane.executable` in `bridge/config.local.json` to
the **absolute path** of `control-plane/.venv/bin/codex-control-plane-mcp`
(Windows: `control-plane\.venv\Scripts\codex-control-plane-mcp.exe`).
Configure the [worker](control-plane/examples/mcp-client-configs.md#central-worker-mode) separately
with the same state database. Building the modules does not start a worker or
enable delegation.

## Releases

Keep this combined history private. Follow the [control-plane release checklist](control-plane/docs/RELEASE_CHECKLIST.md)
for a public source snapshot. The workspace PyPI workflow publishes only
`control-plane/dist/` on a published GitHub release tagged `control-plane-v*`
or by manual dispatch. MCP Registry publication is manual. Neither workflow
publishes Bridge.
