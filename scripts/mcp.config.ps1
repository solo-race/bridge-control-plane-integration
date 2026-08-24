$projectRoot = 'D:\ChatGPTCodexBridge\gpt-repo-mcp'

@{
    TaskName = 'ChatCodexBridge'

    ProjectRoot = $projectRoot

    ConfigPath = Join-Path $projectRoot 'config.local.json'

    RuntimePath = 'C:\Program Files\nodejs\node.exe'

    RuntimeArguments = '"D:\ChatGPTCodexBridge\gpt-repo-mcp\node_modules\tsx\dist\cli.mjs" "D:\ChatGPTCodexBridge\gpt-repo-mcp\src\server.ts"'

    Port = 8787

    Endpoint = 'http://127.0.0.1:8787/mcp'

    RuntimeDirectory = 'D:\ChatGPTCodexBridge\gpt-repo-mcp\.runtime'
}
