# External MCP client

Use this checkout-only client to test the compiled MCP server without restarting
Codex Desktop. It is not a public MCP tool. Its scripts and development
dependencies are not in the runtime tarball.

With Node.js 24.2 or newer and Corepack, run from the **workspace root**:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
cd control-plane
```

Run the remaining examples from `control-plane/`. For the isolated protocol
check used by CI, run `corepack pnpm run smoke`. The external client below
instead uses the **configured** environment, state and worker.

## One-shot and daemon commands

`smoke` and `call` start `node dist/server.js` for one command and close it
afterward. In daemon mode, a loopback supervisor keeps a single server process
alive. `tools-list`, `call --daemon` and `run-live-test` use that server.

```powershell
node dist/scripts/external_mcp_client.js smoke
node dist/scripts/external_mcp_client.js daemon-start
node dist/scripts/external_mcp_client.js daemon-status
node dist/scripts/external_mcp_client.js tools-list --compact
node dist/scripts/external_mcp_client.js call codex_get_worker_status --daemon --json "{}"
```

After changing server code, rebuild before restarting the daemon's MCP child:

```powershell
corepack pnpm run build
node dist/scripts/external_mcp_client.js daemon-restart-mcp --reason after_code_change
```

This does not restart the daemon, Codex Desktop or the central worker.
Restart the worker separately if its code changed. For changes to the daemon
itself, stop and start it again. When finished, shut it down:

```powershell
node dist/scripts/external_mcp_client.js daemon-stop
```

The daemon listens on `127.0.0.1:18891` by default. Its control token is in
`work/external_mcp_client/state.json`. Keep that file and the logs in the same
directory private; never expose the daemon through a tunnel.

## Configuration

The server child inherits the environment, then applies the `env` table of
`mcp_servers.codex-control-plane-mcp` from the module's local
`.codex/config.toml`, if present. The helper sets
`CODEX_MCP_EXECUTION_MODE=client` unless you pass `--execution-mode`.
Use the same state database, allowed projects and runtime settings as the
central worker.

Set `CODEX_ALLOWED_ROOTS` to a semicolon-separated list of authorized roots
or give `daemon-start` one or more explicit `--allowed-root` flags. Without
configured roots, the helper can infer parent directories of existing test
sandboxes. For a narrowly scoped run, use a dedicated test root:

```powershell
$env:CODEX_MCP_TEST_PROJECT_ROOT = (Resolve-Path ./work/mcp-test-sandboxes).Path
node dist/scripts/external_mcp_client.js daemon-start --allowed-root $env:CODEX_MCP_TEST_PROJECT_ROOT
```

## Optional live checks

Use only disposable projects and an authorized test worker. Some scenarios
submit real model requests, **write files** or interrupt sessions. Do not run
`full` as a protocol smoke. The default sandbox names are `TestProject1`,
`TestProject2` and `TestProject3`. Use `CODEX_MCP_TEST_PROJECT_ROOT` for their
parent or `CODEX_MCP_TEST_SANDBOXES` for exact paths. Otherwise the client
looks in the allowed roots, then under `work/mcp-test-sandboxes/`.

With the daemon running, the baseline checks worker, queue, concurrency,
app-server and health status, requests a runtime capabilities refresh,
discovers the sandbox projects and runs preflight with `live_probe=false`.

```powershell
node dist/scripts/external_mcp_client.js run-live-test --scenario baseline --archive-report
node dist/scripts/external_mcp_client.js daemon-stop
```

See the [scenario list](API_CONTRACT.md#external-live-test-client) or run
`node dist/scripts/external_mcp_client.js --help`. Each run replaces
`corrective_action_plan.md`; `--archive-report` copies the previous report
into `work/corrective_action_plan_archive/` first. Inspect the findings count
and report even if the command succeeds. Keep reports private and remove paths,
identifiers and sensitive data before sharing any excerpt.
