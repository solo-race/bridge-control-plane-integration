# Codex workspace

Use **`gpt-repo delegate`** to run a task in your current Git worktree.
Use **`gpt-repo mcp`** to decide which repositories a remote client may access.
Local delegation never registers a repository or requires an MCP server.

This is one Git repository, not a pair of submodules. The [architecture](docs/architecture.md)
keeps the two implementations and their responsibilities separate.

| Module | Responsibility | License |
| --- | --- | --- |
| [Bridge](bridge/README.md) · TypeScript | CLI routing, repository access, task scope, evidence and review | [MIT](bridge/LICENSE) |
| [Control plane](control-plane/README.md) · Python | Codex and Pi sessions, scheduling, results and worker state | [Apache-2.0](control-plane/LICENSE) |

## Start from a checkout

You need Git, Node.js 24 with Corepack, Python 3.11+ and uv. From the workspace
root, build both modules and define a Bash shortcut for this shell. No global
install, configuration file or service is needed.

```bash
(cd bridge && corepack pnpm install --frozen-lockfile && corepack pnpm run build)
(cd control-plane && uv sync --frozen --extra dev)
GPT_REPO_CLI="$PWD/bridge/dist/cli/connect-gpt.js"
gpt-repo() { node "$GPT_REPO_CLI" "$@"; }
gpt-repo --help
```

The shortcut uses an absolute path so you can change directories. In another
shell, call `node /absolute/path/to/bridge/dist/cli/connect-gpt.js` in place of
`gpt-repo`, or [set up the shortcut in PowerShell](docs/cli.md#powershell).

## Run a local task

Use a signed-in Codex installation with `codex app-server` support. If it isn't
auto-detected, set `CODEX_BINARY_PATH` to the absolute Codex executable path.
The first command below runs a real model, **read-only** by default.

```bash
# In the Git worktree you want to work on, including a subdirectory:
gpt-repo delegate run 'Explain this project and identify the quickest test to run.'
gpt-repo delegate list
```

The CLI prints the operation ID on stderr and a JSON result on stdout.
For a task, check `status` and `sessionResult.produced`, not the wording or
format of the reply. A task can finish with a plan or file change and no final
text. Delivery is not review approval.

- [Local CLI guide](docs/cli.md#local-delegation): allow edits, use Pi, queue work, answer questions or cancel.
- [Configure remote MCP access](docs/cli.md#remote-access): expose a repository, then optionally enable remote execution.
- [Migrate existing installations](docs/cli.md#migration): command names, config, executables and state.

## Verify the checkout

After setup, these Linux smoke tests exercise the built CLI in unregistered
worktrees and the Bridge MCP client against a temporary control-plane worker.
They use local Codex and Pi fixtures, not live models.

```bash
(cd bridge && node scripts/smoke-workspace-cli.mjs && node --import tsx scripts/smoke-control-plane.mjs)
```

Run the module checks from the workspace root:

```bash
(cd bridge && corepack pnpm run typecheck && corepack pnpm run lint && corepack pnpm test --maxWorkers=3 --testTimeout=30000)
(cd control-plane && uv run --frozen --extra dev python -m pytest -q && uv run --frozen --extra dev python scripts/mcp_live_smoke.py --scenario protocol && uv build)
```

## Releases

Keep this combined history private. Follow the [control-plane release checklist](control-plane/docs/RELEASE_CHECKLIST.md)
for a public source snapshot. The workspace PyPI workflow publishes only
`control-plane/dist/` on a published GitHub release tagged `control-plane-v*`
or by manual dispatch. MCP Registry publication is manual. Neither workflow
publishes Bridge.
