$projectRoot = 'D:\ChatGPTCodexBridge\gpt-repo-mcp'

@{
    TaskName = 'ChatCodexBridge'

    ProjectRoot = $projectRoot

    ConfigPath = Join-Path $projectRoot 'config.local.json'

    RuntimePath = 'C:\Program Files\nodejs\node.exe'

    RuntimeArguments = '"D:\ChatGPTCodexBridge\gpt-repo-mcp\dist\server.js" --host 127.0.0.1 --port 8787'

    Port = 8787

    Endpoint = 'http://127.0.0.1:8787/mcp'

    RuntimeDirectory = 'D:\ChatGPTCodexBridge\gpt-repo-mcp\.runtime'
}
