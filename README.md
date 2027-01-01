# Codex workspace

Use **`gpt-repo delegate`** to run a task in your current Git worktree.
Use **`gpt-repo mcp`** to decide which repositories a remote client may access.
Local delegation never registers a repository or requires an MCP server.

This is one Git repository, not a pair of submodules. The [architecture](docs/architecture.md)
keeps the two implementations and their responsibilities separate.

| Module | Responsibility | License |
| --- | --- | --- |
| [Bridge](bridge/README.md) · TypeScript | CLI routing, repository access, task scope, evidence and review | [MIT](bridge/LICENSE) |
| [Control plane](control-plane/README.md) · TypeScript | Codex and Pi sessions, scheduling, results and worker state | [Apache-2.0](control-plane/LICENSE) |

See the [workspace license notice](LICENSE) for the original upstreams and attribution.

## Start from a checkout

Install Git and Node.js **24.2 or later** with Corepack (a current Node 24
LTS release is recommended). Clone this repository and run the following
from the workspace root. Corepack uses the pinned pnpm 12.10.1; one install
and one lockfile cover both modules.

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
corepack pnpm --dir bridge run build
./gpt-repo --help
```

The launcher uses `bridge/dist/` and `control-plane/dist/`. Both run on Node;
the control plane uses built-in SQLite. Rebuild the affected module after
changing its TypeScript. [Upgrading an existing installation?](docs/cli.md#migration)

From another worktree, use `/path/to/codex-workspace/gpt-repo` in place of
`gpt-repo`. To run the examples by name, use `export PATH="$PWD:$PATH"`
from the workspace root in your current shell. On Windows, use
[`node .\gpt-repo` in PowerShell](docs/cli.md#powershell).

## One remote configuration

Keep [config.local.toml](bridge/config.example.toml) outside all exposed
checkouts. Bridge, Runner and the bound worker share the same grants.
Existing JSON installations can [switch offline](docs/config-migration.md)
without moving their database. For a **new** installation:

```bash
export GPT_REPO_CONFIG="$HOME/.config/gpt-repo/config.local.toml"
gpt-repo mcp add /path/to/trusted-app --id app --mode ship
gpt-repo runner list
gpt-repo mcp check
```

**ship grants delegation and Git capabilities.** Use read or write for
registration without delegation. Registration never starts a service or
enables the global runner. See [enablement and revocation](docs/cli.md#opt-in-to-remote-execution).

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

After setup, CI checks the Bridge MCP client against a temporary control-plane
worker on both Linux and Windows. On Linux it also exercises the built CLI in
unregistered worktrees. Both checks use local Codex and Pi fixtures, not live models.

```bash
cd bridge
node scripts/smoke-config.mjs
node scripts/smoke-build-status.mjs
node --import tsx scripts/smoke-control-plane.mjs
node --import tsx scripts/smoke-service-restarts.mjs
node scripts/smoke-workspace-cli.mjs  # Linux only
cd ..
```

CI runs both modules' test suites on Linux and Windows. Run the checks
below from the workspace root. On Windows use `--maxWorkers=2` for Bridge,
as in CI, and see the [Windows process helper check](bridge/docs/SETUP.md#optional-windows-process-helpers).

```bash
corepack pnpm --dir bridge run typecheck
corepack pnpm --dir bridge run lint
corepack pnpm --dir bridge test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run typecheck
corepack pnpm --dir control-plane run lint
corepack pnpm --dir control-plane test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run smoke
```

## Releases

This is the public source repository for Bridge and the control plane. Keep
local configuration, credentials, runtime state, and logs out of Git.

A single clean Git release tag (`vX.Y.Z`, optionally a prerelease) at HEAD
identifies both modules. Build scripts write `dist/build.json`; dirty, ambiguous,
untagged and source-archive builds are development builds, not releases.
Private package versions are placeholders. Use `gpt-repo --version`,
`gpt-repo plane --version` or each binary's `--version` for build metadata,
and [plane status](docs/cli.md#running-builds) to check actual processes.

Package publication is separate. See the [control-plane release checklist](control-plane/docs/RELEASE_CHECKLIST.md).
[CI](.github/workflows/ci.yml) builds and verifies the control-plane package as
an npm-format `control-plane.tgz` artifact.
CI does not publish either module to a registry. MCP Registry publication is
a separate manual step.
