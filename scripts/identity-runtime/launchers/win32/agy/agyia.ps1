# agyia (Windows): start Antigravity CLI (agy) as a roster agent.
# Called by agent-loader (via agyia.cmd), which sets AGENT_NAME and AGENT_IDENTITY_FILE.
# Fails closed: the harness is not started unless AGENT_NAME is safe, AGENT_IDENTITY_FILE is
# readable and non-empty, and the agy binary is available.

$ErrorActionPreference = 'Stop'

function Fail([string]$Message) {
    [Console]::Error.WriteLine("agyia: $Message")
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

# A .cmd/.bat harness is started as `cmd /d /c "<harness> <args>"`, so its arguments are
# parsed by cmd.exe rather than the C runtime, and Format-WinArg's backslash escaping is
# wrong there: cmd.exe does not treat '\' as an escape, so an escaped quote would still
# toggle its quote state and expose the following '&', '|' or '>' to cmd. Two forms cannot
# be encoded safely, so they are rejected instead of quoted:
#   - '"', because no escaping form is read back as one literal quote by both cmd's batch
#     tokenizer and the program the harness forwards to;
#   - CR/LF, because cmd.exe ends the command line at a newline even inside quotes.
# Every other argument is quoted, which makes cmd's metacharacters literal and keeps the result
# of a '%VAR%' expansion a single argument: unquoted, an expanded path with spaces would split
# into several arguments before the harness parses argv, so a value carrying a '%' is quoted
# too. The expansion itself cannot be prevented from this side and the '%' is not doubled --
# cmd.exe only collapses '%%' back to '%' inside a batch file, not on the command line built
# here -- so a literal '%' is passed through unchanged and a '%VAR%' reference still expands.
# A quoted argument that ends in backslashes needs its trailing run doubled: cmd.exe forwards
# the command line unchanged through %*, and the program that parses it (the C runtime or
# CommandLineToArgvW) reads the '\' before the closing quote as an escape, which would lose the
# closing quote and swallow the next argument. Doubling the run makes that reader produce the
# original backslashes with the quote still a delimiter; cmd.exe itself never reinterprets '\'.
# A harness that reads a parameter as %~1 instead sees the doubled backslashes, because %~1
# strips the quotes before any such reader runs; forwarding %* to the real program is what this
# quoting targets.
function Format-CmdArg([string]$Value) {
    if ([string]::IsNullOrEmpty($Value)) {
        return '""'
    }
    if ($Value -match '["\r\n]') {
        Fail "unsupported .cmd/.bat harness argument (quote or newline): $Value"
    }
    if ($Value -notmatch '[\s&|<>()^%]') {
        return $Value
    }
    $trailingBackslashes = 0
    for ($i = $Value.Length - 1; $i -ge 0 -and $Value[$i] -eq '\'; $i--) {
        $trailingBackslashes++
    }
    if ($trailingBackslashes -gt 0) {
        return '"' + $Value + ('\' * $trailingBackslashes) + '"'
    }
    return '"' + $Value + '"'
}

# Capture all arguments verbatim without PowerShell parameter binding.
$hostArgs = @($args)

# 1. Validate AGENT_NAME. It must be an agent id in the shape AGENT_ID_PATTERN
# (src/identity-runtime/contract/agent-identity.ts) and kiroia.ts accept: lowercase letters,
# digits, inner hyphens and underscores, at most 64 characters. agent-loader's own roster gate
# is narrower (no '_'), so this accepts the wider contract shape rather than rejecting an id a
# direct caller may legitimately pass. The shape keeps the name a single path segment for the
# per-agent directories and a plain YAML scalar below (an underscore is safe in both), so it
# can carry no newline, '#', quote, ':' or separator that would break or extend the
# frontmatter. The pattern ends with \z rather than $ so a trailing newline cannot slip through.
$agentName = [Environment]::GetEnvironmentVariable('AGENT_NAME')
if ([string]::IsNullOrWhiteSpace($agentName)) {
    Fail 'AGENT_NAME is not set, start through agent-loader'
}
if ($agentName -cnotmatch '^[a-z0-9][a-z0-9_-]{0,63}\z') {
    Fail "invalid AGENT_NAME: $agentName"
}

# 2. Validate AGENT_IDENTITY_FILE (non-empty, readable, and non-zero bytes).
$identityFile = [Environment]::GetEnvironmentVariable('AGENT_IDENTITY_FILE')
if ([string]::IsNullOrWhiteSpace($identityFile)) {
    Fail 'AGENT_IDENTITY_FILE is not set'
}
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

# 3. Resolve agy binary (AGYIA_BIN override or 'agy' on PATH).
$agyBinOverride = [Environment]::GetEnvironmentVariable('AGYIA_BIN')
$agyBin = $null
if (-not [string]::IsNullOrWhiteSpace($agyBinOverride)) {
    if ([System.IO.File]::Exists($agyBinOverride)) {
        $agyBin = [System.IO.Path]::GetFullPath($agyBinOverride)
    } else {
        $cmdInfo = Get-Command -Name $agyBinOverride -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($null -ne $cmdInfo -and -not [string]::IsNullOrWhiteSpace($cmdInfo.Source)) {
            $agyBin = $cmdInfo.Source
        } else {
            Fail "AGYIA_BIN not found: $agyBinOverride"
        }
    }
} else {
    $cmdInfo = Get-Command -Name 'agy' -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -ne $cmdInfo -and -not [string]::IsNullOrWhiteSpace($cmdInfo.Source)) {
        $agyBin = $cmdInfo.Source
    } else {
        Fail 'agy binary not found on PATH'
    }
}

# 4. Prepare per-agent home, config directory, AppData, and working directory.
$realHome = [Environment]::GetEnvironmentVariable('USERPROFILE')
if ([string]::IsNullOrWhiteSpace($realHome)) {
    $realHome = [Environment]::GetEnvironmentVariable('HOME')
}
if ([string]::IsNullOrWhiteSpace($realHome)) {
    $realHome = [Environment]::GetFolderPath('UserProfile')
}

$agyBase = [Environment]::GetEnvironmentVariable('AGYIA_BASE')
if ([string]::IsNullOrWhiteSpace($agyBase)) {
    $agyBase = Join-Path (Join-Path $realHome '.workspace-harness') $agentName
}

$agentHome = Join-Path $agyBase 'agy-home'
$agentDir = Join-Path (Join-Path (Join-Path (Join-Path $agentHome '.gemini') 'config') 'agents') $agentName
$appDataRoaming = Join-Path (Join-Path $agentHome 'AppData') 'Roaming'
$appDataLocal = Join-Path (Join-Path $agentHome 'AppData') 'Local'
$animaWork = Join-Path $agyBase 'anima'
$workDir = if (Test-Path -LiteralPath $animaWork -PathType Container) { $animaWork } else { Join-Path $agyBase 'work' }

foreach ($dir in @($agentHome, $agentDir, $appDataRoaming, $appDataLocal, $workDir)) {
    [void][System.IO.Directory]::CreateDirectory($dir)
}

# The identity projection separates its sections with '---' lines. A YAML reader that scans
# past the closing delimiter could take one as a new document, so indent it by one space: it
# still renders as a markdown thematic break (CommonMark allows up to three) but is no longer
# a document marker. Every other line of the identity is written unchanged.
function Protect-YamlBody([string]$Text) {
    return [regex]::Replace($Text, '(?m)^(---(?=\s|$))', ' $1')
}

# 5. Write agent.md atomically as UTF-8 without BOM. AGENT_NAME has the safe-id shape above,
# so it is a bare YAML scalar in name and description. The closing delimiter is
# written before the identity body, and the body's own document separators are indented,
# so nothing in the identity can add to or override the frontmatter.
$frontmatter = @(
    '---'
    "name: $agentName"
    "description: Colony agent $agentName."
    'mainAgent: true'
    'subagent: false'
    'model: inherit'
    'tools:'
    '  - read_file'
    '  - edit_file'
    '  - write_file'
    '  - run_command'
    '  - search_web'
    '  - manage_task'
    '  - schedule'
    '  - send_message'
    '  - generate_image'
    '---'
    ''
) -join "`n"
$agentMdContent = $frontmatter + "`n" + (Protect-YamlBody $identityText)
$agentMdPath = Join-Path $agentDir 'agent.md'
$tmpPath = Join-Path $agentDir (".agent.md.tmp.$PID." + [Guid]::NewGuid().ToString('N'))

try {
    [System.IO.File]::WriteAllText($tmpPath, $agentMdContent, $utf8NoBom)
    Move-Item -LiteralPath $tmpPath -Destination $agentMdPath -Force
} catch {
    if (Test-Path -LiteralPath $tmpPath) {
        Remove-Item -LiteralPath $tmpPath -Force -ErrorAction SilentlyContinue
    }
    Fail "failed to write agent definition: $agentMdPath"
}

# 6. Apply subcommand rule: prepend --agent <AGENT_NAME> when there are no arguments or the
# first one is an option, but never when the caller already names the agent, which would
# otherwise reach agy as a duplicated --agent. A '--agent' after '--' is a literal argument,
# not an option, so the scan stops there.
$hasAgentFlag = $false
foreach ($arg in $hostArgs) {
    if ($arg -ceq '--') {
        break
    }
    if ($arg -ceq '--agent' -or $arg.StartsWith('--agent=')) {
        $hasAgentFlag = $true
        break
    }
}
if (-not $hasAgentFlag -and ($hostArgs.Count -eq 0 -or ([string]$hostArgs[0]).StartsWith('-'))) {
    $childArgs = @('--agent', $agentName) + $hostArgs
} else {
    $childArgs = @($hostArgs)
}

# 7. Build ProcessStartInfo with clean child environment (no leaked secrets).
$psi = New-Object System.Diagnostics.ProcessStartInfo
$psi.UseShellExecute = $false
$psi.WorkingDirectory = $workDir
$psi.EnvironmentVariables.Clear()

$safeOsVars = @(
    'SystemRoot', 'WINDIR', 'SystemDrive', 'COMSPEC', 'ComSpec', 'PATHEXT',
    'PATH', 'Path', 'TEMP', 'TMP', 'OS', 'PROCESSOR_ARCHITECTURE',
    'NUMBER_OF_PROCESSORS', 'ProgramFiles', 'ProgramFiles(x86)',
    'CommonProgramFiles', 'CommonProgramFiles(x86)', 'ProgramData'
)
foreach ($varName in $safeOsVars) {
    $val = [Environment]::GetEnvironmentVariable($varName)
    if ($null -ne $val) {
        $psi.EnvironmentVariables[$varName] = $val
    }
}

$psi.EnvironmentVariables['HOME'] = $agentHome
$psi.EnvironmentVariables['USERPROFILE'] = $agentHome
$psi.EnvironmentVariables['APPDATA'] = $appDataRoaming
$psi.EnvironmentVariables['LOCALAPPDATA'] = $appDataLocal
$psi.EnvironmentVariables['AGENT_NAME'] = $agentName

$meshRunDir = [Environment]::GetEnvironmentVariable('MESH_SIDECAR_RUN_DIR')
if ([string]::IsNullOrWhiteSpace($meshRunDir)) {
    $meshRunDir = Join-Path (Join-Path (Join-Path $realHome '.anima') 'run') 'mesh'
}
$psi.EnvironmentVariables['MESH_SIDECAR_RUN_DIR'] = $meshRunDir

$optionalPassthroughs = @(
    'AGY_ENABLE_SHARED_SERVER', 'TERM', 'COLORTERM', 'TERM_PROGRAM',
    'WT_SESSION', 'WT_PROFILE_ID', 'LANG'
)
foreach ($varName in $optionalPassthroughs) {
    $val = [Environment]::GetEnvironmentVariable($varName)
    if (-not [string]::IsNullOrEmpty($val)) {
        $psi.EnvironmentVariables[$varName] = $val
    }
}

# 8. Configure interpreter wrapper for .cmd/.bat/.ps1 or direct execution for binaries.
$ext = [System.IO.Path]::GetExtension($agyBin).ToLowerInvariant()
if ($ext -eq '.cmd' -or $ext -eq '.bat') {
    $comspec = [Environment]::GetEnvironmentVariable('ComSpec')
    if ([string]::IsNullOrWhiteSpace($comspec)) {
        $comspec = [Environment]::GetEnvironmentVariable('COMSPEC')
    }
    if ([string]::IsNullOrWhiteSpace($comspec)) {
        $comspec = 'cmd.exe'
    }
    $psi.FileName = $comspec
    $quotedBin = '"' + $agyBin + '"'
    $formattedArgs = @($childArgs | ForEach-Object { Format-CmdArg $_ })
    $innerCmd = if ($formattedArgs.Count -gt 0) {
        $quotedBin + ' ' + ($formattedArgs -join ' ')
    } else {
        $quotedBin
    }
    $psi.Arguments = '/d /c "' + $innerCmd + '"'
} elseif ($ext -eq '.ps1') {
    $psi.FileName = 'powershell.exe'
    $psArgs = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $agyBin) + $childArgs
    $psi.Arguments = (@($psArgs | ForEach-Object { Format-WinArg $_ })) -join ' '
} else {
    $psi.FileName = $agyBin
    $psi.Arguments = (@($childArgs | ForEach-Object { Format-WinArg $_ })) -join ' '
}

$proc = [System.Diagnostics.Process]::Start($psi)
if ($null -eq $proc) {
    Fail "failed to start $agyBin"
}
$proc.WaitForExit()
exit $proc.ExitCode
