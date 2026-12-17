# GPT Repo MCP

**Let ChatGPT work from your repo — safely.**

![Node.js >=20](https://img.shields.io/badge/Node.js-%3E%3D20-339933)
[![License: MIT](https://img.shields.io/badge/License-MIT-111111)](LICENSE)
![Writes opt-in](https://img.shields.io/badge/Writes-opt--in-157f53)

GPT Repo MCP connects ChatGPT to approved local repositories through a focused,
policy-controlled toolset. ChatGPT can understand a codebase, edit multiple
files, run approved checks, diagnose failures, review the real Git diff, and
prepare a local commit — while you stay in the normal ChatGPT conversation.

Your files remain in the workspace you approved. You choose whether each
repository is read-only, writable, or ready for reviewed local commit work.

For a local prompt in your current Git worktree, use
[`gpt-repo delegate run`](../README.md#run-a-local-task). It needs neither MCP
registration nor a tunnel. The quickstart below is for **remote MCP access**.

> GPT Repo MCP is a tool-only MCP server. It does not add a custom interface to
> ChatGPT and is not affiliated with OpenAI, ChatGPT, Anthropic, or the Model
> Context Protocol maintainers.

## What Becomes Possible

| Your goal | What ChatGPT can do |
| --- | --- |
| Understand an unfamiliar project | Map the structure, search code, read relevant files, and trace dependencies |
| Build a feature or application | Plan and apply cohesive edits across one or many files in an approved repository |
| Fix a failing implementation | Run approved tests, builds, linting, type checks, or smoke checks and use the evidence to correct the code |
| Review work before it ships | Inspect current file bytes and the real Git diff, identify risks, and verify what remains |
| Finish a local change safely | Validate, review, stage, recover, or create a local commit when the repository policy allows it |
| Continue in a later conversation | Preserve bounded local context, decisions, risks, touched files, and next steps |

ChatGPT chooses a workflow that fits your request. GPT Repo MCP independently
enforces repository access, path boundaries, write policy, secret checks,
validation profiles, stale-state guards, and allowed Git operations.

[Explore the capability guide](docs/CAPABILITIES.md) ·
[Review the security model](docs/SECURITY.md) ·
[See the tools and workflows](docs/TOOL_SURFACE.md)

## From Request To Reviewed Result

```text
You ask in ChatGPT
        ↓
Understand → Edit → Validate → Review → Local commit
        ↓
Approved local repository
```

A question may need only search and reading. An implementation can continue
through multi-file editing, approved validation, review, and local commit
preparation. ChatGPT receives tool descriptions, schemas, safety annotations,
and structured results that help it select the next appropriate action.

The model guides the work; the server enforces the boundary. No prompt can turn
the server into unrestricted filesystem access, arbitrary shell execution,
automatic push, or automatic deployment.

## Quickstart

### 1. Install

Install from the workspace root, then stay in `bridge/` for the remaining commands.
Use `corepack pnpm` in place of `pnpm` if the pnpm shim is not on your PATH.

```bash
corepack pnpm install --frozen-lockfile
cd bridge
pnpm run build
cp config.example.json config.local.json
```

The copied starter config is valid and empty.

### 2. Approve a repository

```bash
pnpm run add -- /path/to/your/repo
```

In an interactive terminal, choose `read`, `write`, or `ship`. For predictable
setup in scripts or CI-like terminals, provide an explicit `read`, `write`, or
`ship` mode:

```bash
pnpm run add -- /path/to/your/repo --mode read
pnpm run add -- /path/to/your/repo --mode write
pnpm run add -- /path/to/your/repo --mode ship
```

The general command form is `pnpm run add -- <path> --mode <mode>`.

### 3. Connect ChatGPT

```bash
pnpm run connect
```

Copy the printed MCP URL into ChatGPT Developer Mode connector settings, start
a new chat, select the connector, and ask:

```text
Use GPT Repo MCP. Which repositories can you access?
```

New to ngrok? Follow [Install ngrok from zero](docs/SETUP.md#install-ngrok-from-zero).
For the OpenAI Secure MCP Tunnel, use `pnpm run connect:secure` and follow the
[connection guide](docs/CONNECTION_OPTIONS.md).

### Direct local tool invocation

`gpt-repo tools` (also available as `gpt-repo-local`) calls the same registered
tools without starting the HTTP server or performing an MCP handshake:

```bash
gpt-repo tools catalog
printf '{}\n' | gpt-repo tools invoke repo_list_roots
```

`catalog` and `invoke` emit one JSON document on stdout. `invoke` reads one
bounded JSON object from stdin. The runtime resolves configuration from
`GPT_REPO_CONFIG` or `REPO_READER_CONFIG` relative to the caller's current
directory; without either variable it looks for `config.local.json` beside the
installed package. The selected `repo_id` still comes only from that approved
configuration, and all existing path, secret, write, validation, and Git
policies remain in force.

### Native stdio MCP server

`gpt-repo mcp stdio` (also available as `gpt-repo-stdio`) serves local MCP
clients such as Codex. It serves the reviewed default tool tier over MCP
JSON-RPC on stdout and writes diagnostics to stderr, without starting an HTTP
listener, session manager, or tunnel:

```bash
gpt-repo mcp stdio
# or, without a linked bin:
node dist/cli/stdio-mcp.js
```

Local clients launch it with the built entrypoint and a `GPT_REPO_CONFIG`
binding. See
[Launch as a local stdio MCP server](docs/SETUP.md#launch-as-a-local-stdio-mcp-server)
for the minimal client configuration. Repository policy still applies: the
same approved roots, permission modes, path, secret, write, validation, and Git
checks govern every call.

## Permission Modes

| Mode | Best for | Available outcome |
| --- | --- | --- |
| `read` | Exploration, architecture review, and cautious first use | Search, read, understand, and review repository state |
| `write` | Daily implementation | Read capabilities plus policy-checked single- and multi-file edits |
| `ship` | Reviewed local completion | Write capabilities plus approved validation, recovery, staging, and local commits |

No mode enables push, pull, reset, checkout, switch, rebase, merge, stash,
force operations, branch deletion, shell execution, or arbitrary commands.

## Try It In ChatGPT

```text
Give me a project brief for <repo_id>. Explain the architecture and likely entry points.
```

```text
Implement this feature in <repo_id>. Update every affected file, run the approved checks, and review the final diff.
```

```text
Diagnose the failing tests in <repo_id>, fix the underlying issue, and verify the result.
```

```text
Review the current Git changes in <repo_id>. Tell me what is ready, what is risky, and what still needs work.
```

```text
Prepare this completed change for a local commit, but do not push or deploy anything.
```

More examples and resulting workflows are available in the
[capability guide](docs/CAPABILITIES.md).

## How ChatGPT Works

You describe the outcome in normal language. ChatGPT then chooses the smallest
safe workflow that fits the request:

1. **Understand** — inspect the project structure and read relevant files.
2. **Change** — edit one file or a coherent set of files when writes are enabled.
3. **Validate** — run only checks that the repository has approved.
4. **Review** — inspect the real Git diff, validation evidence, and remaining risk.
5. **Finish or recover** — prepare a reviewed local commit, or safely reverse the
   affected paths.

Simple questions can stop after reading. Implementation requests can continue
through the whole loop. Specialist tools for transactional patchsets, work
continuity, or reviewing externally executed agent work are used only when the
task benefits from them.

For [remote execution](../docs/cli.md#opt-in-to-remote-execution), the optional
`gpt-repo runner start` process hands approved Delegation v3 work to the
[Codex control plane](../control-plane/README.md) over MCP stdio. ChatGPT and
GPT Repo MCP remain authoritative for task scope and review. The public MCP
server does not launch implementation agents.

You normally do not need to select tools by name. The connector describes each
tool to ChatGPT, and the server checks every request independently. See
[Tools and workflows](docs/TOOL_SURFACE.md) when you want to understand the
available tool groups or ask ChatGPT to use a specific capability.

## Safety By Design

- Only explicitly approved repository roots are accessible.
- Every path is repo-relative and sandboxed against traversal and symlink escapes.
- Writes are disabled until the repository opts in.
- File changes are checked against allowed paths, denied paths, size limits,
  stale-state guards, and secret patterns.
- Validation uses configured profiles instead of arbitrary commands.
- Git mutations operate on explicit paths and current reviewed state.
- Push and deployment remain outside the server.

For the full boundary, threat model, and approval behavior, read
[Security](docs/SECURITY.md).

## Common Commands

| Command | Purpose |
| --- | --- |
| `pnpm run add -- <path>` | Approve a repository and choose a permission mode |
| `pnpm run add -- <path> --mode <mode>` | Add a repository with an explicit `read`, `write`, or `ship` mode |
| `pnpm run list` | List approved repositories |
| `pnpm run remove -- <repo_id>` | Remove an approved repository |
| `pnpm run doctor` | Check configuration, scripts, tunnel state, port use, and Git state |
| `pnpm run connect` | Start the server and built-in ngrok connection flow |
| `pnpm run connect:secure` | Start the server with the OpenAI Secure MCP Tunnel |
| `pnpm run check:config` | Validate local configuration |

## Documentation

### Using GPT Repo MCP

| Guide | When you need... |
| --- | --- |
| [Capability guide](docs/CAPABILITIES.md) | A user-oriented explanation of what ChatGPT can accomplish |
| [Setup](docs/SETUP.md) | Installation and local configuration |
| [ChatGPT connection](docs/CHATGPT_CONNECT.md) | Connector setup inside ChatGPT |
| [Connection options](docs/CONNECTION_OPTIONS.md) | ngrok, Cloudflare, secure tunnel, and manual alternatives |
| [Write workflows](docs/WRITE_WORKFLOWS.md) | Editing, validation, review, recovery, and local commits |
| [Tools and workflows](docs/TOOL_SURFACE.md) | What each tool group enables and when ChatGPT uses it |
| [Security model](docs/SECURITY.md) | What is protected, what leaves your machine, and what remains your responsibility |
| [Error reference](docs/ERRORS.md) | Stable error codes and what they mean |
| [External-agent protocol](docs/DELEGATION_ARTIFACTS.md) | Advanced review workflow when you separately operate an implementation agent |
| [Migration guide](docs/MIGRATION.md) | Moving from 0.1.x to 0.2.0 |

### Contributing And Extending

See [Product principles](docs/PRODUCT.md), [Architecture](docs/ARCHITECTURE.md),
[Contributing](CONTRIBUTING.md), [Quality](docs/QUALITY.md), the
[technical terminology](docs/GLOSSARY.md), and the
[release checklist](docs/RELEASE_CHECKLIST.md).

The current Codex Control Plane Adapter sequence is documented in `docs/plans/codex-control-plane-adapter-01-contract-client.md` through `docs/plans/codex-control-plane-adapter-09-resource-keys-concurrency.md`. Ordered child slices are indexed by their parent plans: [Stage 2 single-run consumer](docs/plans/codex-control-plane-adapter-02-single-run-consumer.md), [Stage 3 result verification](docs/plans/codex-control-plane-adapter-03-result-verification.md), [Stage 4 restart recovery/idempotency](docs/plans/codex-control-plane-adapter-04-restart-idempotency.md), [Stage 5 interaction bridge](docs/plans/codex-control-plane-adapter-05-interaction-bridge.md), [Stage 6 multi-repository runner daemon](docs/plans/codex-control-plane-adapter-06-multi-repo-daemon.md), and [Stage 7 timeout, cancellation, and degraded recovery](docs/plans/codex-control-plane-adapter-07-timeout-cancel-recovery.md).

## Requirements

- Node.js 20 or newer
- pnpm
- Git
- An HTTPS tunnel such as ngrok, or the supported secure tunnel flow
- ChatGPT with Developer Mode access

## Troubleshooting

- **Unknown repository:** run `pnpm run list` and confirm the `repo_id`.
- **Write blocked:** ask ChatGPT to use `repo_policy_explain` for the repository and path.
- **Connector URL changed:** restart the connection and update ChatGPT with the new URL.
- **Tunnel returns 502:** confirm the local server is running, check `/health`, and restart the tunnel.
- **Tool schema looks stale:** refresh the connector and start a new ChatGPT conversation.

For detailed diagnostics, see [Setup](docs/SETUP.md#common-failure-modes) and
[Approval troubleshooting](docs/APPROVAL_TROUBLESHOOTING.md).

## License

MIT. See [LICENSE](LICENSE).
