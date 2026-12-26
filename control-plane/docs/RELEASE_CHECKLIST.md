# Release checklist

Use this checklist to verify the private npm-format package. A public source
snapshot requires separate approval and a clean export of the control plane
alone. Never publish the combined workspace history or the Bridge module.

## Automated checks

Use a clean checkout with a recent Node.js 24 (minimum 24.2) and Corepack.
Run from the **workspace root**, using the shared pnpm lockfile:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run typecheck
corepack pnpm --dir control-plane run lint
corepack pnpm --dir control-plane test --maxWorkers=3 --testTimeout=30000
corepack pnpm --dir control-plane run build
corepack pnpm --dir control-plane run smoke
corepack pnpm --dir control-plane run check:public
git diff --check
cd control-plane
```

Every check must pass. Run the remaining examples from `control-plane/`.
CI tests this module on Linux and Windows and runs the Bridge integration
smokes on Linux. For changes to both modules, also run the fixture smokes
from the workspace README. No live runtime is needed for these checks.

## Public hygiene

Inspect the tracked files and check for private paths and credentials.
List matching filenames only, not secret values:

```powershell
git status --short --ignored
git ls-files
git ls-files .codex/config.toml
git grep -IlE 'sk-[A-Za-z0-9_-]{12,}|Bearer [A-Za-z0-9._~+/=-]{12,}|DEEPSEEK_API_KEY=.+' -- . ':!docs/RELEASE_CHECKLIST.md'
git grep -IlE '<add-your-private-path-or-domain-patterns-here>' -- . ':!docs/RELEASE_CHECKLIST.md'
```

Review every match, including synthetic test data. Expected result:

- no tracked `state/`, `logs/`, `.env`, `.codex/`, caches, or build artifacts
- no personal absolute paths in public docs or code defaults
- no real API keys, tokens, env files, private prompts, private issue URLs, or full transcripts
- `git ls-files .codex/config.toml` prints nothing

For a public source snapshot, check the exported file list again. Verify
that installation and tests work without access to the parent workspace.

## Protocol smoke

The `smoke` script above runs the compiled client against a temporary database
in observe mode. To repeat it:

```powershell
node dist/scripts/mcp_live_smoke.js --scenario protocol
```

Expected result:

- `ok=true`
- `protocol.initialize.protocolVersion` is returned
- `protocol.initialize.serverInfo.name == "codex-control-plane-mcp"`
- `protocol.toolsList.hasOutputSchema=true`
- `protocol.toolsList.hasHealthSummary=true`
- `protocol.toolError` reports `isError=true` and `INVALID_ARGUMENT`
- `protocol.rpcError.code == -32601`
- no debug/log text appears on stdout

## Packaging

Pack the module outside the checkout, inspect the archive, then test it in
a fresh directory without downloading runtime dependencies:

```powershell
$tmp = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString())
New-Item -ItemType Directory -Path $tmp | Out-Null
$artifact = Join-Path $tmp 'control-plane.tgz'
corepack pnpm pack --out $artifact
tar -tzf $artifact
npm install --prefix $tmp --offline --ignore-scripts --no-audit --no-fund $artifact
$bin = Join-Path $tmp 'node_modules/.bin'
Get-ChildItem $bin
$suffix = if ($env:OS -eq 'Windows_NT') { '.cmd' } else { '' }
$hooks = Join-Path $bin "codex-control-plane-mcp-hooks$suffix"
& "$bin/codex-control-plane-mcp-admin$suffix" print-config
& $hooks status --codex-home "$tmp/home"
```

Verify the [five command names](API_CONTRACT.md#mcp-protocol) and their
entrypoints. The tarball should contain the compiled runtime, package
metadata, license and READMEs, not `dist/scripts/`, tests, private state,
or Bridge. CI also executes the packaged server's stdio handshake outside
the workspace. The server is stdio-first: use a protocol probe, not
`--help`, to verify it.

The CI artifact is named `codex-control-plane-mcp`. The package is marked
`private`; there is **no automatic registry publication**. Do not use the
manual MCP Registry workflow for a private artifact. See the
[publication guide](PUBLICATION_GUIDE.md) before any public release.

## Hook history smoke

Test in an isolated Codex home using the temporary package above. Installing
hooks modifies `hooks.json`; do not point this smoke at a real profile.

```powershell
& $hooks install --codex-home "$tmp/home" --state-db "$tmp/state.sqlite3"
& $hooks status --codex-home "$tmp/home"
& $hooks doctor --codex-home "$tmp/home"
```

Expected result:

- an existing `hooks.json` in the test profile is backed up before changes
- user hooks remain present
- hook config stores `stateDb` as an absolute path
- `UserPromptSubmit`, `Stop`, `SessionStart`, `PreCompact`, and `PostCompact` are installed
- `doctor.dbWritable=true`

For an upgrade, stop old executors first. Preserve the database path,
Codex home, project grants and configuration. Update any explicit paths to
the [new entrypoints](API_CONTRACT.md#mcp-protocol), including worker service
commands. Reinstall hooks from the permanent installation, not the temporary
test directory: their commands use absolute paths. Restart only the new worker.

## Optional live smoke

These commands submit real tasks. Use only an approved, disposable test
project, its matching project ID, and a dedicated test worker or inline
server. Set `$projectRoot` and `$projectId` first. Use only safe prompts with
the marker `MCP LIVE TEST / DO NOT MODIFY FILES`.

Recommended:

```powershell
node dist/scripts/mcp_live_smoke.js --scenario safe-operation --cwd $projectRoot --project-id $projectId
```

The full scenario also attempts an idle restart, starts a plan workflow and
approves a ready plan. Run it only with approval for those actions, when the
app-server is healthy and no important work is active:

```powershell
node dist/scripts/mcp_live_smoke.js --scenario full --safe-restart --cwd $projectRoot --project-id $projectId
```

Inspect `safeOperation` and (for `full`) `workflow` in the output. The
top-level `ok` flag alone does not establish a successful model result.
Expected live checks:

- returned project ID matches the disposable project
- `codex_submit_task` returns an `operationId`
- operation reaches a terminal status or reports a clear diagnostic next action
- duplicate prompt behavior is machine-readable
- diagnostics include `diagnosisConfidence`
- `codex_health_summary.hookHistory` is present after MCP reconnect
- app-server writes the accepted prompt and a visible assistant message into `codex_hook_messages`
- repair dry-run does not change state
- safe restart runs only when active work is zero

For a permission inheritance release check, enable
`CODEX_MCP_PERMISSION_MODE=inherit` and use two allowed test repositories with
different Codex permission profiles. Verify the effective profile for a new
session in each repository, then resume each session after an app-server restart
and start another turn. Use disposable repositories and verify both an allowed
and a denied write with sandboxed turn tools, not the host shell RPC. Record
the Codex version and the new-session, resume, and write results separately.
Passing the protocol regression tests does not complete this live check.

## Reconnect probe

After an MCP client reconnects, call:

```text
codex_health_summary
```

Check:

- `version.serverName == "codex-control-plane-mcp"`
- `version.contractVersion == "1"`
- `version.toolSurfaceHash` is known for the deployed build
- all stable tools are listed in `version.stableTools`
- `overallStatus` is `healthy` or a degraded state with actionable diagnostics

## Git clean rule

Every completed iteration must end with a commit.

Before the final report:

```powershell
git status --short
```

Expected result in the private working repo: only intentionally ignored local
files may remain untracked or modified. The public export snapshot must be clean.

## GitHub launch

- license, security policy, contributing guide, code of conduct, changelog exist
- CI is green on the release commit
- README quickstart works on a clean checkout
- repository URL is `https://github.com/aresyn/codex-control-plane-mcp`
- GitHub topics are configured: `mcp`, `model-context-protocol`, `openai-codex`, `codex-desktop`, `agent-tools`, `typescript`, `nodejs`
- release notes mention Windows/Codex Desktop as the full live target

## Troubleshooting

If a client does not see a new tool:

- restart/reconnect the MCP server
- run `node dist/scripts/mcp_live_smoke.js --scenario protocol`
- compare `codex_health_summary.version.toolSurfaceHash`

If app-server appears stuck:

- call `codex_health_summary`
- call `codex_collect_diagnostics` with `operation_id` or `workflow_id`
- run `codex_repair_issue` first with default `dry_run=true`
- run `restart_app_server_idle` only when active work is zero

If a prompt may have duplicated:

- poll `codex_get_operation_status`
- inspect `dedupState`
- use `codex_analyze_issue` and `codex_collect_diagnostics` before repair
