[CmdletBinding()]
param(
    [switch]$Foreground
)

$ErrorActionPreference = 'Stop'

. (Join-Path $PSScriptRoot 'mcp-process.ps1')
$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')

$runtimeDir = $config.RuntimeDirectory
$pidFile = Join-Path $runtimeDir 'mcp.pid'
$stdoutLog = Join-Path $runtimeDir 'mcp.stdout.log'
$stderrLog = Join-Path $runtimeDir 'mcp.stderr.log'

if (-not (Test-Path $config.RuntimePath)) {
    throw "Runtime not found: $($config.RuntimePath)"
}

if (-not (Test-Path $config.ProjectRoot)) {
    throw "Project root not found: $($config.ProjectRoot)"
}

$configPath = $config.ConfigPath
if (-not $configPath) { $configPath = $env:GPT_REPO_CONFIG }
if (-not $configPath) { $configPath = $env:REPO_READER_CONFIG }
if (-not $configPath) {
    $configPath = Join-Path $config.ProjectRoot 'config.local.toml'
    $legacy = Join-Path $config.ProjectRoot 'config.local.json'
    if (Test-Path -LiteralPath $legacy) {
        if (Test-Path -LiteralPath $configPath) { throw 'Both config.local files exist. Set GPT_REPO_CONFIG explicitly.' }
        $configPath = $legacy
    }
}
if (-not [IO.Path]::IsPathRooted($configPath)) { $configPath = Join-Path $config.ProjectRoot $configPath }
$configPath = [IO.Path]::GetFullPath($configPath)

if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "MCP config not found: $configPath"
}

# The server reads its repository registry from the environment. Use an
# absolute path so startup does not depend on the caller's working directory.
$env:GPT_REPO_CONFIG = $configPath
$env:PORT = [string]$config.Port

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

# Only a verified MCP process should block startup.
$oldRecord = Read-McpPidRecord $pidFile
if ($null -ne $oldRecord) {
    $oldProcess = Get-McpProcess $pidFile $oldRecord $config
    if ($oldProcess) {
        Write-Host "MCP is already running. PID=$($oldProcess.Id)"
        exit 0
    }

    Write-Host 'Removing stale MCP PID record.'
    Remove-McpPidRecord $pidFile $oldRecord
}

Write-Host "Starting MCP..."
Write-Host "Runtime: $($config.RuntimePath)"
Write-Host "Arguments: $($config.RuntimeArguments)"
Write-Host "Config: $env:GPT_REPO_CONFIG"
Write-Host "Endpoint: $($config.Endpoint)"

$process = Start-Process `
    -FilePath $config.RuntimePath `
    -ArgumentList $config.RuntimeArguments `
    -WorkingDirectory $config.ProjectRoot `
    -RedirectStandardOutput $stdoutLog `
    -RedirectStandardError $stderrLog `
    -WindowStyle Hidden `
    -PassThru

# Keep the PID on the first line and bind it to this process instance.
$record = "$($process.Id)`r`n$($process.StartTime.ToUniversalTime().Ticks)`r`n"
[IO.File]::WriteAllText($pidFile, $record)

Write-Host "MCP started. PID=$($process.Id)"

if (-not $Foreground) {
    exit 0
}

# For task planning use: keep running the script running and wait for MCP process
$process.WaitForExit()

$exitCode = $process.ExitCode

Remove-McpPidRecord $pidFile $record

Write-Host "MCP exited. ExitCode=$exitCode"

exit $exitCode
