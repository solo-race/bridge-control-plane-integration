# Security policy

## Supported versions

`codex-control-plane-mcp` is currently pre-1.0. Security fixes are shipped on the
latest release line only.

## Reporting a vulnerability

Do not open a public issue for vulnerabilities or secret leaks.

Use GitHub private vulnerability reporting if enabled. Otherwise contact the
repository maintainer directly. Replace private paths, prompts, credentials
and account details with placeholders in any evidence you share.

Please include:

- affected version or commit
- operating system and Node.js version (`node --version`)
- installation type (workspace build or private archive) and execution mode
- reproduction steps
- whether the issue can expose prompts, logs, Codex state, environment files, or API keys

## Security boundaries

This server is a local control plane for Codex and optional Pi sessions.
Do not expose it as a network service without an authentication and authorization
layer.

The MCP server:

- never mutates Codex internal SQLite databases or transcript files
- keeps its SQLite state and logs separate from Codex's internal databases
- redacts known secret patterns from diagnostics
- keeps MCP protocol output on stdout separate from logs

User prompts and transcripts can contain sensitive content. Treat state
databases, saved Pi sessions, logs, summaries, diagnostics and hook backups as
private data. The developer daemon's `work/external_mcp_client/` directory
also contains its control token. Never include these files in package archives.

Do not put secrets in prompts or queued commands. Only the live process that
owns a request can handle a secret answer. The durable worker queue rejects
answers to questions marked secret, including replies from the local CLI.
Project bindings and scheduling locks are not a sandbox: use trusted runtime
executables and configure permissions for each runtime separately.
