function Read-McpPidRecord {
    param([string]$PidFile)

    try {
        [IO.File]::ReadAllText($PidFile)
    }
    catch [IO.FileNotFoundException], [IO.DirectoryNotFoundException] {
        return $null
    }
}

function Remove-McpPidRecord {
    param([string]$PidFile, [string]$Record)

    # An old foreground launcher must not clear a replacement's record.
    if ((Read-McpPidRecord $PidFile) -ceq $Record) {
        [IO.File]::Delete($PidFile)
    }
}

function Get-McpProcess {
    param(
        [string]$PidFile,
        [string]$Record,
        [hashtable]$Config
    )

    $lines = $Record.Trim() -split '\r?\n'
    $mcpPid = 0
    $startTicks = 0L
    if ($lines.Count -gt 2 -or
        -not [int]::TryParse($lines[0], [ref]$mcpPid) -or $mcpPid -le 0 -or
        ($lines.Count -eq 2 -and
            (-not [long]::TryParse($lines[1], [ref]$startTicks) -or $startTicks -le 0))) {
        return $null
    }

    try {
        $process = Get-Process -Id $mcpPid -ErrorAction Stop
    }
    catch {
        if ($_.FullyQualifiedErrorId -like 'NoProcessFoundForGivenId,*') {
            return $null
        }
        throw
    }

    try {
        # A different image name also rules out protected processes whose
        # creation time or executable path the current user cannot read.
        if ($process.ProcessName -ne [IO.Path]::GetFileNameWithoutExtension($Config.RuntimePath)) {
            return $null
        }
        $started = $process.StartTime.ToUniversalTime()
        if ($lines.Count -eq 2 -and $started.Ticks -ne $startTicks) {
            return $null
        }
        if ($lines.Count -eq 1 -and $started -gt [IO.File]::GetLastWriteTimeUtc($PidFile)) {
            return $null
        }

        $path = $process.Path
        if (-not $path) {
            throw "Executable path is unavailable."
        }
        if ([IO.Path]::GetFullPath($path) -ne [IO.Path]::GetFullPath($Config.RuntimePath)) {
            return $null
        }

        # A legacy record has no creation time. Verify the invocation before
        # treating an older process running the same executable as this MCP.
        if ($lines.Count -eq 1) {
            $commandLine = (Get-CimInstance Win32_Process -Filter "ProcessId=$mcpPid" -ErrorAction Stop).CommandLine
            if (-not $commandLine -or $commandLine -notmatch '^\s*(?:"[^"]+"|\S+)(?:\s+(?<arguments>.*))?$') {
                throw "Cannot identify the invocation from the legacy PID record."
            }
            if ([string]$Matches.arguments -cne $Config.RuntimeArguments) {
                return $null
            }
        }

        if (-not $process.HasExited) {
            return $process
        }
    }
    catch {
        if (-not $process.HasExited) {
            throw "Cannot verify MCP process identity for PID ${mcpPid}: $($_.Exception.Message)"
        }
    }
}
