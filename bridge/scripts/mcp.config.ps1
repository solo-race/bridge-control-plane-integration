$projectRoot = 'D:\ChatGPTCodexBridge\gpt-repo-mcp'

@{
    TaskName = 'ChatCodexBridge'

    ProjectRoot = $projectRoot

    ConfigPath = Join-Path $projectRoot 'config.local.json'

    RuntimePath = 'C:\Program Files\nodejs\node.exe'

    RuntimeArguments = '--env-file="D:\ChatGPTCodexBridge\gpt-repo-mcp\.env" "D:\ChatGPTCodexBridge\gpt-repo-mcp\dist\server.js"'

    Port = 8787

    Endpoint = 'http://127.0.0.1:8787/t/[token]/mcp'

    RuntimeDirectory = 'D:\ChatGPTCodexBridge\gpt-repo-mcp\.runtime'
}
