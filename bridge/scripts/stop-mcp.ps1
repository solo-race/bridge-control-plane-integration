[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'mcp-process.ps1')
Write-Host 'Loading MCP stop configuration...'
$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$runtimeDir = $config.RuntimeDirectory
$pidFile = Join-Path $runtimeDir 'mcp.pid'

$record = Read-McpPidRecord $pidFile
if ($null -eq $record) {
    Write-Host 'MCP PID file not found. MCP may already be stopped.'
    exit 0
}

$process = Get-McpProcess $pidFile $record $config
if (-not $process) {
    Remove-McpPidRecord $pidFile $record
    Write-Host 'Removed stale MCP PID record; no process was stopped.'
    exit 0
}

$mcpPid = $process.Id
$target = $null
try {
    $target = [Diagnostics.Process]::GetProcessById($mcpPid)
    # Hold an OS handle and check creation time again before terminating.
    # A process that took over this PID after validation must not be stopped.
    $null = $target.SafeHandle
    if ($target.StartTime -eq $process.StartTime -and -not $target.HasExited) {
        Write-Host "Stopping MCP process. PID=$mcpPid"
        $target.Kill()
        $target.WaitForExit()
        Write-Host "MCP stopped. PID=$mcpPid"
    }
    else {
        Write-Host "The verified MCP process has already exited. PID=$mcpPid"
    }
}
catch {
    # Do not discard an active process's record on permission or stop failure.
    if (-not $process.HasExited) {
        throw
    }
    Write-Host "The verified MCP process has already exited. PID=$mcpPid"
}
finally {
    if ($target) {
        $target.Dispose()
    }
}

Remove-McpPidRecord $pidFile $record
