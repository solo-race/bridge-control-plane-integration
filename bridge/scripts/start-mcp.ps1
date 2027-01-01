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

# Invoke the same resolver as the CLI before switching to the installation
# directory. Base64 avoids lossy native stdout decoding on Windows PowerShell.
$resolver = Join-Path $config.ProjectRoot 'src/config/path.mjs'
$default = Join-Path $config.ProjectRoot 'config.local.toml'
$resolvePath = @'
const { resolveConfigPath } = require(process.argv[1]);
try {
    const path = resolveConfigPath({ env: process.env, cwd: process.cwd(), defaultPath: process.argv[2], cliConfigPath: process.argv[3] || undefined });
    console.log(Buffer.from(path).toString('base64'));
} catch (error) {
    console.log(error.message);
    process.exitCode = 1;
}
'@
$selected = & $config.RuntimePath -e $resolvePath $resolver $default $config.ConfigPath
if ($LASTEXITCODE -ne 0) { throw "Cannot resolve MCP config: $selected" }
$configPath = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($selected))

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
