[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$runtimeDir = $config.RuntimeDirectory
$pidFile = Join-Path $runtimeDir 'mcp.pid'

if (-not (Test-Path $pidFile)) {
    Write-Host 'MCP PID file not found. MCP may already be stopped.'
    exit 0
}

$mcpPid = [int](Get-Content $pidFile | Select-Object -First 1)
$process = Get-Process -Id $mcpPid -ErrorAction SilentlyContinue

if (-not $process) {
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    Write-Host 'MCP process is not running.'
    exit 0
}

# Prevent PID being reused by another process
$processInfo = Get-CimInstance Win32_Process `
    -Filter "ProcessId=$mcpPid" `
    -ErrorAction SilentlyContinue

if ($processInfo.ExecutablePath) {
    $expected = [IO.Path]::GetFullPath($config.RuntimePath)
    $actual = [IO.Path]::GetFullPath($processInfo.ExecutablePath)

    if ($expected -ne $actual) {
        throw "PID $mcpPid belongs to another process: $actual"
    }
}

Stop-Process -Id $mcpPid -Force

Remove-Item $pidFile -Force -ErrorAction SilentlyContinue

Write-Host "MCP stopped. PID=$mcpPid"