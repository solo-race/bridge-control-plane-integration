[CmdletBinding()]
param(
    [switch]$Foreground
)

$ErrorActionPreference = 'Stop'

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

$configPath = [IO.Path]::GetFullPath($config.ConfigPath)

if (-not (Test-Path -LiteralPath $configPath -PathType Leaf)) {
    throw "MCP config not found: $configPath"
}

# The server reads its repository registry from the environment. Use an
# absolute path so startup does not depend on the caller's working directory.
$env:GPT_REPO_CONFIG = $configPath
$env:PORT = [string]$config.Port

New-Item -ItemType Directory -Force -Path $runtimeDir | Out-Null

# Remove obsolete PID files; prevent starting multiple sessions
if (Test-Path $pidFile) {
    $oldPid = [int](Get-Content $pidFile | Select-Object -First 1)
    $oldProcess = Get-Process -Id $oldPid -ErrorAction SilentlyContinue

    if ($oldProcess) {
        Write-Host "MCP is already running. PID=$oldPid"
        exit 0
    }

    Remove-Item $pidFile -Force -ErrorAction SilentlyContinue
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

Set-Content -Path $pidFile -Value $process.Id -Encoding ASCII

Write-Host "MCP started. PID=$($process.Id)"

if (-not $Foreground) {
    exit 0
}

# For task planning use: keep running the script running and wait for MCP process
$process.WaitForExit()

$exitCode = $process.ExitCode

Remove-Item $pidFile -Force -ErrorAction SilentlyContinue

Write-Host "MCP exited. ExitCode=$exitCode"

exit $exitCode
