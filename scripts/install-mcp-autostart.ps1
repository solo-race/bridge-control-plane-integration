[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'

$config = & (Join-Path $PSScriptRoot 'mcp.config.ps1')
$startScript = Join-Path $PSScriptRoot 'start-mcp.ps1'

$pwsh = (Get-Command pwsh.exe -ErrorAction SilentlyContinue).Source

if (-not $pwsh) {
    $pwsh = (Get-Command powershell.exe -ErrorAction Stop).Source
}

$userId = [System.Security.Principal.WindowsIdentity]::GetCurrent().Name

$action = New-ScheduledTaskAction `
    -Execute $pwsh `
    -Argument "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$startScript`" -Foreground" `
    -WorkingDirectory $config.ProjectRoot

$trigger = New-ScheduledTaskTrigger `
    -AtLogOn `
    -User $userId

$settings = New-ScheduledTaskSettingsSet `
    -StartWhenAvailable `
    -RestartCount 5 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries

$principal = New-ScheduledTaskPrincipal `
    -UserId $userId `
    -LogonType Interactive `
    -RunLevel Highest

Register-ScheduledTask `
    -TaskName $config.TaskName `
    -Action $action `
    -Trigger $trigger `
    -Settings $settings `
    -Principal $principal `
    -Force | Out-Null

Start-ScheduledTask -TaskName $config.TaskName

Write-Host "Startup task installed: $($config.TaskName)"
Write-Host "User: $userId"
Write-Host "MCP startup task started."