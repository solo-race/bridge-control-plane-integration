$ErrorActionPreference = "Stop"

Set-Location -LiteralPath $PSScriptRoot

$logDir = Join-Path $PSScriptRoot "logs"
New-Item -ItemType Directory -Force -Path $logDir | Out-Null

if (-not $env:CODEX_CONTROL_PLANE_MCP_LOG) {
    $env:CODEX_CONTROL_PLANE_MCP_LOG = Join-Path $logDir "server.log"
}

$wrapperLog = Join-Path $logDir "wrapper.log"
$stderrLog = Join-Path $logDir ("stderr-{0}.log" -f $PID)

function Write-WrapperLog {
    param([string] $Message)
    $timestamp = (Get-Date).ToString("o")
    Add-Content -LiteralPath $wrapperLog -Encoding UTF8 -Value "$timestamp $Message"
}

try {
    $node = Get-Command node -CommandType Application -ErrorAction Stop | Select-Object -First 1
    $server = Join-Path $PSScriptRoot "dist/server.js"
    if (-not (Test-Path -LiteralPath $server -PathType Leaf)) {
        throw "Missing dist/server.js. Run corepack pnpm run build in control-plane."
    }
    Write-WrapperLog "starting codex-control-plane-mcp root=$PSScriptRoot node=$($node.Source) log=$env:CODEX_CONTROL_PLANE_MCP_LOG"
    $ErrorActionPreference = "Continue"
    & $node.Source $server 2>> $stderrLog
    $exitCode = if ($null -eq $LASTEXITCODE) { 0 } else { $LASTEXITCODE }
    Write-WrapperLog "exited code=$exitCode"
    exit $exitCode
}
catch {
    Write-WrapperLog "failed $($_.Exception.GetType().FullName): $($_.Exception.Message)"
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
