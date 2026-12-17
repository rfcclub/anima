# codexia (Windows): start Codex as a roster agent.
# Called by agent-loader (via codexia.cmd), which sets AGENT_NAME and AGENT_IDENTITY_FILE and passes
# the identity projection file as the first argument, the way the main host's codexia receives it.
# Fails closed: the harness is not started unless AGENT_NAME is safe, the identity file is readable
# and non-empty, and its content can be embedded in a TOML literal string. CODEXIA_BIN overrides the
# codex binary, which is otherwise found on PATH.

$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
    [Console]::Error.WriteLine("codexia: $Message")
    exit 1
}

function Format-WinArg([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) {
        return '""'
    }
    if ($Value -notmatch '[\s"]') {
        return $Value
    }
    $sb = New-Object System.Text.StringBuilder
    [void]$sb.Append('"')
    $backslashes = 0
    for ($i = 0; $i -lt $Value.Length; $i++) {
        $ch = $Value[$i]
        if ($ch -eq '\') {
            $backslashes++
        } elseif ($ch -eq '"') {
            [void]$sb.Append('\', $backslashes * 2 + 1)
            [void]$sb.Append('"')
            $backslashes = 0
        } else {
            if ($backslashes -gt 0) {
                [void]$sb.Append('\', $backslashes)
                $backslashes = 0
            }
            [void]$sb.Append($ch)
        }
    }
    if ($backslashes -gt 0) {
        [void]$sb.Append('\', $backslashes * 2)
    }
    [void]$sb.Append('"')
    return $sb.ToString()
}

function Format-CmdArg([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) {
        return '""'
    }
    if ($Value -notmatch '[\s"&|<>()^]') {
        return $Value
    }
    return Format-WinArg $Value
}

# Capture all arguments verbatim without PowerShell parameter binding.
$hostArgs = @($args)

# 1. Validate AGENT_NAME (non-empty, safe single path segment).
$agentName = [Environment]::GetEnvironmentVariable('AGENT_NAME')
if ([string]::IsNullOrWhiteSpace($agentName)) {
    Fail 'AGENT_NAME is not set, start through agent-loader'
}
if ($agentName -notmatch '^[A-Za-z0-9][A-Za-z0-9_-]*$') {
    Fail "invalid AGENT_NAME: $agentName"
}

# 2. The identity file comes first, as on the main host, and must be the one the loader prepared.
$identityFile = $hostArgs[0]
if ([string]::IsNullOrWhiteSpace($identityFile)) {
    Fail 'usage: codexia <identity-context.md> [codex arguments...]'
}
$preparedIdentity = [Environment]::GetEnvironmentVariable('AGENT_IDENTITY_FILE')
if ([string]::IsNullOrWhiteSpace($preparedIdentity)) {
    Fail 'AGENT_IDENTITY_FILE is not set'
}
if (-not [string]::Equals($identityFile, $preparedIdentity, [System.StringComparison]::OrdinalIgnoreCase)) {
    Fail "first argument is not AGENT_IDENTITY_FILE: $identityFile"
}
$codexArgs = @($hostArgs | Select-Object -Skip 1)

# 3. Read the identity: unreadable or empty fails closed before anything starts.
try {
    $identityBytes = [System.IO.File]::ReadAllBytes($identityFile)
} catch {
    Fail "unreadable identity: $identityFile"
}
if ($null -eq $identityBytes -or $identityBytes.Length -eq 0) {
    Fail "identity file is empty: $identityFile"
}

$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$identityText = $utf8NoBom.GetString($identityBytes)
if ($identityText.Length -gt 0 -and $identityText[0] -eq [char]0xFEFF) {
    $identityText = $identityText.Substring(1)
}
# A TOML multiline literal string ends at the first ''' inside it.
if ($identityText.Contains("'''")) {
    Fail "identity contains the TOML literal delimiter ('''): $identityFile"
}

# 4. Resolve the codex binary (CODEXIA_BIN override or 'codex' on PATH).
$codexBinOverride = [Environment]::GetEnvironmentVariable('CODEXIA_BIN')
$codexBin = $null
if (-not [string]::IsNullOrWhiteSpace($codexBinOverride)) {
    if ([System.IO.File]::Exists($codexBinOverride)) {
        $codexBin = [System.IO.Path]::GetFullPath($codexBinOverride)
    } else {
        $cmdInfo = Get-Command -Name $codexBinOverride -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cmdInfo -and -not [string]::IsNullOrWhiteSpace($cmdInfo.Source)) {
            $codexBin = $cmdInfo.Source
        } else {
            Fail "CODEXIA_BIN not found: $codexBinOverride"
        }
    }
} else {
    $cmdInfo = Get-Command -Name 'codex' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmdInfo -and -not [string]::IsNullOrWhiteSpace($cmdInfo.Source)) {
        $codexBin = $cmdInfo.Source
    } else {
        Fail 'codex binary not found on PATH'
    }
}

# 5. Start codex with the identity as developer context, passing the remaining arguments through.
$childArgs = @('-c', "developer_instructions = '''$identityText'''") + $codexArgs

$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.UseShellExecute = $false
$ext = [System.IO.Path]::GetExtension($codexBin).ToLowerInvariant()
if ($ext -eq '.cmd' -or $ext -eq '.bat') {
    $comspec = [Environment]::GetEnvironmentVariable('ComSpec')
    if ([string]::IsNullOrWhiteSpace($comspec)) {
        $comspec = [Environment]::GetEnvironmentVariable('COMSPEC')
    }
    if ([string]::IsNullOrWhiteSpace($comspec)) {
        $comspec = 'cmd.exe'
    }
    $psi.FileName = $comspec
    $formattedArgs = @($childArgs | ForEach-Object { Format-CmdArg $_ })
    $innerCmd = if ($formattedArgs.Count -gt 0) {
        '"' + $codexBin + '" ' + ($formattedArgs -join ' ')
    } else {
        '"' + $codexBin + '"'
    }
    $psi.Arguments = '/d /c "' + $innerCmd + '"'
} elseif ($ext -eq '.ps1') {
    $psi.FileName = 'powershell.exe'
    $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $codexBin) + $childArgs
    $psi.Arguments = (@($psArgs | ForEach-Object { Format-WinArg $_ }) -join ' ')
} else {
    $psi.FileName = $codexBin
    $psi.Arguments = (@($childArgs | ForEach-Object { Format-WinArg $_ }) -join ' ')
}

$proc = [System.Diagnostics.Process]::Start($psi)
if ($null -eq $proc) {
    Fail "failed to start $codexBin"
}
$proc.WaitForExit()
exit $proc.ExitCode
