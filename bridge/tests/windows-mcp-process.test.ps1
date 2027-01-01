$ErrorActionPreference = 'Stop'

function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}

$scripts = Join-Path (Split-Path $PSScriptRoot) 'scripts'
$fixture = Join-Path ([IO.Path]::GetTempPath()) ('mcp-process-' + [guid]::NewGuid())
$pidFile = Join-Path $fixture 'mcp.pid'
$start = Join-Path $fixture 'start-mcp.ps1'
$stop = Join-Path $fixture 'stop-mcp.ps1'
$status = Join-Path $fixture 'status-mcp.ps1'
$node = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
$oldLegacy = $env:REPO_READER_CONFIG
$oldConfig = $env:GPT_REPO_CONFIG
$oldPort = $env:PORT
$unrelated = $null

New-Item -ItemType Directory -Path $fixture | Out-Null
try {
    $configDir = Join-Path $fixture 'src/config'
    New-Item -ItemType Directory -Path $configDir -Force | Out-Null
    Copy-Item -LiteralPath (Join-Path $scripts '../src/config/path.mjs') -Destination $configDir
    foreach ($name in 'start-mcp.ps1', 'stop-mcp.ps1', 'status-mcp.ps1', 'mcp-process.ps1') {
        Copy-Item -LiteralPath (Join-Path $scripts $name) -Destination $fixture
    }
    @'
@{
    RuntimePath = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
    RuntimeArguments = 'worker.cjs'
    RuntimeDirectory = $PSScriptRoot
    ProjectRoot = $PSScriptRoot
    ConfigPath = $null
    Port = 65535
    TaskName = 'GPT Repo MCP isolated test fixture'
    Endpoint = 'test fixture'
}
'@ | Set-Content -LiteralPath (Join-Path $fixture 'mcp.config.ps1')
    $env:GPT_REPO_CONFIG = $null
    $env:REPO_READER_CONFIG = $null
    Set-Content -LiteralPath (Join-Path $fixture 'config.local.toml') -Value 'repos = []' -Encoding utf8BOM
    Set-Content -LiteralPath (Join-Path $fixture 'config.local.json') -Value '{}'
    $conflict = $false
    try { & $start } catch { $conflict = $_.Exception.Message.Contains('Both config.local') }
    Assert-True $conflict 'Ambiguous startup should be rejected.'
    Set-Content -LiteralPath (Join-Path $fixture 'worker.cjs') -Value 'setTimeout(() => {}, 60000);'
    $relativeName = 'relative 目录.toml'
    Set-Content -LiteralPath (Join-Path $fixture $relativeName) -Value 'repos = []'
    $env:GPT_REPO_CONFIG = '  '
    $env:REPO_READER_CONFIG = Join-Path (Split-Path $fixture -Leaf) $relativeName
    Push-Location (Split-Path $fixture)
    try {
        & $start
        Assert-True ($env:GPT_REPO_CONFIG -eq (Join-Path $fixture $relativeName)) 'Relative path must resolve against the caller directory.'
        & $stop
    } finally { Pop-Location }
    $env:GPT_REPO_CONFIG = $null
    $env:REPO_READER_CONFIG = $null
    Remove-Item -LiteralPath (Join-Path $fixture 'config.local.json')

    # A legacy record pointing at this shell must be ignored by start and
    # status, and removed by stop without terminating the shell.
    [IO.File]::WriteAllText($pidFile, [string]$PID)
    Assert-True ((& $status).MCP_Process -eq 'Stopped') 'Status accepted an unrelated PID.'
    & $stop
    Assert-True ($LASTEXITCODE -eq 0 -and -not (Test-Path -LiteralPath $pidFile)) 'Stop did not clear the unrelated PID.'
    [IO.File]::WriteAllText($pidFile, [string]$PID)
    & $start
    $record = [IO.File]::ReadAllLines($pidFile)
    Assert-True ($LASTEXITCODE -eq 0 -and $record.Count -eq 2 -and $record[0] -ne [string]$PID) 'Stale PID blocked startup.'
    Assert-True ((& $status).MCP_Process -eq 'Running') 'Status did not recognize the verified process.'
    & $start
    Assert-True (([IO.File]::ReadAllLines($pidFile) -join ',') -ceq ($record -join ',')) 'Start replaced a verified PID.'
    & $stop
    Assert-True ($LASTEXITCODE -eq 0 -and -not (Test-Path -LiteralPath $pidFile)) 'Stop did not clear the verified PID.'
    Assert-True (-not (Get-Process -Id ([int]$record[0]) -ErrorAction SilentlyContinue)) 'Verified process was not stopped.'

    # Reuse can also point at the same node.exe. Verify that neither an old
    # creation timestamp nor a legacy file predating the process matches.
    $unrelated = Start-Process -FilePath $node -ArgumentList 'worker.cjs' -WorkingDirectory $fixture -WindowStyle Hidden -PassThru
    $oldStart = $unrelated.StartTime.ToUniversalTime().AddMinutes(-1)
    [IO.File]::WriteAllText($pidFile, "$($unrelated.Id)`r`n$($oldStart.Ticks)")
    & $stop
    Assert-True ($LASTEXITCODE -eq 0 -and -not $unrelated.HasExited -and -not (Test-Path -LiteralPath $pidFile)) 'Stop accepted a reused Node PID.'
    [IO.File]::WriteAllText($pidFile, [string]$unrelated.Id)
    [IO.File]::SetLastWriteTimeUtc($pidFile, $oldStart)
    & $start
    $record = [IO.File]::ReadAllLines($pidFile)
    Assert-True ($LASTEXITCODE -eq 0 -and $record.Count -eq 2 -and $record[0] -ne [string]$unrelated.Id -and -not $unrelated.HasExited) 'A reused legacy Node PID blocked startup.'
    & $stop

    foreach ($staleRecord in 'invalid', '2147483647') {
        [IO.File]::WriteAllText($pidFile, $staleRecord)
        & $stop
        Assert-True ($LASTEXITCODE -eq 0 -and -not (Test-Path -LiteralPath $pidFile)) 'Stop did not clear an invalid or dead PID.'
    }
    Write-Host 'Windows MCP process checks passed.'
}
finally {
    if ($unrelated -and -not $unrelated.HasExited) {
        $unrelated.Kill()
        $unrelated.WaitForExit()
    }
    $env:REPO_READER_CONFIG = $oldLegacy
    $env:GPT_REPO_CONFIG = $oldConfig
    $env:PORT = $oldPort
    Remove-Item -LiteralPath (Join-Path $configDir 'path.mjs')
    Remove-Item -LiteralPath $configDir
    Remove-Item -LiteralPath (Join-Path $fixture 'src')
    Get-ChildItem -LiteralPath $fixture -File | Remove-Item -Force
    Remove-Item -LiteralPath $fixture
}
