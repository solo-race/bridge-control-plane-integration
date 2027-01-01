# Setup

This guide gets a local GPT Repo MCP (`gpt-repo-mcp`) server configured for approved repositories. For ChatGPT Developer Mode connection steps, see [CHATGPT_CONNECT.md](CHATGPT_CONNECT.md). For tunnel choices, see [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md).

For **local task execution** without an MCP client, server or registration,
start with the [workspace quickstart](../../README.md#run-a-local-task).
The repository grants below apply to Bridge tools, not `gpt-repo delegate`.

## Requirements

- Node.js 24.2+ with Corepack for the workspace checkout (current Node 24 LTS recommended)
- git
- ngrok for the built-in `pnpm run connect` convenience tunnel, or another HTTPS tunnel for manual setup
- ChatGPT account with Developer Mode access

ChatGPT cannot call `localhost` directly. The fastest OSS setup is `pnpm run connect`, which starts the local MCP server, starts or reuses ngrok, and prints a temporary public HTTPS URL ending in `/t/<random-token>/mcp`.

## Install ngrok from zero

Use this section if you have never installed or used ngrok before. GPT Repo MCP uses the ngrok Agent CLI to expose your local MCP server on a temporary HTTPS URL for ChatGPT.

### 1. Create an ngrok account

Create a free ngrok account in the ngrok dashboard. After signing in, open the dashboard setup page. The dashboard shows a one-time account connection command for your machine.

### 2. Install the ngrok Agent CLI

macOS with Homebrew:

```bash
brew install ngrok
```

Debian/Ubuntu Linux:

```bash
curl -sSL https://ngrok-agent.s3.amazonaws.com/ngrok.asc \
  | sudo tee /etc/apt/trusted.gpg.d/ngrok.asc >/dev/null \
  && echo "deb https://ngrok-agent.s3.amazonaws.com buster main" \
  | sudo tee /etc/apt/sources.list.d/ngrok.list \
  && sudo apt update \
  && sudo apt install ngrok
```

Windows:

Install ngrok from the Microsoft Store or from the ngrok download page, then open PowerShell or Terminal.

### 3. Verify ngrok is installed

Run `ngrok help`. If this prints ngrok help text, the CLI is available on your PATH.

### 4. Connect ngrok to your account

Copy the account connection command from your ngrok dashboard and run it once in your terminal. Do not commit the account value from that command to this repo or paste it into ChatGPT.

### 5. Use ngrok through GPT Repo MCP

After ngrok is installed and connected to your account, use the normal quickstart: `pnpm run connect`.

`pnpm run connect` starts the local MCP server on port `8787`, starts or reuses ngrok, and prints the ChatGPT connector URL ending in `/t/<random-token>/mcp`. You do not need to run `ngrok http 8787` yourself unless you are following the manual tunnel flow.

## Install

Install both modules once from the workspace root with the pinned pnpm version.
Build the sibling control plane for local delegation and the runner, then stay
in `bridge/` for the remaining commands. Use `corepack pnpm` in place of
`pnpm` if the pnpm shim is not on your PATH.

```bash
corepack pnpm install --frozen-lockfile
corepack pnpm --dir control-plane run build
cd bridge
```

## Build

Run `pnpm run build`. Before a release or packaged deployment, run
`pnpm run verify:dist` to rebuild and check the built HTTP, stdio, local CLI
and runner entrypoints.

### Install the CLI from a local archive

From `bridge/`, run `pnpm pack` after installing dependencies. Packing runs
the build so the archive includes the CLI entrypoints. Install it in the
project that will call the CLI, for example:

```bash
npm install /absolute/path/to/gpt-repo-mcp-0.2.0.tgz
npm exec -- gpt-repo list --config /absolute/path/to/config.local.json
```

Keep your actual config outside the archive and pass its path explicitly.
The Bridge archive does not include the control plane. Use the
[workspace checkout](../../README.md#start-from-a-checkout) for the bundled
delegation commands, `pnpm run connect` and the optional systemd service
recipe below.

## Create Local Config

Run `cp config.example.json config.local.json`. This creates a valid empty local config with no approved repositories. `config.local.json` is ignored by git and should stay uncommitted.

## Add A Repository

```bash
pnpm run add -- /path/to/your/repo
```

The CLI adds the first approved local repository root to the empty `config.local.json`. It prompts for a permission mode when stdin is interactive: `read`, `write`, or `ship`. Non-interactive runs default to read mode.

Use explicit mode flags when you want predictable setup:

```bash
pnpm run add -- /path/to/your/repo --mode read
pnpm run add -- /path/to/your/repo --mode write
pnpm run add -- /path/to/your/repo --mode ship
```

Permission mode summary:

| Mode | Effect |
| --- | --- |
| `read` | Read-only repository tools; writes and local operations stay disabled. |
| `write` | Read tools plus broad repo-local writes guarded by hard denied paths, secret checks, path sandboxing, and size limits. |
| `ship` | Same write policy as `write`, plus validation, local branch creation, stage, commit, recover, cleanup, and explicit Git fetch, pull, and push. |

New `ship` registrations set `operations.git_branch_enabled` to allow creating a
branch at the current tip in the registered checkout. Existing registrations
do not gain this permission on upgrade. No mode grants worktree creation.

### Git remote setup

Register the Git worktree root. Use Git 2.41+ for Git sync: named fetches
and pulls use `fetch --porcelain` to confirm the exact branch and commit.
Default pulls also preview the merge with `merge-tree --write-tree`.
Use a configured remote (default `origin`) and make sure Git can authenticate
non-interactively as the account running Bridge.
For GitHub over HTTPS, for example, sign in locally with `gh auth login` and
configure the helper with `gh auth setup-git`. Do not send credentials in
tool calls. Git and the remote host handle authentication.

Existing `ship` configurations already enable [Git sync](TOOL_SURFACE.md#sync-git).
For manual configurations, this means `enabled`, `git_stage_enabled`,
`git_commit_enabled`, and `cleanup_enabled` are all true under `operations`. Check
`repo_policy_explain` → `operations.git_remote_available` (reported capability)
and `operations.git_push_mode`. In a ship repository the latter defaults to
`normal`. Set it to `disabled` to keep fetch, pull and local commits without
push, or to `force-with-lease` to additionally permit a separately requested,
lease-checked rewrite. It never grants remote access outside ship mode.

## List Repositories

Run `pnpm run list`. Use the listed `repo_id` in prompts such as:

```text
Use GPT Repo MCP. Give me a project brief for <repo_id>.
```

## Remove A Repository

Run `gpt-repo mcp remove <repo_id>` or `pnpm run remove -- <repo_id>`.
This removes runner membership too and disables the runner if that was its
last member. It does not cancel existing tasks. Restart the MCP server, runner
and worker to apply configuration changes.

## Check Config

Run `pnpm run check:config`.

Configuration objects are strict at every level. Unknown top-level, repository,
write-policy, operations-policy, and limits fields are rejected so a misspelled
permission or limit cannot silently fall back to its default. Correct the
reported key before using `add`, `list`, `check`, `doctor`, or starting the
server.

## Repository-owned validation profiles

A repository can declare canonical allowlisted `make` targets under its `operations` config. Declared profiles take precedence over npm and pytest detection:

```json
{
  "operations": {
    "enabled": true,
    "validation_enabled": true,
    "validation_profiles": {
      "test": { "runner": "make", "target": "test" },
      "lint": { "runner": "make", "target": "lint" },
      "typecheck": { "runner": "make", "target": "typecheck" },
      "smoke": { "runner": "make", "target": "smoke" },
      "all": { "runner": "make", "target": "verify" }
    }
  }
}
```

Targets are schema-allowlisted and executed directly as `make <target>` without a shell. Output is streamed and only a bounded tail is retained. Existing configs without `validation_profiles` remain valid.

## Doctor

Run `pnpm run doctor`. The doctor command checks config validation, package scripts, ngrok availability, tunnel state, port `8787`, and git status without dumping raw config or secrets. Run it after adding a repository for full green status. Before adding a repository, the empty starter config still validates and doctor may report `WARN config has no repositories`.

## Quickstart: Start MCP And Built-In Tunnel

Use the built-in convenience path first: `pnpm run connect`.

This starts the local MCP server and tries to use or reuse ngrok. It should print:

```text
ChatGPT MCP URL: https://<ngrok-host>/t/<random-token>/mcp
```

Paste the exact printed URL into ChatGPT Developer Mode connector settings. The random path token is guess-resistance only, not authentication. Anyone with the full URL can reach the endpoint while the tunnel is running. Treat public tunnel URLs as temporary local development endpoints and stop them between sessions.

## Manual Tunnel Setup

Use `pnpm run mcp` when you want to run the local server yourself and expose port `8787` through your own HTTPS tunnel, reverse proxy, or network setup:

```bash
pnpm run mcp
```

`pnpm run mcp` starts only the local MCP server on `127.0.0.1`. It does not start a tunnel and does not generate a public path token by itself.

For a manual public tunnel, start the MCP server with an explicit random public path value. See [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md) for the advanced environment-variable form.

Then start a tunnel in another terminal with `ngrok http 8787` or `cloudflared tunnel --url http://localhost:8787`.

Use `https://<public-host>/t/<that-token>/mcp`.

You can also use `pnpm run tunnel` to start only the bundled ngrok command for local debugging.

## Optional Windows process helpers

From `bridge/` in PowerShell, review the machine-specific paths in
`scripts/mcp.config.ps1` before using `scripts/start-mcp.ps1`,
`scripts/status-mcp.ps1` or `scripts/stop-mcp.ps1` with a built server.
The optional `scripts/install-mcp-autostart.ps1` **replaces and starts** the
configured scheduled task (default `ChatCodexBridge`). It runs at the current
user's logon with highest privileges. Only install it intentionally from a
trusted location; it is not part of normal setup.

To reproduce the Windows CI check with Node.js on PATH, run
`pwsh -NoProfile -File .\tests\windows-mcp-process.test.ps1`. It exercises
start, status, stop and stale PID handling with temporary Node processes,
without installing the scheduled task.

## Launch As A Local Stdio MCP Server

`pnpm run build` also produces `dist/cli/stdio-mcp.js`, a native stdio MCP
server for local MCP clients. It needs no tunnel, port, or public URL: it
serves the reviewed default tool tier as MCP JSON-RPC on stdin/stdout and exits
when stdin ends.

Run the built entrypoint directly to check that it bootstraps:

```bash
GPT_REPO_CONFIG=./config.local.json node dist/cli/stdio-mcp.js
```

Point a local MCP client at the same entrypoint, or at the `gpt-repo-stdio` bin
when the package is linked or installed:

```json
{
  "mcpServers": {
    "gpt-repo-mcp": {
      "command": "node",
      "args": ["<install-root>/dist/cli/stdio-mcp.js"],
      "env": { "GPT_REPO_CONFIG": "<path-to-config.local.json>" }
    }
  }
}
```

Without `GPT_REPO_CONFIG` or `REPO_READER_CONFIG`, the process falls back to
`config.local.json` beside the installed package. Approved roots, permission
modes, and all path, secret, write, validation, and Git policy checks apply
exactly as they do over HTTP. See
[Inspect exact schemas](TOOL_SURFACE.md#inspect-exact-schemas) for the full
client configuration and schema discovery.

### Local Pi review from SpineCodex

For **MCP delegation** from a local client, use
`gpt-repo mcp stdio --enable-delegation`, or change the client example above to:

```json
{
  "command": "node",
  "args": ["/opt/bridge/dist/cli/connect-gpt.js", "mcp", "stdio", "--enable-delegation"],
  "env": { "GPT_REPO_CONFIG": "/opt/bridge/config.local.json" }
}
```

Use the **same absolute config file** for both `gpt-repo runner start` and
`gpt-repo plane worker` via `--config /opt/bridge/config.local.json`.
[Enable the runner](#run-the-delegation-runner-daemon)
for the same repo ID and checkout and [configure Pi](#queue-a-new-pi-task).
Even a read-only review needs writes for task artifacts under
`.chatgpt/codex-runs/`. Stdio uses that existing queue; only the separate
runner and Control Plane execute work. The flag adds just
`repo_prepare_codex_task`, `repo_write_codex_task`, `repo_agent_runs`,
`repo_agent_operation`, `repo_codex_review` and `repo_cancel_codex_task`
to the default tools. It grants no permissions.

Ubuntu acceptance, in one SpineCodex session:

1. Stop the HTTP bridge and tunnel. Leave the local runner and Control Plane
   worker running. Connect over stdio and check the six additional tools.
2. Preview a new review with `repo_prepare_codex_task` and
   `"runner":{"mode":"queued","requested_runner":"pi_rpc"}`. Name the files to
   inspect in the prompt, give a narrow `authorization_scope` and forbid edits.
   Request a natural-language report. After host approval, submit the task and
   previewed `run_id` with `repo_write_codex_task`.
3. Poll `repo_agent_runs` using the returned payload. Check
   `run.status.runner` is `pi_rpc`, `run.effective_status` is `completed`, and
   `run.result_presence.reviewable` is true. Read `run.status.execution.report`
   and use `repo_codex_review` for the frozen evidence. Return the actual findings in that session and
   verify the run ID and no source changes.
   A task ID or completion status alone is not a pass.

## Run The Delegation Runner Daemon

The optional `gpt-repo runner start` command progresses approved Delegation v3
`queued` runs for the repositories you opt in. Delegation has been verified
on Linux. The runner is a separate local process: no public MCP tool starts,
configures, or cancels it.

Follow the [unified runner setup](../../docs/cli.md#opt-in-to-remote-execution)
to grant access and start both processes. In a checkout, replace `gpt-repo`
with `node dist/cli/connect-gpt.js` from `bridge/`. The runner configuration
can also be edited directly:

```jsonc
{
  "repos": [
    {
      "repo_id": "my-repo",
      "display_name": "My Repo",
      "root": "/absolute/path/to/my-repo",
      "writes": { "enabled": true }
    }
  ],
  "delegation_runner": {
    "enabled": true,
    "provider": "codex_app_server",
    "repos": ["my-repo"],
    "max_concurrent_tasks": 1,
    "control_plane": {
      "executable": "/absolute/path/to/codex-workspace/control-plane/dist/server.js",
      "call_timeout_ms": 30000
    },
    "scan_interval_ms": 15000,
    "poll_interval_ms": 5000,
    "heartbeat_interval_ms": 30000,
    "supervisor_stale_after_ms": 120000
  }
}
```

```bash
# Separate terminals, same config:
gpt-repo plane worker --config ./config.local.json
gpt-repo runner start --config ./config.local.json
```

`run-codex-runner --config` (or `node dist/runner/main.js --config`) uses the
same Bridge binding as `gpt-repo runner start`. An explicitly conflicting
`CODEX_WORKSPACE_BRIDGE_CONFIG` is an error. Start the worker with
`gpt-repo plane worker --config` or set that variable to the same absolute
config path for the worker binary. Use absolute repository roots and enable
artifact writes for each runner member. Both processes must use the same
`CODEX_HOME`, runtime config and state DB overrides (absolute paths); without
a DB override the Plane uses a database specific to the Bridge config.

Behavior worth knowing before you start it:

- Missing configuration, or `enabled: false`, keeps automatic consumption off:
  the process reports `{"status":"disabled",...}` and creates nothing.
- `repos` is the repository opt-in list; every other field is a shared runtime
  setting. `--control-plane` may supply the executable only when the
  configuration omits it, and a conflicting value is rejected instead of
  silently preferred.
- The control-plane executable path must be absolute. Bridge runs a readable
  `.js`, `.mjs` or `.cjs` entrypoint with its own Node executable; it launches
  a native executable directly. Configure the server, not the worker or a
  command line. MCP client mode and the
  inherited environment allowlist are fixed in code: no shell, command array,
  arbitrary root, or environment dictionary is configurable. The runner always
  forces `CODEX_MCP_EXECUTION_MODE=client`, and `CODEX_MCP_PERMISSION_MODE` is
  part of that inherited allowlist, so `CODEX_MCP_PERMISSION_MODE=inherit` in
  the runner's own environment reaches the MCP client it starts and lets Codex
  resolve permissions from the task working directory, Codex configuration, and
  session history. Set the same value for the worker, and switch modes only
  after pending work is finished.
- Configuration is read once at startup; restart the process to apply changes.
- Start the matching Worker before the Runner. For each new Codex or Pi task,
  the Runner waits up to three seconds (less for short runtime budgets) for
  a fresh, compatible Worker. Each read-only probe gets at most one second.
  Retryable timeouts and SQLite contention share the original three-second
  limit with all other probes and poll delays. A recorded stop takes priority,
  including during a failed probe or between attempts. If no compatible Worker
  appears, the **unsubmitted** run fails with `CODEX_WORKER_UNAVAILABLE`;
  if the probe itself keeps failing, it reports `RUNNER_WORKER_CHECK_FAILED`.
  A full Worker is still compatible: its slot and resource queues apply.
  After a lost submission receipt, the Runner looks up the original request
  only. A missing record in another database is not proof that work stopped.
- For a local failure, inspect `last_failure.category`: `sqlite_busy` reports
  state DB contention (with `lock_wait_ms` and `db_retry_count` when measured),
  `timeout` a call deadline, `mcp_protocol` a protocol error, and
  `process_exit` a lost MCP process. The Runner retries a new submission once
  with the same ID only when the Plane confirms it did not commit. An
  interrupted call, even one that timed out, is not that confirmation.
- `delegation_runner.max_concurrent_tasks` limits active tasks across the
  daemon. It must be a positive safe integer and defaults to `1`. Set it to
  `2`, for example, to let two independent repositories progress at once.
  Tasks in the same checkout stay serialized to isolate Git and review evidence.
  A run waiting for `repo_write_agent_reply` or retrying a control-plane
  connection keeps its slot. Other free slots can still take work.
- Stopping the daemon is not cancellation. It releases only its own run leases,
  leaves the upstream task and the central worker untouched, and never interrupts a
  turn. To ask a run to stop, use `run-codex-cancel` below: it records the
  request, and the lease-holding runner process is what acts on it.
- An unreachable control plane is never evidence about the work. A transient
  failure to reach it keeps the run non-terminal inside one bounded 15-minute
  recovery window: the first failure records the window's absolute end and
  schedules a doubling retry delay, from two seconds up to one minute, and every
  later failure preserves both. The episode lives on that run's attempt record,
  so a restart resumes the same window instead of opening a new one. A window
  that expires with no authoritative upstream answer ends the run as `unknown`
  with the bounded `RUNNER_RECOVERY_EXHAUSTED` diagnostic, published in the
  supervisor record: the operation binding and the episode stay in place, and
  nothing is resubmitted. That same window expiry blocks the repository durably:
  while the record lists the ended run under `blocked_run_ids`, no pass admits
  replacement work against that repository, and only the operator's
  `--clear-admission-block` reconciliation below removes the id. Upstream's own
  repair or restart guidance is recorded
  as the bounded `RUNNER_RECOVERY_GUIDANCE_REJECTED` diagnostic and is never
  executed.
- Each configured repository publishes bounded supervisor evidence that
  `repo_agent_runs` reports as readiness, liveness, and upstream status. A second
  daemon refuses to overwrite a live publisher's state, and a stale or exited
  publisher is replaced without waiting out the staleness window.
- `repo_agent_runs` remains the inspection boundary: queue state, structured
  questions, the supervisor view, and `repo_write_agent_reply` keep working while
  all execution stays in the separate local process.

### Set permissions for a queued Codex task

In the `repo_write_codex_task` payload, request permissions for this run:

```json
{"runner":{"mode":"queued","requested_runner":"codex_app_server","sandbox":"workspace-write","approval_policy":"on-request"}}
```

Both options are optional. `sandbox` accepts `read-only`, `workspace-write`,
or `danger-full-access` (no Codex sandbox). `approval_policy` accepts `on-request`,
`on-failure`, `untrusted`, or `never`. Omit either to use the runtime's defaults.
The default is inheritance unless local defaults are configured. Even with
`CODEX_MCP_PERMISSION_MODE=inherit`, explicit fields override inherited defaults.
Set the same optional comma-separated `CODEX_MCP_ALLOWED_SANDBOXES` and
`CODEX_MCP_ALLOWED_APPROVAL_POLICIES` on the client and worker to limit them.
An excluded setting or an unconfirmed explicit override fails before model input.
The App Server still enforces its local policy. Runtime permissions do not grant
Bridge any new paths, Git capabilities or operating-system privileges.

For a deployment that must prevent unapproved worktree changes, enforce the
restriction in Codex, not by matching Git commands in approval prompts. Use a
working OS sandbox with `workspace-write` or `read-only`, keep the Git
metadata (including the common Git directory of a linked checkout) protected,
and limit writable roots to the checkout and required scratch locations. Use
`on-request` with `approvals_reviewer = "user"`; review the requested action
and any expanded filesystem access before granting it. Decline requests that
would manage worktrees or whose effects cannot be determined. Legitimate Git
operations that need to write protected metadata can use a one-time approval.

Use [Codex administrator requirements](https://developers.openai.com/codex/config-reference)
to restrict sandbox modes and approval reviewers; make sure other enabled
tools or MCP servers cannot write those paths outside that boundary. Full
Access and inherited unrestricted policies do not provide this protection.
Bridge does not attest the host sandbox or apply Codex permissions to Pi.

### Queue a new Pi task

Use a Pi-capable Control Plane with Pi project lookup by working directory for both the
Runner's MCP client and the Worker. Set `CODEX_MCP_PI_BINARY` to the absolute
path of a trusted Pi RPC executable in both environments. The Worker runs Pi;
Pi tasks do not require a Codex login.

The Runner passes the repository's real path as `cwd`. In the unified setup
the worker binds that exact directory from the Bridge runner list. No second
project registry is needed. The project ID defaults to `repo_id`;
`repos[].pi_project_id` overrides it for the shared worker. Every runner member
needs a unique project ID, even if it only runs Codex. For example, if one
member uses its default ID `app`, another cannot set `pi_project_id` to `app`.
Run `gpt-repo mcp check` after editing the list or overrides.
For a standalone control plane, use the registered project ID and matching root.
`delegation_runner.provider` accepts `codex_app_server` or `pi_rpc` and identifies
the idle supervisor. Each task chooses its backend through `requested_runner`.

In the normal `repo_write_codex_task` payload for `repo_id: "my-repo"`, set:

```json
{"runner":{"mode":"queued","requested_runner":"pi_rpc"}}
```

Omit model options to keep Pi defaults. To override, add `provider` and
`model_id` together, and/or `thinking_level` by itself. Bridge queues new Pi
tasks without falling back to Codex. Use `repo_agent_runs` with
the returned `run_id` to check execution. Use `repo_codex_review` over HTTP
to inspect the frozen evidence, or [read the report over stdio](#local-pi-review-from-spinecodex);
upstream completion alone is not acceptance.

### Manage Runner repositories

After building, use the installed `gpt-repo` CLI to manage the opt-in list. Pass
the same config file the Runner uses:

```bash
gpt-repo runner add my-repo --config ./config.local.json
gpt-repo runner list --config ./config.local.json
gpt-repo runner remove my-repo --config ./config.local.json
```

From a checkout, replace `gpt-repo` with `node dist/cli/connect-gpt.js`. Without
`--config`, the CLI checks `GPT_REPO_CONFIG`, then `REPO_READER_CONFIG`, then
`config.local.json` in the Bridge installation.

Register the repository first (see [Add A Repository](#add-a-repository)). It
must have `writes.enabled: true` and a write policy that allows the prompt and
manifest under `.chatgpt/codex-runs/<run_id>/`. The standard
`write` mode permits those paths; `ship` mode is not required. `runner add`
never changes repository write permissions.

`runner list` shows the IDs in `delegation_runner.repos`. By default, adding or
removing an ID changes only that list. `gpt-repo runner add my-repo --enable`
also enables **all** listed IDs and sets the sibling control-plane server
path if missing. It does not replace an old virtual-environment path.
Follow the [Node migration steps](../../docs/cli.md#switch-an-existing-control-plane-to-node)
before restarting an existing installation.
`runner remove` does not unregister the repository from GPT Repo MCP, cancel
runs, or delete task history. These commands never start or restart services.
After a change, restart the runner, worker and MCP server. An enabled runner
needs at least one ID; set `delegation_runner.enabled` to `false` if removing
the last member with `runner remove`.


### Ubuntu: short local service commands

The optional Linux `scripts/plane.mjs` helper installs two independent
systemd user services. It does not start, stop, or enable anything during
installation. Use an already configured control-plane worker and the same
state paths as your existing foreground setup. Run the helper as the account
that will own the services, from a session with a working `systemctl --user`
connection; do not run it with `sudo`. A user-bus connection error means
systemd could not manage the units, not that the runner configuration failed.

1. [Build both modules](../../README.md#start-from-a-checkout). Enable
   `delegation_runner` in the existing repo config, including the absolute
   path to the control-plane MCP server.
2. Create a private systemd environment file (outside Git), using the exact
   values from your working worker/client setup. At minimum set absolute
   `CODEX_HOME` and `CODEX_MCP_STATE_DB`; include the existing
   runtime config path, Codex binary, and
   `CODEX_MCP_PERMISSION_MODE=inherit` when your setup uses permission
   inheritance. With native Permission Profile inheritance, use the compatible
   Control Plane client and worker from the same fork. Use systemd
   `EnvironmentFile` assignments with literal values, not shell commands,
   `export`, or shell expansion such as `$HOME` and `~`.
   If the control-plane client cannot write its default log, set
   `CODEX_CONTROL_PLANE_MCP_LOG` to an absolute writable file here.
   Do not create a new state database merely to install the services.
   Keep this file owner-readable only (`chmod 600`).
3. Stop any previously started foreground worker/runner after their current
   work is finished. Run `gpt-repo plane service install /absolute/path/to/runtime.env`
   to install both units with the same Bridge binding. The unified CLI locates
   the worker at `control-plane/dist/worker.js` or in `CODEX_WORKSPACE_PLANE_BIN`,
   unless `GPT_REPO_PLANE_WORKER` specifies an absolute worker path.
   The standalone `node scripts/plane.mjs install` command also pins this
   binding in both units after loading the env file. Put the worker on PATH or set
   `GPT_REPO_PLANE_WORKER` to its installed absolute executable path.
   The config comes from `GPT_REPO_CONFIG`, its legacy alias, or
   `bridge/config.local.json`. The installer links `~/.local/bin/plane`; ensure that
   directory is on your shell PATH. The service uses the Node executable and
   PATH captured at install time (unless the environment file overrides PATH);
   it does not source interactive shell startup files.

The installer does not overwrite an existing unit with different content.
After draining work and stopping both services, inspect the worker and runner
units for stale executable paths. The bundled worker now runs via the absolute
Node executable followed by the absolute `control-plane/dist/worker.js` path.
Update the units explicitly or back them up and move them aside before
reinstalling with the same environment file. Run `systemctl --user daemon-reload`
after manual changes, then start the worker before the runner.

Daily commands:

| Command | Effect |
| --- | --- |
| `plane start` | Start worker, then runner |
| `plane stop` | Stop runner, then worker |
| `plane status` | Inspect both systemd units |
| `plane logs` | Read the last 100 combined journal entries |
| `plane enable` / `plane disable` | Enable/disable login startup, without changing current runtime state |

These are user services, not system-wide services. For startup without a login
session, explicitly configure user lingering if desired. Use
`repo_agent_runs` for application-level runner/worker readiness; systemd's
active state only describes the process. Stopping the worker can interrupt a
live Codex turn; it is not a pause/resume operation. Stop the runner alone
with `systemctl --user stop gpt-repo-plane-runner.service` when you need to
leave the worker and active operation running. To remove the integration, stop
and disable both units, remove the two unit files and the owned `plane` symlink,
then run `systemctl --user daemon-reload`. Keep the shared environment and
state database unless intentionally retiring that runtime. Resume needs the
existing Codex home, control-plane database, and task working directory;
restarting the runner does not recover an interrupted worker turn by itself.

### Read-only service logs

Start with [`repo_agent_runs`](TOOL_SURFACE.md#repo_agent_runs). Its
`last_failure` identifies the latest failed runner call, even after recovery.
For more context, enable [`repo_service_logs`](TOOL_SURFACE.md#repo_service_logs)
by setting `GPT_REPO_SERVICE_LOGS=1` in the **Bridge** environment before
startup. Leave it unset on shared endpoints: every connected caller can
read these host-wide diagnostics. No repository permission or service
configuration is changed. Native stdio MCP does not expose this tool.

| `service` | Linux: systemd user unit | Windows: active log files |
| --- | --- | --- |
| `bridge` | `gpt-repo-bridge.service` | `bridge/.runtime/mcp.stderr.log` and `mcp.stdout.log` |
| `runner` | `gpt-repo-plane-runner.service` | `bridge/.runtime/runner.stderr.log` |
| `worker` | `gpt-repo-plane-worker.service` | `$HOME/.codex-control-plane/worker.log` |

**Linux:** Bridge must be able to read the same user's journal with
`journalctl --user`. The [service helper](#ubuntu-short-local-service-commands)
installs the Runner and Worker units only. To read Bridge logs, run Bridge
under the unit name above and send its output to journald. A foreground
process outside a unit will not populate that unit's journal. The standalone
Worker sends selected lifecycle, process, RPC and steer events to journald,
not its entire diagnostic file.

**Windows:** Use the [Bridge process helper](#optional-windows-process-helpers)
with its runtime directory set to `.runtime` under the Bridge package. In
the Worker environment, set `CODEX_CONTROL_PLANE_MCP_LOG` to the Worker
path above as in the [Worker setup](../../control-plane/README.md). For a
different location, set the same absolute path in both Worker and Bridge.
For an already configured Runner, start it from `bridge/` with stderr
redirected, instead of starting a second instance:

```powershell
New-Item -ItemType Directory -Force .runtime | Out-Null
Start-Process node -ArgumentList 'dist/runner/main.js --config config.local.json' `
  -RedirectStandardError .runtime/runner.stderr.log
```

The reader consumes complete lines in the active files, not rotated backups.
An exact `run_id` matches only entries containing that ID, not all activity
around a run. Without `since`, a tail scans up to 1,024 journal entries
or 256 KiB per file. For earlier records, set `since` and continue with
`next_cursor`; retain the cursor at the end to poll for newly written lines.

### Record A Stop Request For One Run

Call `repo_cancel_codex_task` with `{"repo_id":"my-repo","run_id":"2026-09-16T090000Z-my-run"}`
or use the unified CLI:

```bash
gpt-repo runner cancel --repo my-repo --run 2026-09-16T090000Z-my-run
```

Both require a queued v3 Codex or Pi run, enabled runner membership and
permission to write stop intent. They also cover unclaimed queue entries.
The separate legacy entrypoint remains available:

```bash
node dist/cli/run-codex-cancel.js --config ./config.local.json --repo my-repo --run 2026-09-16T090000Z-my-run
# or, when the package is linked or installed:
run-codex-cancel --config ./config.local.json --repo my-repo --run 2026-09-16T090000Z-my-run
```

The command prints exactly one JSON line describing what it did:

- `"cancel_state":"requested"` for an eligible outstanding run. The bounded
  stop intent is written to that run's `runner.cancel.json`.
- `"cancel_state":"already_terminal"` for a run that already finished. Nothing
  is written.
- Only the standalone legacy CLI returns `"cancel_state":"not_submitted"`
  without writing anything for an unclaimed or pending run.

Once the lease-holding runner has acted on a reported intent, the same command
reports the durable state it left behind: `"cancel_state":"acked"` once its
bounded interrupt was acknowledged (acknowledgment is transport evidence, not
termination, so the run keeps being observed), and
`"cancel_state":"unresolved"` once its bounded interrupt attempts were spent
without an acknowledgement — nothing further is sent, the run keeps being
observed, and nothing is deleted.

Recording the request is the whole local effect:

- It never contacts the upstream worker, never interrupts a turn, and never
  writes run lifecycle status. The lease-holding runner process acts on the
  recorded intent.
- It never acquires, refreshes, or releases a run lease, and it works whether or
  not one is present. The `lease` field only reports `live`, `stale`, or `none`.
- Repeating the command is idempotent: the first request wins, so later requests
  return the same `requested_at` without a second artifact write.
- `repo_agent_runs` shows delivery in `run.cancel` and Plane interruption
  timestamps in `run.control_plane.interruptState`. Use
  [`repo_agent_operation`](TOOL_SURFACE.md#repo_agent_operation) with
  `run.operation_id` for Worker claim, dispatch, ACK and effect evidence.
  The private stop record is
  hidden from generic read, search, tree, status and diff views.

What the lease-holding runner does with a recorded intent:

- A run with a bound operation sends a bounded `codex_interrupt_turn` only
  for that operation: up to three attempts for manual cancellation, or at most
  one for an expired runtime budget. For a Codex budget stop the Bridge waits
  until the operation reports its own thread and turn, then targets both IDs.
  The acknowledgement is kept as durable evidence (`state:
  "acked"` with its `command_id`); an acknowledgement is transport evidence, not
  termination, so the run stays observed either way.
- An intent whose attempts were spent without an acknowledgement becomes
  `unresolved` and reports the bounded `RUNNER_CANCEL_UNRESOLVED` diagnostic. It
  is not retried automatically, and the run still ends only on upstream evidence.
  An operator can still request manual cancellation after an unresolved
  automatic budget interrupt.
- The terminal is the recorded reason's: an interrupted turn records `interrupted`
  for `cancel_requested` and `timed_out` for `runtime_budget_exhausted`, while an
  observed upstream completion or failure keeps its existing mapping.
- A run that provably never reached upstream - no operation binding and no
  submission checkpoint - is closed locally as `interrupted` or `timed_out`
  without any upstream call. A run whose submission may have reached upstream
  is instead re-converged onto its operation and ends only on upstream
  evidence, and a run with a recorded intent never consumes a public reply.
  Nothing is deleted: the intent and the operation binding stay as evidence.

### Runner time limits

Omit `runner.max_runtime_ms` to run without a Bridge runtime cutoff.
An explicit budget counts active runtime, not time awaiting input, and
restarting the runner does not refresh it. The disconnect recovery window,
RPC deadlines, and leases are independent of the runtime budget.

When a run is taking longer than expected, check `repo_agent_runs` and
existing runner logs first. For an active Codex turn, an operator can use
the approval-required `repo_steer_codex_turn` over HTTP to ask what is
blocking progress. The bundled control plane does not support steering
an active Pi turn, either via MCP or `gpt-repo delegate steer`.
Silence alone does not stop a run; the Bridge does not send scheduled steers.

In `repo_agent_runs`, use `control_plane.activity` for current activity, not
a recorded `running` lifecycle. A worker heartbeat does not refresh the
[execution observation](DELEGATION_ARTIFACTS.md#observations-and-outcomes).
An approval wait is not a question that `repo_write_agent_reply` can answer.
Steering instead
looks up the bound operation in Plane before sending anything. Run Bridge and
the runner under the same account with the same Bridge config. On submission
or recovery the runner records the Plane database and configuration selectors
for the current operation in `~/.local/state/codex-workspace/steering/`, outside
exposed repositories. This lets a separately started Bridge reach the same
worker even when only the runner inherits the service environment.
For older runs or when this private directory is unavailable, start Bridge
with the same Plane settings as the runner, especially `CODEX_MCP_STATE_DB`
and `CODEX_WORKSPACE_BRIDGE_CONFIG`. If `codex_get_operation_status` cannot
find the operation, no steer was sent.

Omitting `timeout_seconds` gives remote Pi tasks a 300-second whole-operation
deadline. With an explicit budget the Bridge sends the Pi budget in seconds,
rounded up. For Codex, the Plane's 300-second default bounds
individual start/resume RPCs, not an already-running turn.

### Clear A Repository's Admission Block

An expired recovery window leaves the repository's supervisor record listing the
ended run under `blocked_run_ids`, and while that list is non-empty no pass
admits work against that repository. Reconcile it once you have established what
happened upstream with the same entrypoint:

```bash
run-codex-cancel --config ./config.local.json --repo my-repo --run 2026-09-16T090000Z-my-run --clear-admission-block
```

It removes that one run's id from the repository's supervisor record and prints
one bounded JSON line (`admission_block`, plus the ids that remain blocked). The
action reads and writes no run artifact, touches no lease, and never contacts
the upstream; it exits `1` when the repository has no supervisor record or the
run is not blocked, and `2` for a malformed invocation.

## Advanced: OpenAI Secure MCP Tunnel

For longer-lived or private connector setups, and for workspaces that support it, use OpenAI Secure MCP Tunnel. Run `cp .env.example .env`, fill `.env` with your OpenAI Secure MCP Tunnel runtime API key, `tunnel-client` binary path, and profile name, then run `pnpm run connect:secure`. The profile name in `.env.example` is only a convention; create or configure that profile locally, or replace it with your own configured profile name. See [CONNECTION_OPTIONS.md](CONNECTION_OPTIONS.md) for connection details.

## How To Know It Worked

- `pnpm run connect` prints an HTTPS URL ending in `/t/<random-token>/mcp`.
- Or `pnpm run connect:secure` starts the local MCP server and `tunnel-client`.
- ChatGPT Developer Mode accepts the connector URL.
- A new ChatGPT conversation can call the connector.
- This prompt returns your configured repos:

```text
Use GPT Repo MCP. Which repositories can you access?
```

## Common Commands

| Command | Purpose |
| --- | --- |
| `pnpm run build` | Build the MCP server and CLI. |
| `pnpm run doctor` | Check local setup and tunnel readiness. |
| `pnpm run connect` | Start the server and try to use or reuse ngrok. |
| `pnpm run connect:secure` | Start the server and OpenAI Secure MCP Tunnel. |
| `pnpm run mcp` | Start only the local MCP server. |
| `pnpm run tunnel` | Start only the ngrok tunnel. |
| `pnpm run list` | List approved repositories. |
| `pnpm run add -- <path>` | Add an approved repository root. |
| `pnpm run add -- <path> --mode <mode>` | Add a repository root with explicit `read`, `write`, or `ship` mode. |
| `pnpm run remove -- <repo_id>` | Remove an approved repository root. |
| `pnpm run check:config` | Validate local config. |
| `pnpm test -- tests/tool-contracts.test.ts tests/mcp-contract.test.ts` | Run focused MCP contract checks. |

## Opt-In Mutating Tools

The default setup is read-mostly. Mutating tools are disabled by default and should only be enabled for trusted repositories.

Enable them per repo in `config.local.json`:

```json
{
  "repos": [
    {
      "repo_id": "example-repo",
      "writes": {
        "enabled": true
      },
      "operations": {
        "enabled": true,
        "git_branch_enabled": true,
        "git_stage_enabled": true,
        "git_commit_enabled": true,
        "validation_enabled": true,
        "validation_test_path_globs": ["tests/**", "**/*.test.ts", "**/*.spec.ts"],
        "cleanup_enabled": true
      }
    }
  ]
}
```

Write, validation, git, and cleanup actions are still policy-limited. The ChatGPT host approval UI is the normal confirmation point for mutating tool calls unless you choose to remember approval for the conversation.

Codebase Memory is an optional local add-on rather than a package dependency. To enable graph enrichment, add a global block with the absolute path to an already installed `codebase-memory-mcp` binary:

```json
{
  "code_intelligence": {
    "provider": "codebase_memory",
    "executable": "/absolute/path/to/codebase-memory-mcp",
    "query_timeout_ms": 3000,
    "index_timeout_ms": 1800000
  }
}
```

If an approved repository has no matching index, `repo_symbol_context` returns native evidence with `provider.status: "index_required"`. ChatGPT asks before calling `repo_code_index` with `action: "start"`; index status is then monitored with `action: "status"`.

If a read, write, or cleanup path is unexpectedly blocked, ask ChatGPT to run `repo_policy_explain` with the repo id and path. It explains read/write/cleanup policy decisions and local git operation toggles without reading or mutating files.

## Common Failure Modes

- `config.local.json` is missing: run `cp config.example.json config.local.json`.
- Unknown `repo_id`: run `pnpm run list`.
- ChatGPT cannot connect through Secure MCP Tunnel: confirm `pnpm run connect:secure` is still running, refresh connector metadata, and verify the connector uses Tunnel.
- ChatGPT cannot connect through a public tunnel: confirm the URL is public HTTPS and exactly matches the current `/t/<token>/mcp` URL.
- Tunnel URL changed: update or refresh the ChatGPT connector.
- Port `8787` is busy: stop the process using it, then rerun `pnpm run connect`.
- ngrok endpoint already online: `pnpm run connect` tries to reuse an existing HTTPS tunnel from the local ngrok API.
- Schema mismatch in ChatGPT: refresh connector metadata, then run `pnpm test -- tests/tool-contracts.test.ts tests/mcp-contract.test.ts`.
- Write disabled: keep the default read-mostly setup, or explicitly enable `writes.enabled` for a trusted repo.
