[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

Write-Host 'Loading MCP stop configuration...'
$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$runtimeDir = $config.RuntimeDirectory
$pidFile = Join-Path $runtimeDir 'mcp.pid'

if (-not (Test-Path $pidFile)) {
    Write-Host 'MCP PID file not found. MCP may already be stopped.'
    exit 0
}

$mcpPid = [int](Get-Content $pidFile | Select-Object -First 1)
Write-Host "Checking MCP process. PID=$mcpPid"
try {
    $process = Get-Process -Id $mcpPid -ErrorAction Stop
}
catch {
    if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') {
        throw
    }
    $process = $null
}

if (-not $process) {
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    Write-Host 'MCP process is not running.'
    exit 0
}

# Prevent PID being reused by another process
Write-Host "Checking executable path. PID=$mcpPid"
try {
    $executablePath = $process.Path
    if (-not $executablePath) {
        throw 'Process.Path is unavailable.'
    }
}
catch {
    if (-not $process.HasExited) {
        throw "Cannot read executable path for PID ${mcpPid}; refusing to stop it: $($_.Exception.Message)"
    }
    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
    Write-Host "MCP process has already exited. PID=$mcpPid"
    exit 0
}

$expected = [IO.Path]::GetFullPath($config.RuntimePath)
$actual = [IO.Path]::GetFullPath($executablePath)

if ($expected -ne $actual) {
    throw "PID $mcpPid belongs to another process: $actual"
}

Write-Host "Stopping MCP process. PID=$mcpPid"
try {
    Stop-Process -Id $mcpPid -Force -ErrorAction Stop
}
catch {
    if ($_.FullyQualifiedErrorId -notlike 'NoProcessFoundForGivenId,*') {
        throw
    }
    Write-Host "MCP process has already exited. PID=$mcpPid"
}

Remove-Item $pidFile -Force -ErrorAction SilentlyContinue

Write-Host "MCP stopped. PID=$mcpPid"
