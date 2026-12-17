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

# 5. Write agent.md atomically as UTF-8 without BOM.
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
$agentMdContent = $frontmatter + "`n" + $identityText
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

# 6. Apply subcommand rule: prepend --agent <AGENT_NAME> unless args[0] is a subcommand or --agent is already set.
$hasAgentFlag = $false
foreach ($arg in $hostArgs) {
    if ($arg -eq '--') {
        break
    }
    if ($arg -ceq '--agent' -or $arg -clike '--agent=*') {
        $hasAgentFlag = $true
        break
    }
}
if (-not $hasAgentFlag -and ($hostArgs.Count -eq 0 -or $hostArgs[0].StartsWith('-'))) {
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
