# MCP client config examples

These standalone examples use Node.js 24.2.0 or newer. First [build the
workspace or install the private archive](../README.md#install). Replace the
Windows paths with absolute paths on your machine. Keep the state database and
log outside the installation, in a private directory. If the client can't find
`node`, use the absolute path to the Node executable as `command`.

For a Bridge-bound worker, generate the client config with
`gpt-repo plane admin print-config` instead. Do not recreate Bridge grants as
standalone allowlists.

## Claude Desktop / Claude app

Add this entry to the app's MCP server configuration. This example uses a
built checkout at `C:\tools\codex-workspace`.

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\tools\\codex-workspace\\control-plane\\dist\\server.js"],
      "env": {
        "CODEX_PROJECTS_ROOT": "C:\\Users\\you\\Projects",
        "CODEX_ALLOWED_ROOTS": "C:\\Users\\you\\Projects",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log"
      }
    }
  }
}
```

## Cursor

Use the same `mcpServers` map as above. Restart Cursor or reload MCP servers
from settings after changing it.

## VS Code MCP clients

For extensions that read an `mcpServers` map, use the same entry. If your
client expects a different outer map, copy the server's `command`, `args` and
`env` into its stdio entry. Do not combine the command and arguments in a
shell string.

## Local checkout

To use a JSON settings file, copy [the example](codex-control-plane-mcp.config.json)
to a private directory and update its paths. Use literal absolute paths, not
shell variables such as `%USERPROFILE%`. Environment variables take precedence
over file settings.

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\tools\\codex-workspace\\control-plane\\dist\\server.js"],
      "env": {
        "CODEX_CONTROL_PLANE_MCP_CONFIG": "C:\\Users\\you\\.codex-control-plane\\config.json",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log"
      }
    }
  }
}
```

## Installed package

For a private archive installed with npm's `--prefix C:\Users\you\tools\control-plane`,
point Node at the installed server:

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\Users\\you\\tools\\control-plane\\node_modules\\codex-control-plane-mcp\\dist\\server.js"],
      "env": {
        "CODEX_PROJECTS_ROOT": "C:\\Users\\you\\Projects",
        "CODEX_ALLOWED_ROOTS": "C:\\Users\\you\\Projects",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log"
      }
    }
  }
}
```

If the installed command is on the client's `PATH` and it supports npm
launchers, you may instead use `"command": "codex-control-plane-mcp"` and
`"args": []`. Keep the same `env` entries.

## Central worker mode

Use this split when several MCP clients share a queue. Clients submit work
and poll status; one worker executes queued operations. Use the same Codex
home, absolute state database path, project roots and permission settings
on both sides.

```json
{
  "mcpServers": {
    "codex-control-plane-mcp": {
      "command": "node",
      "args": ["C:\\tools\\codex-workspace\\control-plane\\dist\\server.js"],
      "env": {
        "CODEX_MCP_EXECUTION_MODE": "client",
        "CODEX_HOME": "C:\\Users\\you\\.codex",
        "CODEX_MCP_STATE_DB": "C:\\Users\\you\\.codex-control-plane\\state.sqlite3",
        "CODEX_CONTROL_PLANE_MCP_LOG": "C:\\Users\\you\\.codex-control-plane\\server.log",
        "CODEX_PROJECTS_ROOT": "C:\\Users\\you\\Projects",
        "CODEX_ALLOWED_ROOTS": "C:\\Users\\you\\Projects"
      }
    }
  }
}
```

Start the worker in a separate PowerShell session:

```powershell
$env:CODEX_MCP_EXECUTION_MODE = "worker"
$env:CODEX_HOME = "C:\Users\you\.codex"
$env:CODEX_MCP_STATE_DB = "C:\Users\you\.codex-control-plane\state.sqlite3"
$env:CODEX_CONTROL_PLANE_MCP_LOG = "C:\Users\you\.codex-control-plane\worker.log"
$env:CODEX_PROJECTS_ROOT = "C:\Users\you\Projects"
$env:CODEX_ALLOWED_ROOTS = $env:CODEX_PROJECTS_ROOT
node "C:\tools\codex-workspace\control-plane\dist\worker.js"
```

## Native permission inheritance

By default Codex resolves omitted permissions for each repository. To force
inheritance even when MCP defaults are set, add this to the server's `env` map:

```json
{
  "CODEX_MCP_PERMISSION_MODE": "inherit"
}
```

In central worker mode, also set
`$env:CODEX_MCP_PERMISSION_MODE = "inherit"` before starting the worker.
Keep the existing `CODEX_ALLOWED_ROOTS` allowlist. Configure permission profiles
in Codex, not in the MCP client. Explicit request fields still apply subject
to local policy. See the [write policy](../docs/API_CONTRACT.md#write-policy).

## Admin helper

From the built `control-plane/` directory:

```powershell
node dist/admin.js print-config --state-db "$HOME\.codex-control-plane\state.sqlite3" --projects-root "$HOME\Projects"
```

Copy the `mcpClientConfig` object from the output. The generated standalone
entry expects `codex-control-plane-mcp` on `PATH`; adjust `command` and
`args` as above for a checkout. Replace `print-config` with `init` to install
the bundled journal hooks and run a protocol check. Restart Codex after
changing hooks.

## Smoke prompt

Only use a project authorized for live testing. For a local protocol check
without a model, run `corepack pnpm run smoke` from the built checkout's
`control-plane/` directory instead.

```text
MCP LIVE TEST / DO NOT MODIFY FILES

Read-only smoke test. Do not edit files or run destructive commands. Reply with
one short sentence confirming that the MCP server can reach Codex.
```
