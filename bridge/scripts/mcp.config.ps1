$projectRoot = Split-Path -Parent $PSScriptRoot

@{
    TaskName = 'ChatCodexBridge'

    ProjectRoot = $projectRoot

    ConfigPath = $null # Optional explicit path; otherwise use environment or installed defaults.

    RuntimePath = 'C:\Program Files\nodejs\node.exe'

    RuntimeArguments = ('--env-file="{0}\.env" "{0}\dist\server.js"' -f $projectRoot)

    Port = 8787

    Endpoint = 'http://127.0.0.1:8787/t/[token]/mcp'

    RuntimeDirectory = Join-Path $projectRoot '.runtime'
}
