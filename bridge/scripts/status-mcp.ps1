[CmdletBinding()]
param()

. (Join-Path $PSScriptRoot 'mcp-process.ps1')
$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$pidFile = Join-Path $config.RuntimeDirectory 'mcp.pid'

$mcpProcess = $null
$processStatus = 'Stopped'

try {
    $record = Read-McpPidRecord $pidFile
    if ($null -ne $record) {
        $mcpProcess = Get-McpProcess $pidFile $record $config
        if ($mcpProcess) {
            $processStatus = 'Running'
        }
    }
}
catch {
    $processStatus = 'Unknown'
    Write-Warning $_.Exception.Message
}

$portConnection = Get-NetTCPConnection `
    -LocalPort $config.Port `
    -State Listen `
    -ErrorAction SilentlyContinue

$cloudflared = Get-CimInstance Win32_Service `
    -Filter "Name='cloudflared'" `
    -ErrorAction SilentlyContinue

$task = Get-ScheduledTask `
    -TaskName $config.TaskName `
    -ErrorAction SilentlyContinue

[PSCustomObject]@{
    MCP_Process       = $processStatus
    MCP_PID           = if ($mcpProcess) { $mcpProcess.Id } else { '-' }
    MCP_Port          = $config.Port
    Port_Listening    = [bool]$portConnection
    MCP_Endpoint      = $config.Endpoint
    Startup_Task      = if ($task) { $task.State } else { 'Not registered' }
    Cloudflared       = if ($cloudflared) { $cloudflared.State } else { 'Not installed' }
    Cloudflared_Start = if ($cloudflared) { $cloudflared.StartMode } else { '-' }
}
