[CmdletBinding()]
param()

$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$pidFile = Join-Path $config.RuntimeDirectory 'mcp.pid'

$mcpPid = $null
$mcpProcess = $null

if (Test-Path $pidFile) {
    $mcpPid = [int](Get-Content $pidFile | Select-Object -First 1)
    $mcpProcess = Get-Process -Id $mcpPid -ErrorAction SilentlyContinue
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
    MCP_Process       = if ($mcpProcess) { 'Running' } else { 'Stopped' }
    MCP_PID           = if ($mcpProcess) { $mcpPid } else { '-' }
    MCP_Port          = $config.Port
    Port_Listening    = [bool]$portConnection
    MCP_Endpoint      = $config.Endpoint
    Startup_Task      = if ($task) { $task.State } else { 'Not registered' }
    Cloudflared       = if ($cloudflared) { $cloudflared.State } else { 'Not installed' }
    Cloudflared_Start = if ($cloudflared) { $cloudflared.StartMode } else { '-' }
}