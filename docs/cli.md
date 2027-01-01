# Using `gpt-repo`

Use the [checkout setup](../README.md#start-from-a-checkout) first. Run the
launcher as `./gpt-repo` at the workspace root, by its absolute path from
another checkout, or by name when the launcher is on your `PATH`. Run
`gpt-repo --help` for the command groups and `gpt-repo delegate run --help`
for backend options.

## PowerShell

From the workspace root:

```powershell
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
corepack pnpm --dir bridge run build
node .\gpt-repo --help
```

From another worktree, use `node C:\path\to\codex-workspace\gpt-repo` in
place of `gpt-repo` in the examples below.

Use fully qualified Windows paths for shared repository roots and executable
settings, such as `C:\work\repo` or `\\host\share\repo`. A path like
`\work\repo` depends on the current drive and is rejected.

## Local delegation

Change to the target Git worktree. A nested directory selects its worktree
root, not just that directory. Linked worktrees have separate operation IDs
and history. There is no `--repo` or `--cwd` override. Non-worktrees are rejected.

```bash
# Foreground: no worker or registration. Pass a prompt or read it from stdin.
printf '%s\n' 'Summarize the current diff.' | gpt-repo delegate run -
gpt-repo delegate run --sandbox workspace-write 'Correct the typo in the README.'
```

- **Codex** (`--runner codex_app_server`) defaults to `--sandbox read-only`.
  Select `workspace-write` for workspace edits or `danger-full-access` to run
  without the Codex sandbox. Use `--model` and `--reasoning-effort` for per-task
  overrides. The local CLI does not inherit the remote permission mode.
- **Pi** uses native tools, **not the Codex sandbox**. Set `CODEX_MCP_PI_BINARY`
  to a trusted absolute executable path and run `gpt-repo delegate run --runner pi_rpc 'Review this change.'`.
  Use `--provider` and `--model-id` together, or `--thinking-level` independently.
  Worktree selection scopes the queue; it does not sandbox Pi.
- **Storage** is private to the worktree path under
  `${XDG_STATE_HOME:-$HOME/.local/state}/codex-workspace/<worktree-id>/`.
  The ID includes the path and filesystem identities of the worktree and its
  Git directory. Switching branches keeps the queue. Replacing a checkout at
  the same path starts a separate queue and stops the previous local worker.
  Keep it outside the worktree. Prompts and responses can be sensitive.
  The CLI does not use the Bridge config, remote database or projects registry.
  Your usual Codex home is still used for authentication and Codex sessions.

### Queue and control a task

For background work, leave `gpt-repo delegate worker` running in one terminal.
In another terminal **in the same worktree**:

```bash
gpt-repo delegate submit 'Find the tests covering CLI argument handling.'
gpt-repo delegate list --limit 5
# Replace the value with the operationId from submit.
op='YOUR_OPERATION_ID'
gpt-repo delegate status "$op"
gpt-repo delegate wait "$op" --timeout 300
```

`submit` queues even without a worker. `wait` never starts work. Only one
foreground `run` or `delegate worker` can own the worktree at once. A foreground
run does not drain the queue. `--timeout` takes a positive number of seconds
(default 7200). A timeout stops a foreground `run`; timing out `wait` only
stops waiting. For Pi, `submit --timeout` sets the queued execution deadline.

While a task is active, use another terminal for the applicable action:

```bash
gpt-repo delegate pending "$op"
# For a question with key q, use the interactionId (not the operationId):
gpt-repo delegate reply YOUR_INTERACTION_ID '{"answers":{"q":["README.md"]}}'
gpt-repo delegate steer "$op" 'Focus on the parser tests.'  # live Codex turn only
gpt-repo delegate cancel "$op"                              # queued or live task
```

`pending` without an ID lists all pending interactions in this worktree.
Match the reply to the actual question or approval request. Prompt, reply JSON
and steering message can each be read from stdin with `-` (up to 200,000 characters).
Do not send credentials. Even when reading stdin, `reply` uses a durable worker
queue and rejects sensitive replies, including requests with a secret question.
Only a live, in-process interaction handler can accept a secret answer.

### Read the outcome

For `run` and `wait`, exit 0 means completion, 1 failure or interruption,
2 invalid input, and 124 timeout. A successful `submit` or `status` means the
request succeeded, not that the task passed.

If two commands first open the same worktree database together, the CLI
briefly retries startup **before** dispatch. A `CODEX_STATE_BUSY` error with
`details.category: "sqlite_busy"` and `details.startupRetries` means this
invocation could not start. It is not an empty `pending` result or proof
that an existing operation stopped. The CLI never retries dispatch.

For `status` and `wait`, read `executionObservation` before interpreting
`status: "running"`. A stored status is not a heartbeat. Check
`reconciliationState.trustedTerminal` for settlement and `interruptState`
for interruption progress. A cancellation request alone does not confirm a
stop. Terminal [execution evidence](../control-plane/docs/API_CONTRACT.md#observed-actions)
describes observed actions and test exits separately from the agent's report.

A completed task has `sessionResult.produced: true`. Its `source` is
`assistant`, `plan`, `tool` or `artifact`. `result` can be null even on success.
A settled empty attempt fails with `lastError: "no_session_result"`. Errors
and interruptions still win over partial output. A Pi command with
`promptDisposition: "handled"` is an acknowledgement, not a task result.
[Session delivery](../control-plane/docs/API_CONTRACT.md#session-results)
does not certify correctness or bypass Bridge's repository review.

## Remote access

Only the operator adds roots to MCP. No remote tool can register a path.
Keep the active Bridge config **outside every exposed root**, even a read-only
one. To expose this workspace, use an external config instead of the default
`bridge/config.local.toml`. If an old grant overlaps the config, remove it
with `mcp remove` or move the config before restarting. For example, set
the following in every Bash terminal:

```bash
export GPT_REPO_CONFIG="$HOME/.config/gpt-repo/config.local.toml"
```

Then grant read access to a specific checkout, validate, and check what a
client can see. Use an actual Git root in place of the example path.

```bash
gpt-repo mcp add /path/to/checkout --id example --mode read
gpt-repo mcp check
gpt-repo mcp list
printf '{}\n' | gpt-repo tools invoke repo_list_roots
```

`mcp add` creates the config if missing. `tools invoke` uses the same approved
roots even when run locally. To serve them, launch `gpt-repo mcp stdio` from
your MCP client or start `gpt-repo mcp http` (default `127.0.0.1:8787/mcp`,
no tunnel). For [ChatGPT connections](../bridge/docs/CONNECTION_OPTIONS.md)
expose **Bridge**, not the private control plane.

For [resumable file delivery](../bridge/docs/WRITE_WORKFLOWS.md#resumable-file-delivery)
use `repo_download_file` and `repo_upload_file` directly through MCP or
`gpt-repo tools invoke`. They use the repository's existing read and write
permissions. No runner or worker is needed.

### Presets and delegation

```toml
[[repos]]
repo_id = "app"
root = '/srv/app' # Windows literal: 'D:\Projects\app'
mode = "ship"

[repos.operations]
git_push_mode = "disabled"

[delegation_runner]
enabled = false
repos = ["app"]
max_concurrent_tasks = 1
```

`display_name` defaults to the ID. Explicit `writes` and `operations` fields
override preset defaults. Keep IDs, canonical roots and delegated project
IDs unique. CLI edits preserve comments in ordinary table layouts; if an
inline or unusual layout cannot be edited safely, edit manually and run
`mcp check`. Retry busy edits after the other writer finishes. After a crash,
verify no writer is running before removing a stale empty `<config>.lock` directory.

- `mcp add PATH --mode ship` registers the repo **and** grants delegation
  atomically. Read and write do not grant it. An already enabled Runner
  will include new members on restart.
- `mcp mode app ship` grants on a transition to ship; switching to read or
  write revokes. Review custom policies first: `--reset-overrides` discards
  explicit write and operations settings, including Git restrictions.
  Reapplying the same preset does not undo revocation.
- Only `delegation_runner.repos` confers membership. Hand-editing a mode
  never adds an ID. `runner remove app` revokes even for ship. `runner add app`
  explicitly enrolls a writable repo without changing its other permissions.

### Opt in to remote execution

A read-only repository cannot run queued Bridge tasks. For a **different**,
trusted checkout where you intend to allow writes, use:

```bash
gpt-repo mcp add /path/to/writable-checkout --id app --mode write
gpt-repo runner list
gpt-repo runner add app --enable
gpt-repo mcp check
```

`--enable` activates **all** runner members and records the absolute path to
`control-plane/dist/server.js` by default if no control plane is configured.
It does not start processes. Review the list
first. Bridge needs permission to write delegation artifacts. Codex's own
sandbox defaults to read-only. For a queued Codex task that needs to edit
project files, set `runner.sandbox` to `workspace-write` in its task payload.
To change the default for all such tasks, set
`CODEX_MCP_DEFAULT_SANDBOX=workspace-write` for the remote runner and worker.

Start `gpt-repo plane worker` and `gpt-repo runner start` in separate terminals
as the same user with matching runtime settings. Start or restart Bridge with
the same config. HTTP supports the existing delegation tools. For stdio use
`gpt-repo mcp stdio --enable-delegation` to add task prepare, write, status and cancel.
See [runner and Pi setup](../bridge/docs/SETUP.md#run-the-delegation-runner-daemon)
for the v3 task flow. A [prompt and explicit scope](../bridge/docs/WRITE_WORKFLOWS.md#delegation-v3-workflow)
suffice with a queued runner. Read `repo_agent_runs` for observed activity and
the final report; `runner cancel --repo app --run RUN_ID` records stop intent.
The [local accept/reject commands](../bridge/docs/DELEGATION_ARTIFACTS.md#observations-and-outcomes)
record a user decision independently of agent output, tests or commit permission.

To let one runner handle two independent repositories at once, set
`delegation_runner.max_concurrent_tasks` to `2` in the Bridge config and restart
the runner. The default is `1`. Tasks in the same checkout still run one at a
time. The worker's execution limits and project-wide locks still apply.

`gpt-repo runner remove app` removes execution access only and disables the
runner if the list becomes empty.
`gpt-repo mcp remove app`
removes both grants and disables the runner when removing its last member.
Neither cancels ongoing tasks. Restart long-lived processes after changes.

### Running builds

`gpt-repo plane status` compares installed artifacts to the HTTP Bridge's
health response, Runner supervisor and matching worker heartbeats. Run with
the same config, `PORT`, `GPT_REPO_HOST` and `GPT_REPO_ALLOW_EXTERNAL_BIND`
as the service. The CLI does not source service environment files. Check
`bridge.error` and `worker.error` for probe or protocol failures. Linux `plane status` also
shows systemd status. For remote checks request `include_builds: true` on
`repo_agent_runs` for an authorized repo. This queries the configured private
Plane MCP server, not a model. A newly started MCP server is not the worker.
With older Plane servers, only matching live worker heartbeats on the first
page are available. `worker.error: WORKER_PAGE_LIMIT` means the page was full:
reported identities are real, but the list may be incomplete.

Compare each component's `running` and `installed`: `current`, `restart_required`,
`mixed` or `unknown`. Missing evidence (e.g. old heartbeats or stdio-only
Bridge from the HTTP probe) is not a successful match. If a rebuild removes
or invalidates Bridge metadata, `installed` is null for Bridge and Runner;
their live identities still come from the processes. Top-level `mixed`
compares revisions (SHA, dirty flag and version) across roles, not build times,
and can be null when builds cannot be compared. Version queries alone describe
the installed binaries and require no config, Git, worker or database.

### Private control-plane administration

`gpt-repo plane admin print-config` generates a **private** MCP client
configuration for the enabled runner, not a configuration for public Bridge
clients. It uses the same Bridge config, runtime and state database as
`plane worker`; it never grants the current directory. Use `--config PATH`
or `GPT_REPO_CONFIG` to select the Bridge config. `plane admin init` installs
Codex hooks unless you supply `--skip-hooks`; `plane admin doctor` checks the
installation. None of these commands is needed for local delegation.

For `plane hooks`, `--config` refers to the hook installer’s own file, not
the Bridge config. Standalone administrators can still use
`codex-control-plane-mcp-admin` directly with their own roots and database.

## Migration

[JSON → TOML: preview, drain, convert, verify and roll back](config-migration.md).
Conversion requires the existing Plane database by default. Only for a never-initialized installation, add `--allow-missing-db` to `--write --confirm-idle`.
Do not switch live operations; steer routing depends on the config realpath.

| Previous entrypoint | Unified action |
| --- | --- |
| `gpt-repo add/remove/list/check/doctor` | `gpt-repo mcp add/remove/list/check/doctor` |
| `gpt-repo-local catalog/invoke`, `gpt-repo-stdio` | `gpt-repo tools catalog/invoke`, `gpt-repo mcp stdio` |
| `run-codex-runner` | `gpt-repo runner start` |
| `run-codex-task`, `run-codex-cancel` | `gpt-repo runner run --repo ID --run RUN_ID`, `gpt-repo runner cancel --repo ID --run RUN_ID` |
| `codex-control-plane-mcp-worker` | `gpt-repo plane worker` for Bridge; `gpt-repo delegate worker` for local prompts |
| `codex-control-plane-mcp-admin`, `codex-control-plane-mcp-hooks` | [`gpt-repo plane admin`, `gpt-repo plane hooks`](#private-control-plane-administration) |
| Linux `plane` service helper | [`gpt-repo plane service`](../bridge/docs/SETUP.md#ubuntu-short-local-service-commands) |

- Existing binaries remain available. `runner run` progresses an approved
  Bridge run, not a new prompt. `runner cancel` records a stop request for the
  lease holder. For a new local prompt use `delegate run`.
- Remote config precedence: `--config PATH`, `GPT_REPO_CONFIG`, legacy
  `REPO_READER_CONFIG`, then `bridge/config.local.toml` in the installation.
  A lone `config.local.json` remains supported. If both exist, select one explicitly.
  Keep absolute, unique repo roots. Use `mcp check` before restarting.
- The unified runner and worker use the enabled subset of Bridge repos,
  not a second registry. Their default database is
  `~/.local/state/codex-workspace/bridge/<config-path-digest>/operations.sqlite3`.
  Without a migrated `state_id`, moving the config changes the default. Finish live work before switching;
  to reuse an existing compatible database set the same absolute
  `CODEX_MCP_STATE_DB` and `CODEX_HOME` on both sides. Do not assume queued
  work from different grants will replay.

### Switch an existing control plane to Node

1. Let active turns finish, then stop the runner, workers, and old MCP clients.
   Keep the existing SQLite database, Codex home, Bridge config path and project
   bindings. Do not run old and new executors against the same queue at once.
   Local queues still use the original Git worktree identity.
2. Follow the [root setup](../README.md#start-from-a-checkout) to install the
   workspace and build **both** modules. No virtual environment is needed.
   Unset old `CODEX_WORKSPACE_PLANE_BIN` and `GPT_REPO_PLANE_WORKER` overrides
   pointing into `.venv`. The default CLI uses its own Node executable and the
   sibling `control-plane/dist/` scripts, not scripts from the task checkout.
3. Replace any saved `delegation_runner.control_plane.executable` with the
   **absolute path to `control-plane/dist/server.js`**. Use a single path, not
   `node ...` or `worker.js`. Enabling the runner again does not overwrite
   a saved path. Run `gpt-repo mcp check` and regenerate any private Bridge MCP
   client config with `gpt-repo plane admin print-config`. Standalone
   [control-plane clients](../control-plane/README.md) keep their own settings.
4. If you use the Bridge journal hooks, rerun `gpt-repo plane admin init`
   with the original configuration to replace legacy journal commands.
   For a custom installation, rerun `gpt-repo plane hooks install` with
   the original `--codex-home`, `--state-db` and any custom hook paths.
   Review and update or reinstall [systemd units](../bridge/docs/SETUP.md#ubuntu-short-local-service-commands)
   that reference the old executables. Restart the worker before the runner,
   then reconnect clients and check existing operations before submitting more.

For a separate installation, `CODEX_WORKSPACE_PLANE_BIN` must name an
absolute directory of the matching `codex-control-plane-mcp*` executables
(`.exe` on Windows), **not** the compiled `dist/` directory. The runner’s
configured server path is independent of this override.
