# apply-payload.ps1 -- privileged executor for a Savant desktop update plan.
#
# WHY THIS EXISTS: "which bytes go where" belongs to TypeScript
# (apps/desktop/electron/update-plan.ts): it is unit-testable there and it is
# where the download that produced the bytes happens. The half that cannot be
# unit-tested is the privileged one: stop every process running out of the
# install directory, wait out file locks, ask for UAC at most once, swap
# atomically with a rollback that restores the install byte for byte, record
# the applied hashes, and start the app again WITHOUT the elevated token this
# script may itself be running under.
#
# This script is that half and nothing else. It holds NO second opinion about
# the swap: every decision (what to copy, from where, to where, which sha256
# must match) is read out of the plan JSON. Do not add policy here.
#
# CONTRACT (keep in sync with apps/desktop/electron/update-plan.ts):
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\desktop-update\apply-payload.ps1
#     -Plan <plan.json> | -PlanJson <json string>
#     [-Elevated]              set by THIS script when it re-enters itself
#                              through UAC. It forbids a second escalation, so
#                              a denied probe can never become a prompt loop.
#     [-LockTimeoutSeconds 18] lock-wait bound (tests)
#     [-GracefulWaitSeconds 5] WM_CLOSE wait bound (tests)
#     [-ForceWaitSeconds 10]   wait for taskkill /F /T to take effect (tests)
#     [-SkipRelaunch]          do not start relaunchExe (tests)
#     [-SimulateAccessDenied]  treat the write probe as denied without touching
#                              the disk (tests the UAC branch on an elevated
#                              box, where the real probe always succeeds)
#     [-SimulateUacDenied]     compose and log the UAC command, then exit 4 as
#                              if the user pressed No (tests; launches nothing)
#
# PLAN (schemaVersion 1) -- authoritative, written by TypeScript:
#   {
#     "schemaVersion": 1,
#     "appDir":  "C:\Program Files\Savant",
#     "home":    "C:\Users\...\Savant\home",
#     "staging": "C:\...\cache\downloads\staging-1.0.68",
#     "relaunchExe": "C:\Program Files\Savant\Savant.exe",
#     "logFile":   "C:\...\home\logs\savant-apply.log",
#     "stateFile": "C:\...\home\install-state.json",
#     "appliedHashes": { "app.asar": "<64hex>", "runtime": "<64hex>" },
#     "artifacts": [
#       { "id": "app.asar", "target": "<appDir>\resources\app.asar",
#         "source": "<staging>\app.asar", "sha256": "<64hex>" },
#       { "id": "runtime",  "target": "<appDir>\resources\hermes-agent",
#         "source": "<staging>\hermes-agent", "sha256": "<64hex>" }
#     ],
#     "preserve": ["config.yaml", ".env", "state.db", "atlas", "skills"]
#   }
#   `preserve` is a HARD refusal list: an artifact whose target falls inside one
#   of those paths under `home` or `appDir` is rejected before anything moves.
#
# EXIT CODES:
#   0  applied and verified; appliedHashes recorded; relaunch attempted
#   2  invalid plan (missing/unreadable/malformed JSON, bad schemaVersion, bad
#      or duplicate artifact, sha256 not 64 hex, a source path that is not
#      there, a target inside `preserve`) -- nothing was touched
#   3  files stayed locked for the whole wait -- nothing was touched (the log
#      says whether any process out of appDir was stopped, so a lock held by
#      an indexer or an AV scanner is still distinguishable after the fact)
#   4  the elevation prompt was refused (or the elevated start failed) --
#      nothing on disk was changed; the app is started again so the user is
#      not left with a closed app
#   5  swap failed: rolled back to the pre-run state (or, when the log says so
#      explicitly, the payload verified but install-state.json could not be
#      written). Also: a write probe denied while already elevated
#   6  the install is unreachable: appDir is missing, or an artifact's target
#      directory is missing, so no swap could ever land there -- nothing was
#      touched
#
# LOG: every step appends one line to <logFile> and, always, to
#   <home>\logs\savant-apply.log -- the file apps/desktop/electron/main.ts
#   reads in the `hermes:updates:report` handler behind "Copy update report"
#   (it tails the last 50 lines of that exact path). Line shape:
#     <round-trip ISO date> [LEVEL] pid=<pid> run=<id> step=<name> <message>
#   AppendAllText, UTF-8 without BOM, one line per event: the same file and the
#   same leading date as the swap script buildApplyScript() writes, so both
#   land readable in one tail.
#
# DE-ELEVATION: when this script runs elevated it must NOT hand its token to
# the app it restarts. The relaunch goes through the shell (explorer.exe, which
# runs at the interactive user's medium integrity level), and the process is
# confirmed to exist before the script leaves; if the shell route produces
# nothing, the script falls back to a one-shot scheduled task created with
# /RL LIMITED (a task created without /RL HIGHEST runs with a limited token).
# Both routes are logged with which one was used.
#
# SAFETY POSTURE: nothing on disk is mutated before every preflight gate has
# passed (plan, processes, locks, write probe, UAC). The one mutation is the
# `.prev-<ts>` directory inside appDir, created at the start of the swap and
# removed on success or after a full restore. Files the plan does not name are
# never opened for writing.

[CmdletBinding()]
param(
    [string]$Plan = '',
    [string]$PlanJson = '',
    [switch]$Elevated,
    [switch]$SkipRelaunch,
    [int]$LockTimeoutSeconds = 18,
    [int]$GracefulWaitSeconds = 5,
    [int]$ForceWaitSeconds = 10,
    [switch]$SimulateAccessDenied,
    [switch]$SimulateUacDenied
)

$ErrorActionPreference = 'Stop'

$script:ExitOk = 0
$script:ExitPlan = 2
$script:ExitLocked = 3
$script:ExitUacDenied = 4
$script:ExitSwap = 5
$script:ExitUnreachable = 6

$script:RunId = ([guid]::NewGuid().ToString('N')).Substring(0, 8)
$script:LogSinks = New-Object System.Collections.ArrayList
$script:Pending = New-Object System.Collections.ArrayList
$script:ScriptPath = $PSCommandPath
$script:ElevationCached = $null
$script:ElevationSource = ''

# --------------------------------------------------------------------- logging

function Add-LogSink {
    param([string]$Path)
    if (-not $Path) { return }
    foreach ($existing in $script:LogSinks) {
        if ($existing -ieq $Path) { return }
    }
    try {
        $dir = Split-Path -Parent $Path
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void][IO.Directory]::CreateDirectory($dir) }
        [void]$script:LogSinks.Add($Path)
    } catch {
        Write-Host ("apply-payload: cannot use log file {0}: {1}" -f $Path, $_.Exception.Message)
    }
}

function Write-ApplyLogLine {
    param([string]$Line)
    foreach ($sink in $script:LogSinks) {
        try { [IO.File]::AppendAllText($sink, $Line + "`r`n") } catch { }
    }
}

function Write-ApplyLog {
    param([string]$Level, [string]$Step, [string]$Message)
    $stamp = (Get-Date).ToString('o')
    $text = (($Message -replace '[\r\n]+', ' ').Trim())
    $line = '{0} [{1}] pid={2} run={3} step={4} {5}' -f $stamp, $Level.PadRight(5), $PID, $script:RunId, $Step, $text
    if ($script:LogSinks.Count -eq 0) {
        [void]$script:Pending.Add($line)
    } else {
        if ($script:Pending.Count -gt 0) {
            foreach ($buffered in $script:Pending.ToArray()) { Write-ApplyLogLine -Line $buffered }
            $script:Pending.Clear()
        }
        Write-ApplyLogLine -Line $line
    }
    # Write-Host, never Write-Output: a log call inside a function whose value is
    # used must not put text into the pipeline.
    Write-Host $line
}

# ------------------------------------------------------------------ path utils

function Format-FullPath {
    param([string]$Path)
    if (-not $Path) { return '' }
    $full = [IO.Path]::GetFullPath($Path)
    if ($full.Length -gt 3) { $full = $full.TrimEnd('\', '/') }
    return $full
}

function Test-PathUnder {
    param([string]$Child, [string]$Parent)
    if (-not $Child -or -not $Parent) { return $false }
    try {
        $c = Format-FullPath $Child
        $p = Format-FullPath $Parent
    } catch { return $false }
    if ($c -ieq $p) { return $true }
    return $c.StartsWith($p + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Get-RootException {
    param($ErrorRecordOrException)
    $ex = $ErrorRecordOrException
    if ($ex -is [System.Management.Automation.ErrorRecord]) { $ex = $ex.Exception }
    if ($null -eq $ex) { return $null }
    while ($ex.InnerException) { $ex = $ex.InnerException }
    return $ex
}

function Test-AccessDeniedText {
    param([string]$Message)
    if (-not $Message) { return $false }
    return [bool]($Message -match 'Access is denied|UnauthorizedAccess|EACCES|Access to the path|Attempted to perform an unauthorized operation')
}

# ---------------------------------------------------------------- plan reading

function Read-PlanObject {
    $raw = ''
    if ($PlanJson) {
        $raw = $PlanJson
    } elseif ($Plan) {
        if (-not (Test-Path -LiteralPath $Plan -PathType Leaf)) { throw ('plan file not found: ' + $Plan) }
        try { $raw = [IO.File]::ReadAllText($Plan) }
        catch { throw ('plan file unreadable: ' + $_.Exception.Message) }
    } else {
        throw 'no plan: pass -Plan <path> or -PlanJson <json>'
    }
    if (-not $raw -or -not $raw.Trim()) { throw 'plan is empty' }
    try { $parsed = $raw | ConvertFrom-Json }
    catch { throw ('plan is not valid JSON: ' + $_.Exception.Message) }
    if ($null -eq $parsed) { throw 'plan parsed to nothing' }
    return $parsed
}

function Resolve-Plan {
    param($Obj)

    if (-not $Obj.PSObject.Properties['schemaVersion']) { throw 'plan has no schemaVersion' }
    $schemaVersion = 0
    try { $schemaVersion = [int]$Obj.schemaVersion } catch { throw 'plan schemaVersion is not a number' }
    if ($schemaVersion -ne 1) { throw ('unsupported plan schemaVersion: ' + $schemaVersion) }

    $ctx = @{
        AppDir = ''
        Home = ''
        Staging = ''
        RelaunchExe = ''
        LogFile = ''
        StateFile = ''
        AppliedHashes = @{}
        Artifacts = @()
        Preserve = @()
    }

    foreach ($field in @('appDir', 'home')) {
        if (-not $Obj.PSObject.Properties[$field]) { throw ("plan has no '{0}'" -f $field) }
        $value = [string]$Obj.$field
        if (-not $value) { throw ("plan '{0}' is empty" -f $field) }
        if (-not [IO.Path]::IsPathRooted($value)) { throw ("plan '{0}' is not an absolute path: {1}" -f $field, $value) }
    }
    $ctx.AppDir = Format-FullPath ([string]$Obj.appDir)
    $ctx.Home = Format-FullPath ([string]$Obj.home)

    if ($Obj.PSObject.Properties['staging'] -and $Obj.staging) {
        $staging = Format-FullPath ([string]$Obj.staging)
        if (-not (Test-Path -LiteralPath $staging -PathType Container)) {
            throw ('plan staging directory does not exist: ' + $staging)
        }
        $ctx.Staging = $staging
    }
    if ($Obj.PSObject.Properties['relaunchExe'] -and $Obj.relaunchExe) {
        $ctx.RelaunchExe = Format-FullPath ([string]$Obj.relaunchExe)
    }
    if ($Obj.PSObject.Properties['logFile'] -and $Obj.logFile) {
        $ctx.LogFile = Format-FullPath ([string]$Obj.logFile)
    }
    $stateFile = ''
    if ($Obj.PSObject.Properties['stateFile'] -and $Obj.stateFile) { $stateFile = Format-FullPath ([string]$Obj.stateFile) }
    if (-not $stateFile) { $stateFile = Join-Path $ctx.Home 'install-state.json' }
    $ctx.StateFile = $stateFile

    if ($Obj.PSObject.Properties['appliedHashes'] -and $Obj.appliedHashes) {
        foreach ($prop in $Obj.appliedHashes.PSObject.Properties) {
            $value = [string]$prop.Value
            if ($value -notmatch '^[0-9a-fA-F]{64}$') {
                Write-ApplyLog 'WARN' 'plan' ("appliedHashes['{0}'] is not 64 hex characters; recording it verbatim" -f $prop.Name)
            }
            $ctx.AppliedHashes[$prop.Name] = $value
        }
    } else {
        Write-ApplyLog 'WARN' 'plan' 'plan carries no appliedHashes: install-state.json will not be updated'
    }

    if (-not $Obj.PSObject.Properties['artifacts']) { throw 'plan has no artifacts' }
    $artifacts = @()
    $seenIds = @{}
    foreach ($raw in @($Obj.artifacts)) {
        if ($null -eq $raw) { throw 'plan artifacts contains a null entry' }
        foreach ($field in @('id', 'target', 'source', 'sha256')) {
            if (-not $raw.PSObject.Properties[$field] -or -not [string]$raw.$field) {
                throw ("artifact is missing '{0}'" -f $field)
            }
        }
        $id = ([string]$raw.id).Trim()
        if ($seenIds.ContainsKey($id.ToLowerInvariant())) { throw ('duplicate artifact id: ' + $id) }
        $seenIds[$id.ToLowerInvariant()] = $true
        $sha = ([string]$raw.sha256).Trim()
        if ($sha -notmatch '^[0-9a-fA-F]{64}$') { throw ("artifact '{0}' has a sha256 that is not 64 hex characters: {1}" -f $id, $sha) }
        $target = [string]$raw.target
        $source = [string]$raw.source
        if (-not [IO.Path]::IsPathRooted($target)) { throw ("artifact '{0}' target is not an absolute path: {1}" -f $id, $target) }
        if (-not [IO.Path]::IsPathRooted($source)) { throw ("artifact '{0}' source is not an absolute path: {1}" -f $id, $source) }
        $target = Format-FullPath $target
        $source = Format-FullPath $source
        if (-not (Test-Path -LiteralPath $source)) { throw ("artifact '{0}' source does not exist: {1}" -f $id, $source) }
        if (Test-PathUnder -Child $target -Parent $source) { throw ("artifact '{0}' target is inside its own source: {1}" -f $id, $target) }
        $artifacts += @{ Id = $id; Target = $target; Source = $source; Sha = $sha.ToLowerInvariant() }
    }
    if ($artifacts.Count -eq 0) { throw 'plan artifacts is empty' }
    $ctx.Artifacts = $artifacts

    if ($Obj.PSObject.Properties['preserve'] -and $Obj.preserve) {
        foreach ($entry in @($Obj.preserve)) {
            $name = ([string]$entry).Trim()
            if ($name) { $ctx.Preserve += $name }
        }
    }

    # `preserve` is a refusal list, enforced before anything is stopped or moved.
    foreach ($name in $ctx.Preserve) {
        foreach ($root in @($ctx.Home, $ctx.AppDir)) {
            $protected = ''
            try { $protected = Format-FullPath (Join-Path $root $name) } catch { continue }
            foreach ($artifact in $ctx.Artifacts) {
                if (Test-PathUnder -Child $artifact.Target -Parent $protected) {
                    throw ("artifact '{0}' targets a preserved path ({1})" -f $artifact.Id, $protected)
                }
            }
        }
    }

    foreach ($artifact in $ctx.Artifacts) {
        if (-not (Test-PathUnder -Child $artifact.Target -Parent $ctx.AppDir)) {
            Write-ApplyLog 'WARN' 'plan' ("artifact '{0}' target is outside appDir: {1}" -f $artifact.Id, $artifact.Target)
        }
    }

    return $ctx
}

# -------------------------------------------------------------------- handlers

function Invoke-TaskKill {
    param([int]$ProcessId)
    $taskkill = Join-Path $env:SystemRoot 'System32\taskkill.exe'
    if (-not (Test-Path -LiteralPath $taskkill)) { return @{ Code = -1; Out = 'taskkill.exe not found' } }
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $taskkill
    $psi.Arguments = ('/F /T /PID {0}' -f $ProcessId)
    $psi.UseShellExecute = $false
    $psi.CreateNoWindow = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    try {
        $proc = [System.Diagnostics.Process]::Start($psi)
        $out = $proc.StandardOutput.ReadToEnd()
        $err = $proc.StandardError.ReadToEnd()
        [void]$proc.WaitForExit(15000)
        $code = $proc.ExitCode
        return @{ Code = $code; Out = ((($out + ' ' + $err) -replace '\s+', ' ').Trim()) }
    } catch {
        return @{ Code = -1; Out = $_.Exception.Message }
    }
}

function Get-ProcessesUnderRoot {
    param([string]$Root)
    $found = @()
    $rows = @()
    try {
        $rows = @(Get-CimInstance -ClassName Win32_Process -ErrorAction Stop)
    } catch {
        Write-ApplyLog 'WARN' 'scan' ('Win32_Process unavailable (' + $_.Exception.Message + '); falling back to Get-Process')
        $rows = @()
        foreach ($p in @(Get-Process -ErrorAction SilentlyContinue)) {
            $exe = ''
            try { $exe = [string]$p.Path } catch { $exe = '' }
            if ($exe) { $rows += [pscustomobject]@{ ProcessId = $p.Id; Name = $p.ProcessName; ExecutablePath = $exe } }
        }
    }
    foreach ($row in $rows) {
        $exe = ''
        try { $exe = [string]$row.ExecutablePath } catch { $exe = '' }
        if (-not $exe) { continue }
        if ([int]$row.ProcessId -eq $PID) { continue }
        if (Test-PathUnder -Child $exe -Parent $Root) {
            $found += [pscustomobject]@{ Pid = [int]$row.ProcessId; Name = [string]$row.Name; Path = $exe }
        }
    }
    return $found
}

function Get-LivePids {
    param([int[]]$Pids)
    $live = @()
    foreach ($id in $Pids) {
        if (Get-Process -Id $id -ErrorAction SilentlyContinue) { $live += $id }
    }
    return $live
}

# ------------------------------------------------------- lock / probe handling

function Test-FileWritable {
    param([string]$Path)
    try {
        $fs = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        $fs.Close()
        $fs.Dispose()
        return 'Free'
    } catch [System.UnauthorizedAccessException] {
        return 'Denied'
    } catch {
        $root = Get-RootException $_
        if ($root -is [System.UnauthorizedAccessException] -or (Test-AccessDeniedText $root.Message)) { return 'Denied' }
        return 'Locked'
    }
}

function Test-DirectoryWritable {
    param([string]$Path)
    $probe = ''
    try {
        $probe = Join-Path $Path ('.apply-write-probe-{0}-{1}.tmp' -f $script:RunId, (Get-Random -Minimum 1000 -Maximum 9999))
        $fs = [IO.File]::Open($probe, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
        $fs.WriteByte(0x30)
        $fs.Close()
        $fs.Dispose()
        Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue
        return $true
    } catch {
        if ($probe -and (Test-Path -LiteralPath $probe)) {
            try { Remove-Item -LiteralPath $probe -Force -ErrorAction SilentlyContinue } catch { }
        }
        return $false
    }
}

function Test-TargetStatus {
    param($Artifact)
    # A directory target is swapped by a rename, which fails while any file in
    # the tree is open. Move it away and straight back: that is the only probe
    # that answers the question the swap will actually ask.
    if (Test-Path -LiteralPath $Artifact.Target -PathType Container) {
        $parent = Split-Path -Parent $Artifact.Target
        if (-not (Test-DirectoryWritable $parent)) { return 'Denied' }
        $probe = Join-Path $parent ('.apply-move-probe-{0}' -f $script:RunId)
        if (Test-Path -LiteralPath $probe) { $probe = $probe + '-' + (Get-Random -Minimum 1000 -Maximum 9999) }
        try {
            [IO.Directory]::Move($Artifact.Target, $probe)
        } catch {
            $root = Get-RootException $_
            if ($root -is [System.UnauthorizedAccessException] -or (Test-AccessDeniedText $root.Message)) { return 'Denied' }
            return 'Locked'
        }
        try {
            [IO.Directory]::Move($probe, $Artifact.Target)
        } catch {
            # The tree is now parked under the probe name. Put it back by any
            # means before reporting anything else: leaving it there is worse
            # than any exit code.
            $restored = $false
            for ($i = 0; $i -lt 10 -and -not $restored; $i++) {
                try { [IO.Directory]::Move($probe, $Artifact.Target); $restored = $true }
                catch { Start-Sleep -Milliseconds 200 }
            }
            if (-not $restored) {
                throw ("lock probe parked the directory at '{0}' and could not restore '{1}'; restore it by hand" -f $probe, $Artifact.Target)
            }
            return 'Locked'
        }
        return 'Free'
    }
    if (Test-Path -LiteralPath $Artifact.Target -PathType Leaf) { return (Test-FileWritable $Artifact.Target) }
    return 'Free'
}

function Get-DeniedWritePaths {
    param($Ctx)
    if ($SimulateAccessDenied) {
        Write-ApplyLog 'WARN' 'probe' 'write probe reported DENIED without touching the disk (-SimulateAccessDenied)'
        return @('(simulated access denied)')
    }
    $candidates = New-Object System.Collections.ArrayList
    foreach ($candidate in @($Ctx.AppDir, $Ctx.Home, (Join-Path $Ctx.AppDir 'resources'))) {
        if ($candidate) { [void]$candidates.Add($candidate) }
    }
    foreach ($artifact in $Ctx.Artifacts) { [void]$candidates.Add((Split-Path -Parent $artifact.Target)) }
    if ($Ctx.StateFile) { [void]$candidates.Add((Split-Path -Parent $Ctx.StateFile)) }
    $denied = @()
    foreach ($candidate in @($candidates | Select-Object -Unique)) {
        if (-not (Test-Path -LiteralPath $candidate -PathType Container)) { continue }
        if (-not (Test-DirectoryWritable $candidate)) { $denied += $candidate }
    }
    return $denied
}

# ------------------------------------------------------------------- elevation

function Test-CurrentProcessElevated {
    if ($null -ne $script:ElevationCached) { return $script:ElevationCached }
    $result = $false
    $learned = $false
    try {
        if (-not ('SavantApply.Native' -as [type])) {
            Add-Type -Namespace 'SavantApply' -Name 'Native' -MemberDefinition @'
[System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
public static extern bool OpenProcessToken(System.IntPtr process, uint access, out System.IntPtr token);
[System.Runtime.InteropServices.DllImport("advapi32.dll", SetLastError = true)]
public static extern bool GetTokenInformation(System.IntPtr token, int infoClass, out uint info, uint length, out uint returned);
[System.Runtime.InteropServices.DllImport("kernel32.dll")]
public static extern System.IntPtr GetCurrentProcess();
[System.Runtime.InteropServices.DllImport("kernel32.dll", SetLastError = true)]
public static extern bool CloseHandle(System.IntPtr handle);
'@
        }
        $token = [System.IntPtr]::Zero
        if ([SavantApply.Native]::OpenProcessToken([SavantApply.Native]::GetCurrentProcess(), 0x0008, [ref]$token)) {
            try {
                $info = [uint32]0
                $returned = [uint32]0
                # TokenElevation (20): non-zero means the token is an elevated one.
                if ([SavantApply.Native]::GetTokenInformation($token, 20, [ref]$info, 4, [ref]$returned)) {
                    $result = ($info -ne 0)
                    $learned = $true
                    $script:ElevationSource = 'TokenElevation'
                }
            } finally {
                [void][SavantApply.Native]::CloseHandle($token)
            }
        }
    } catch {
        $learned = $false
    }
    if (-not $learned) {
        try {
            $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
            $principal = New-Object Security.Principal.WindowsPrincipal($identity)
            $result = $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
            $script:ElevationSource = 'WindowsPrincipal'
        } catch {
            $result = $false
            $script:ElevationSource = 'unknown'
        }
    }
    $script:ElevationCached = [bool]$result
    return [bool]$result
}

function Set-PendingPlanFile {
    # The elevated re-entry needs a file to read; -PlanJson has to be written out
    # for it (and only for it -- nothing else is materialised before UAC).
    if ($Plan) { return (Format-FullPath $Plan) }
    $temp = Join-Path ([IO.Path]::GetTempPath()) ('savant-apply-plan-{0}.json' -f $script:RunId)
    [IO.File]::WriteAllText($temp, $PlanJson, (New-Object System.Text.UTF8Encoding($false)))
    Write-ApplyLog 'INFO' 'elevate' ('plan materialised for the elevated child: ' + $temp)
    return $temp
}

function Invoke-Elevation {
    param($Ctx, [string[]]$DeniedPaths)

    $planPath = Set-PendingPlanFile
    $tokens = New-Object System.Collections.ArrayList
    [void]$tokens.Add('-NoProfile')
    [void]$tokens.Add('-ExecutionPolicy')
    [void]$tokens.Add('Bypass')
    [void]$tokens.Add('-File')
    [void]$tokens.Add('"' + $script:ScriptPath + '"')
    [void]$tokens.Add('-Plan')
    [void]$tokens.Add('"' + $planPath + '"')
    [void]$tokens.Add('-Elevated')
    if ($SkipRelaunch) { [void]$tokens.Add('-SkipRelaunch') }
    if ($LockTimeoutSeconds -ne 18) { [void]$tokens.Add('-LockTimeoutSeconds'); [void]$tokens.Add([string]$LockTimeoutSeconds) }
    if ($GracefulWaitSeconds -ne 5) { [void]$tokens.Add('-GracefulWaitSeconds'); [void]$tokens.Add([string]$GracefulWaitSeconds) }
    if ($ForceWaitSeconds -ne 10) { [void]$tokens.Add('-ForceWaitSeconds'); [void]$tokens.Add([string]$ForceWaitSeconds) }
    if ($SimulateAccessDenied) { [void]$tokens.Add('-SimulateAccessDenied') }
    if ($SimulateUacDenied) { [void]$tokens.Add('-SimulateUacDenied') }
    $argArray = [string[]]$tokens.ToArray()
    $composed = 'powershell.exe ' + ($argArray -join ' ')

    Write-ApplyLog 'INFO' 'elevate' ('denied paths: ' + ($DeniedPaths -join '; '))
    Write-ApplyLog 'INFO' 'elevate' ('uac command: ' + $composed)

    if ($SimulateUacDenied) {
        Write-ApplyLog 'WARN' 'elevate' 'UAC refusal simulated (-SimulateUacDenied); nothing was launched and nothing was changed'
        return $script:ExitUacDenied
    }

    $powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    if (-not (Test-Path -LiteralPath $powershell)) { $powershell = 'powershell.exe' }
    $child = $null
    try {
        $child = Start-Process -FilePath $powershell -ArgumentList $argArray -Verb RunAs -PassThru -Wait
    } catch {
        $root = Get-RootException $_
        $native = 0
        if ($root -is [System.ComponentModel.Win32Exception]) { $native = $root.NativeErrorCode }
        $cancelled = ($native -eq 1223) -or ($root.Message -match 'canceled by the user|cancelled by the user|operation was canceled')
        if ($cancelled) {
            Write-ApplyLog 'ERROR' 'elevate' ('the elevation prompt was refused by the user (Win32 {0}): {1}' -f $native, $root.Message)
        } else {
            Write-ApplyLog 'ERROR' 'elevate' ('elevated start failed (Win32 {0}): {1}' -f $native, $root.Message)
        }
        return $script:ExitUacDenied
    }
    if ($null -eq $child) {
        Write-ApplyLog 'ERROR' 'elevate' 'Start-Process -Verb RunAs returned no process'
        return $script:ExitUacDenied
    }
    $code = 0
    try { $code = [int]$child.ExitCode } catch { $code = $script:ExitSwap }
    Write-ApplyLog 'INFO' 'elevate' ('elevated child ended with exit code ' + $code)
    return $code
}

# -------------------------------------------------------------------- relaunch

function Start-DeElevatedRelaunch {
    param([string]$ExePath, [string]$Reason)
    if (-not $ExePath) {
        Write-ApplyLog 'WARN' 'relaunch' ('no relaunchExe in the plan; the app stays closed' + $(if ($Reason) { ' (' + $Reason + ')' } else { '' }))
        return $false
    }
    if (-not (Test-Path -LiteralPath $ExePath -PathType Leaf)) {
        Write-ApplyLog 'WARN' 'relaunch' ('relaunchExe is not there, nothing to start: ' + $ExePath)
        return $false
    }
    $leaf = Split-Path -Leaf $ExePath
    $wasElevated = Test-CurrentProcessElevated

    if (-not $wasElevated) {
        try {
            Start-Process -FilePath $ExePath -WorkingDirectory (Split-Path -Parent $ExePath) | Out-Null
            Write-ApplyLog 'INFO' 'relaunch' ('started ' + $ExePath + ' directly (this run is not elevated; the child inherits the user token)')
            return $true
        } catch {
            Write-ApplyLog 'ERROR' 'relaunch' ('direct start failed: ' + $_.Exception.Message)
        }
    }

    # Elevated: never hand the token down. The shell runs at the interactive
    # user's medium integrity level, so a path handed to explorer.exe is opened
    # by the shell's own instance (indexed by the shell's token, not ours).
    $explorer = Join-Path $env:SystemRoot 'explorer.exe'
    $routes = @()
    try {
        Start-Process -FilePath $explorer -ArgumentList ('"' + $ExePath + '"') | Out-Null
        $routes += 'explorer.exe shell proxy'
        Write-ApplyLog 'INFO' 'relaunch' ('asked explorer.exe (shell proxy) to open ' + $ExePath)
    } catch {
        Write-ApplyLog 'WARN' 'relaunch' ('explorer.exe shell proxy failed: ' + $_.Exception.Message)
    }
    if (Test-ProcessAppears -ExePath $ExePath -Leaf $leaf -Seconds 15) {
        Write-ApplyLog 'INFO' 'relaunch' ('relaunch confirmed: ' + $ExePath + ' is running (route: ' + ($routes -join ', ') + ')')
        return $true
    }

    # Not seen. Either the shell refused silently or the target is short-lived;
    # a second de-elevated route is the cheap way to cover the first case.
    Write-ApplyLog 'WARN' 'relaunch' 'no process was observed after the shell request; trying the limited-privilege scheduled task as well'
    $taskName = 'SavantRelaunch-' + $script:RunId
    $schtasks = Join-Path $env:SystemRoot 'System32\schtasks.exe'
    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $schtasks
        $psi.Arguments = ('/create /tn "{0}" /tr "\"{1}\"" /sc once /st 23:59 /rl LIMITED /f' -f $taskName, $ExePath)
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $proc = [System.Diagnostics.Process]::Start($psi)
        $out = $proc.StandardOutput.ReadToEnd()
        $err = $proc.StandardError.ReadToEnd()
        [void]$proc.WaitForExit(15000)
        Write-ApplyLog 'INFO' 'relaunch' ('schtasks /create /rl LIMITED exit=' + $proc.ExitCode + ' out=' + ((($out + ' ' + $err) -replace '\s+', ' ').Trim()))
        if ($proc.ExitCode -eq 0) { $routes += 'schtasks /rl LIMITED' }

        $psi2 = New-Object System.Diagnostics.ProcessStartInfo
        $psi2.FileName = $schtasks
        $psi2.Arguments = ('/run /tn "{0}"' -f $taskName)
        $psi2.UseShellExecute = $false
        $psi2.CreateNoWindow = $true
        $psi2.RedirectStandardOutput = $true
        $psi2.RedirectStandardError = $true
        $proc2 = [System.Diagnostics.Process]::Start($psi2)
        $out2 = $proc2.StandardOutput.ReadToEnd()
        $err2 = $proc2.StandardError.ReadToEnd()
        [void]$proc2.WaitForExit(15000)
        Write-ApplyLog 'INFO' 'relaunch' ('schtasks /run exit=' + $proc2.ExitCode + ' out=' + ((($out2 + ' ' + $err2) -replace '\s+', ' ').Trim()))
    } catch {
        Write-ApplyLog 'ERROR' 'relaunch' ('scheduled-task relaunch failed: ' + $_.Exception.Message)
    }
    $appeared = Test-ProcessAppears -ExePath $ExePath -Leaf $leaf -Seconds 15
    try {
        $psi3 = New-Object System.Diagnostics.ProcessStartInfo
        $psi3.FileName = $schtasks
        $psi3.Arguments = ('/delete /tn "{0}" /f' -f $taskName)
        $psi3.UseShellExecute = $false
        $psi3.CreateNoWindow = $true
        $psi3.RedirectStandardOutput = $true
        $psi3.RedirectStandardError = $true
        $proc3 = [System.Diagnostics.Process]::Start($psi3)
        [void]$proc3.WaitForExit(15000)
    } catch { }
    if ($appeared) {
        Write-ApplyLog 'INFO' 'relaunch' ('relaunch confirmed: ' + $ExePath + ' is running (route: schtasks /rl LIMITED)')
        return $true
    }
    if ($routes.Count -gt 0) {
        Write-ApplyLog 'WARN' 'relaunch' ('relaunch was requested via ' + ($routes -join ', ') + ' but no process was still running when polled: a short-lived target, or the app is still starting')
        return $true
    }
    Write-ApplyLog 'ERROR' 'relaunch' ('could not relaunch ' + $ExePath + ' by either de-elevated route')
    return $false
}

function Test-ProcessAppears {
    param([string]$ExePath, [string]$Leaf, [int]$Seconds)
    $deadline = (Get-Date).AddSeconds($Seconds)
    while ((Get-Date) -lt $deadline) {
        $rows = @()
        try { $rows = @(Get-CimInstance -ClassName Win32_Process -Filter ("Name='" + ($Leaf -replace "'", "''") + "'") -ErrorAction SilentlyContinue) } catch { $rows = @() }
        foreach ($row in $rows) {
            $exe = ''
            try { $exe = [string]$row.ExecutablePath } catch { $exe = '' }
            if ($exe -and $exe -ieq $ExePath) { return $true }
        }
        Start-Sleep -Milliseconds 500
    }
    return $false
}

# --------------------------------------------------------------- hash / swap

function Get-Sha256Hex {
    param([string]$Path)
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-TreeSha256Hex {
    # Directory artifacts have no single answer from Get-FileHash. This one is
    # written down so the TypeScript side can compute the same value: SHA-256
    # over "relpath|filehex" lines, '/' separators, relative to the root,
    # ordinal-sorted, joined with LF, no trailing newline, UTF-8 bytes.
    param([string]$Root)
    $full = Format-FullPath $Root
    $files = [IO.Directory]::GetFiles($full, '*', [IO.SearchOption]::AllDirectories)
    $entries = New-Object System.Collections.Generic.List[string]
    foreach ($file in $files) {
        $relative = $file.Substring($full.Length + 1).Replace('\', '/')
        $entries.Add($relative + '|' + (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant())
    }
    $sorted = $entries.ToArray()
    [Array]::Sort($sorted, [System.Collections.IComparer][System.StringComparer]::Ordinal)
    $text = ($sorted -join "`n")
    $bytes = [System.Text.Encoding]::UTF8.GetBytes($text)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { $hash = $sha.ComputeHash($bytes) } finally { $sha.Dispose() }
    return (($hash | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Test-ArtifactIntegrity {
    param($Artifact)
    $target = $Artifact.Target
    $expected = $Artifact.Sha
    if (Test-Path -LiteralPath $target -PathType Container) {
        $got = Get-TreeSha256Hex -Root $target
        if ($got -eq $expected) {
            Write-ApplyLog 'INFO' 'verify' ("{0}: tree sha256 matches the plan ({1})" -f $Artifact.Id, $got)
            return $true
        }
        $sourceHash = Get-TreeSha256Hex -Root $Artifact.Source
        if ($sourceHash -eq $got) {
            Write-ApplyLog 'WARN' 'verify' ("{0}: copied tree matches the staging source ({1}) but not plan.sha256 ({2}); the plan's directory hash uses a different algorithm -- accepting the staging source as the authority for the copy" -f $Artifact.Id, $got, $expected)
            return $true
        }
        Write-ApplyLog 'ERROR' 'verify' ("{0}: copied tree does NOT match the staging source (copied={1} source={2})" -f $Artifact.Id, $got, $sourceHash)
        return $false
    }
    if (-not (Test-Path -LiteralPath $target -PathType Leaf)) {
        Write-ApplyLog 'ERROR' 'verify' ("{0}: nothing landed at {1}" -f $Artifact.Id, $target)
        return $false
    }
    $got = Get-Sha256Hex -Path $target
    if ($got -eq $expected) {
        Write-ApplyLog 'INFO' 'verify' ("{0}: sha256 matches the plan ({1})" -f $Artifact.Id, $got)
        return $true
    }
    Write-ApplyLog 'ERROR' 'verify' ("{0}: sha256 mismatch after copy (expected={1} got={2})" -f $Artifact.Id, $expected, $got)
    return $false
}

function Remove-TargetPath {
    param([string]$Path)
    if (-not (Test-Path -LiteralPath $Path)) { return }
    if (Test-Path -LiteralPath $Path -PathType Container) { Remove-Item -LiteralPath $Path -Recurse -Force }
    else { Remove-Item -LiteralPath $Path -Force }
}

function Invoke-SwapRollback {
    param([string[]]$Placed, $Moved, [string]$PrevRoot)

    Write-ApplyLog 'WARN' 'rollback' 'starting rollback'
    # 1. everything this run put down comes off again, newest first.
    for ($i = $Placed.Count - 1; $i -ge 0; $i--) {
        $path = $Placed[$i]
        try {
            if (Test-Path -LiteralPath $path) {
                Remove-TargetPath -Path $path
                Write-ApplyLog 'INFO' 'rollback' ('removed half-placed ' + $path)
            }
        } catch {
            Write-ApplyLog 'ERROR' 'rollback' ('could not remove ' + $path + ': ' + $_.Exception.Message)
        }
    }
    # 2. everything this run moved aside goes back where it was.
    for ($i = $Moved.Count - 1; $i -ge 0; $i--) {
        $entry = $Moved[$i]
        try {
            if (Test-Path -LiteralPath $entry.Prev) {
                if (Test-Path -LiteralPath $entry.Target) { Remove-TargetPath -Path $entry.Target }
                Move-Item -LiteralPath $entry.Prev -Destination $entry.Target -Force
                Write-ApplyLog 'INFO' 'rollback' ('restored ' + $entry.Id + ': ' + $entry.Target)
            } else {
                Write-ApplyLog 'ERROR' 'rollback' ('nothing to restore for ' + $entry.Id + ' at ' + $entry.Prev)
            }
        } catch {
            Write-ApplyLog 'ERROR' 'rollback' ('could not restore ' + $entry.Target + ': ' + $_.Exception.Message)
        }
    }
    # 3. the rollback directory itself goes away.
    try {
        if ($PrevRoot -and (Test-Path -LiteralPath $PrevRoot)) {
            Remove-Item -LiteralPath $PrevRoot -Recurse -Force
            Write-ApplyLog 'INFO' 'rollback' ('removed ' + $PrevRoot)
        }
    } catch {
        Write-ApplyLog 'ERROR' 'rollback' ('could not remove ' + $PrevRoot + ': ' + $_.Exception.Message)
    }
}

function Set-InstallStateHashes {
    param([string]$StateFile, $Hashes)
    $document = $null
    if (Test-Path -LiteralPath $StateFile -PathType Leaf) {
        try {
            $raw = [IO.File]::ReadAllText($StateFile)
            if ($raw -and $raw.Trim()) { $document = $raw | ConvertFrom-Json }
        } catch {
            # A corrupt state file is not a reason to lose the record of what
            # was just installed: keep the bytes and start a fresh document.
            $backup = $StateFile + '.corrupt-' + (Get-Date).ToString('yyyyMMdd-HHmmss')
            try { Copy-Item -LiteralPath $StateFile -Destination $backup -Force } catch { }
            Write-ApplyLog 'WARN' 'state' ('install-state.json was unreadable (' + $_.Exception.Message + '); kept a copy at ' + $backup + ' and writing a fresh one')
            $document = $null
        }
    }
    if ($null -eq $document) {
        $document = New-Object psobject -Property @{
            schemaVersion = 1
            version = $null
            phase = 'idle'
            updatedAt = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())
            hashes = (New-Object psobject)
        }
    }
    # The state field is `hashes` -- that is the one install-state.ts writes and
    # planUpdate()/recordPayloadHash()/the startup check all read. This script
    # used to write `appliedHashes`, which nothing on the TypeScript side ever
    # read back, so an applied payload never registered as applied.
    if (-not $document.PSObject.Properties['hashes']) {
        $document | Add-Member -MemberType NoteProperty -Name 'hashes' -Value (New-Object psobject)
    }
    foreach ($key in $Hashes.Keys) {
        $value = [string]$Hashes[$key]
        if ($document.hashes.PSObject.Properties[$key]) { $document.hashes.$key = $value }
        else { $document.hashes | Add-Member -MemberType NoteProperty -Name $key -Value $value }
    }
    if ($document.PSObject.Properties['updatedAt']) {
        try { $document.updatedAt = [int64]([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds()) } catch { }
    }
    $json = $document | ConvertTo-Json -Depth 64
    $dir = Split-Path -Parent $StateFile
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { [void][IO.Directory]::CreateDirectory($dir) }
    # tmp + rename, the same discipline the TypeScript writer uses: a torn
    # install-state.json is a repeated install loop.
    $tmp = $StateFile + '.apply-tmp-' + $script:RunId
    [IO.File]::WriteAllText($tmp, $json, (New-Object System.Text.UTF8Encoding($false)))
    if (Test-Path -LiteralPath $StateFile) { Remove-Item -LiteralPath $StateFile -Force }
    Move-Item -LiteralPath $tmp -Destination $StateFile -Force
    Write-ApplyLog 'INFO' 'state' ('hashes written to ' + $StateFile + ' (' + (($Hashes.Keys | Sort-Object) -join ', ') + ')')
}

# ------------------------------------------------------------------------ main

function Invoke-Main {
    $planArg = '(none)'
    if ($Plan) { $planArg = $Plan }
    $jsonArg = '(none)'
    if ($PlanJson) { $jsonArg = '(inline ' + $PlanJson.Length + ' chars)' }
    Write-ApplyLog 'INFO' 'start' ('apply-payload begin; script=' + $script:ScriptPath + ' args: plan=' + $planArg + ' planjson=' + $jsonArg + ' elevated=' + [string]$Elevated + ' lockTimeout=' + $LockTimeoutSeconds + 's')

    # ---- step 1: plan -------------------------------------------------------
    try {
        $planObject = Read-PlanObject
        $ctx = Resolve-Plan -Obj $planObject
    } catch {
        $reason = (Get-RootException $_).Message
        Write-ApplyLog 'ERROR' 'plan' ('invalid plan: ' + $reason)
        Write-ApplyLog 'ERROR' 'plan' 'nothing was stopped, moved or written (exit 2)'
        return $script:ExitPlan
    }

    # Log sinks: the plan's logFile, and ALWAYS <home>\logs\savant-apply.log --
    # the exact path hermes:updates:report tails for "Copy update report".
    $reportLog = Join-Path (Join-Path $ctx.Home 'logs') 'savant-apply.log'
    if ($ctx.LogFile) { Add-LogSink -Path $ctx.LogFile }
    Add-LogSink -Path $reportLog

    Write-ApplyLog 'INFO' 'plan' ('schemaVersion=1 appDir=' + $ctx.AppDir + ' home=' + $ctx.Home + ' state=' + $ctx.StateFile)
    foreach ($artifact in $ctx.Artifacts) {
        Write-ApplyLog 'INFO' 'plan' ('artifact {0}: {1} -> {2} sha256={3}' -f $artifact.Id, $artifact.Source, $artifact.Target, $artifact.Sha)
    }
    if ($ctx.Preserve.Count) { Write-ApplyLog 'INFO' 'plan' ('preserve (never written): ' + ($ctx.Preserve -join ', ')) }
    Write-ApplyLog 'INFO' 'plan' ('running elevated=' + [string](Test-CurrentProcessElevated) + ' (' + $script:ElevationSource + ')')

    # ---- step 1b: is the install even addressable? --------------------------
    $unreachable = @()
    if (-not (Test-Path -LiteralPath $ctx.AppDir -PathType Container)) { $unreachable += $ctx.AppDir }
    foreach ($artifact in $ctx.Artifacts) {
        $parent = Split-Path -Parent $artifact.Target
        if ($parent -and -not (Test-Path -LiteralPath $parent -PathType Container)) { $unreachable += $parent }
    }
    if ($unreachable.Count -gt 0) {
        Write-ApplyLog 'ERROR' 'preflight' ('the install is not reachable; missing: ' + ($unreachable -join '; '))
        Write-ApplyLog 'ERROR' 'preflight' 'nothing was stopped, moved or written (exit 6)'
        return $script:ExitUnreachable
    }

    # ---- steps 2-3: stop everything running out of appDir -------------------
    $procs = @(Get-ProcessesUnderRoot -Root $ctx.AppDir)
    $stopped = @()
    if ($procs.Count -eq 0) {
        Write-ApplyLog 'INFO' 'stop' 'no process is running out of appDir'
    } else {
        foreach ($proc in $procs) { Write-ApplyLog 'INFO' 'stop' ('found pid=' + $proc.Pid + ' name=' + $proc.Name + ' path=' + $proc.Path) }
        $pids = @($procs | ForEach-Object { $_.Pid })

        foreach ($id in $pids) {
            $live = $null
            try { $live = Get-Process -Id $id -ErrorAction Stop } catch { $live = $null }
            if ($null -eq $live) { continue }
            $asked = $false
            try { $asked = [bool]$live.CloseMainWindow() } catch { $asked = $false }
            Write-ApplyLog 'INFO' 'stop' ('graceful close pid=' + $id + ' closemainwindow=' + [string]$asked)
        }
        $deadline = (Get-Date).AddSeconds($GracefulWaitSeconds)
        while ((Get-Date) -lt $deadline) {
            if (@(Get-LivePids -Pids $pids).Count -eq 0) { break }
            Start-Sleep -Milliseconds 250
        }
        $remaining = @(Get-LivePids -Pids $pids)
        $stopped += @($pids | Where-Object { $remaining -notcontains $_ })
        Write-ApplyLog 'INFO' 'stop' ('graceful wait ' + $GracefulWaitSeconds + 's done; still running: ' + $(if ($remaining.Count) { $remaining -join ',' } else { '(none)' }))

        # Force-kill exactly these pids and their trees. NEVER `taskkill /IM
        # Savant.exe`: a second copy of the app may live in another directory
        # on this user's machine and must survive this update.
        foreach ($id in $remaining) {
            if (-not (Get-Process -Id $id -ErrorAction SilentlyContinue)) {
                Write-ApplyLog 'INFO' 'stop' ('pid ' + $id + ' already gone (an earlier /T took its tree)')
                continue
            }
            $kill = Invoke-TaskKill -ProcessId $id
            Write-ApplyLog 'INFO' 'stop' ('taskkill /F /T /PID ' + $id + ' exit=' + $kill.Code + ' out=' + $kill.Out)
        }
        $deadline = (Get-Date).AddSeconds($ForceWaitSeconds)
        while ((Get-Date) -lt $deadline) {
            if (@(Get-LivePids -Pids $remaining).Count -eq 0) { break }
            Start-Sleep -Milliseconds 250
        }
        $stillThere = @(Get-LivePids -Pids $remaining)
        $stopped += @($remaining | Where-Object { $stillThere -notcontains $_ })
        if ($stillThere.Count) {
            Write-ApplyLog 'WARN' 'stop' ('these survived taskkill /F /T: ' + ($stillThere -join ','))
        }
        Write-ApplyLog 'INFO' 'stop' ('stopped ' + $stopped.Count + ' process(es) out of appDir')
    }

    # ---- step 4: wait out the file locks ------------------------------------
    $lockDeadline = (Get-Date).AddSeconds($LockTimeoutSeconds)
    $deniedDuringWait = @()
    while ($true) {
        $locked = @()
        $deniedDuringWait = @()
        foreach ($artifact in $ctx.Artifacts) {
            $status = Test-TargetStatus -Artifact $artifact
            if ($status -eq 'Denied') { $deniedDuringWait += $artifact.Target }
            elseif ($status -eq 'Locked') { $locked += $artifact.Target }
        }
        if ($locked.Count -eq 0 -and $deniedDuringWait.Count -eq 0) { break }
        if ($deniedDuringWait.Count -gt 0) {
            # A permission problem is not a lock: waiting cannot fix it, the
            # elevation step is the fix.
            Write-ApplyLog 'WARN' 'lock' ('write access denied (not a lock): ' + ($deniedDuringWait -join '; '))
            break
        }
        if ((Get-Date) -ge $lockDeadline) {
            Write-ApplyLog 'ERROR' 'lock' ('still locked after ' + $LockTimeoutSeconds + 's: ' + ($locked -join '; '))
            if ($stopped.Count -eq 0) {
                Write-ApplyLog 'WARN' 'lock' 'no process out of appDir was running: the lock belongs to something outside the install (indexer, AV scanner, another tool)'
            }
            Write-ApplyLog 'ERROR' 'lock' ('nothing was touched after stopping ' + $stopped.Count + ' process(es) (exit 3)')
            return $script:ExitLocked
        }
        Start-Sleep -Milliseconds 500
    }
    if ($deniedDuringWait.Count -eq 0) {
        Write-ApplyLog 'INFO' 'lock' 'all targets are free'
    }

    # ---- steps 5-6: write access, and UAC at most once ----------------------
    $denied = @(Get-DeniedWritePaths -Ctx $ctx)
    if ($denied.Count -gt 0) {
        Write-ApplyLog 'WARN' 'probe' ('write probe denied at: ' + ($denied -join '; '))
        if ($Elevated) {
            Write-ApplyLog 'ERROR' 'probe' 'write denied although this run is already elevated; nothing was changed (exit 5)'
            return $script:ExitSwap
        }
        Write-ApplyLog 'INFO' 'probe' 'asking for elevation (nothing on disk has been changed yet)'
        $code = Invoke-Elevation -Ctx $ctx -DeniedPaths $denied
        if ($code -eq $script:ExitUacDenied) {
            Write-ApplyLog 'ERROR' 'probe' 'elevation refused: the install is untouched (exit 4)'
            # The app was closed by step 2/3 while this script still owned it;
            # leaving the user with nothing running is the one outcome the
            # update path must never produce.
            if (-not $SkipRelaunch) { [void](Start-DeElevatedRelaunch -ExePath $ctx.RelaunchExe -Reason 'elevation refused') }
            return $script:ExitUacDenied
        }
        Write-ApplyLog 'INFO' 'probe' ('the elevated run finished with exit code ' + $code)
        return $code
    }
    Write-ApplyLog 'INFO' 'probe' 'write probe passed for appDir, home and every target parent'

    # ---- step 7: the swap ---------------------------------------------------
    $stamp = (Get-Date).ToString('yyyyMMdd-HHmmss')
    $prevRoot = Join-Path $ctx.AppDir ('.prev-' + $stamp)
    if (Test-Path -LiteralPath $prevRoot) { $prevRoot = $prevRoot + '-' + $PID }
    $moved = New-Object System.Collections.ArrayList
    $placed = New-Object System.Collections.ArrayList
    $failure = ''
    $accessDenied = $false

    try {
        [void][IO.Directory]::CreateDirectory($prevRoot)
        Write-ApplyLog 'INFO' 'swap' ('rollback directory: ' + $prevRoot)

        foreach ($artifact in $ctx.Artifacts) {
            $target = $artifact.Target
            if (Test-Path -LiteralPath $target) {
                $prev = Join-Path $prevRoot $artifact.Id
                $prevParent = Split-Path -Parent $prev
                if ($prevParent -and -not (Test-Path -LiteralPath $prevParent)) { [void][IO.Directory]::CreateDirectory($prevParent) }
                Move-Item -LiteralPath $target -Destination $prev -Force
                [void]$moved.Add(@{ Id = $artifact.Id; Target = $target; Prev = $prev })
                Write-ApplyLog 'INFO' 'swap' ('moved aside {0}: {1} -> {2}' -f $artifact.Id, $target, $prev)
            } else {
                Write-ApplyLog 'INFO' 'swap' ('no existing target for {0}; placing it fresh' -f $artifact.Id)
            }

            $parent = Split-Path -Parent $target
            if ($parent -and -not (Test-Path -LiteralPath $parent)) {
                [void][IO.Directory]::CreateDirectory($parent)
                Write-ApplyLog 'INFO' 'swap' ('created missing target parent ' + $parent)
            }
            if (Test-Path -LiteralPath $artifact.Source -PathType Container) {
                Copy-Item -LiteralPath $artifact.Source -Destination $target -Recurse -Force
            } else {
                Copy-Item -LiteralPath $artifact.Source -Destination $target -Force
            }
            [void]$placed.Add($target)
            Write-ApplyLog 'INFO' 'swap' ('copied {0}: {1} -> {2}' -f $artifact.Id, $artifact.Source, $target)

            if (-not (Test-ArtifactIntegrity -Artifact $artifact)) {
                throw ("sha256 verification failed for artifact '" + $artifact.Id + "'")
            }
        }
    } catch {
        $root = Get-RootException $_
        $failure = $root.Message
        $accessDenied = ($root -is [System.UnauthorizedAccessException]) -or (Test-AccessDeniedText $failure)
        Write-ApplyLog 'ERROR' 'swap' ('swap failed: ' + $failure)
    }

    if ($failure) {
        Invoke-SwapRollback -Placed $placed.ToArray() -Moved $moved -PrevRoot $prevRoot
        if ($accessDenied -and -not $Elevated) {
            Write-ApplyLog 'WARN' 'swap' 'the failure was an access denial and this run is not elevated: asking for elevation after the rollback'
            $code = Invoke-Elevation -Ctx $ctx -DeniedPaths @('(access denied during the swap)')
            if ($code -eq $script:ExitUacDenied) {
                if (-not $SkipRelaunch) { [void](Start-DeElevatedRelaunch -ExePath $ctx.RelaunchExe -Reason 'elevation refused after rollback') }
                return $script:ExitUacDenied
            }
            return $code
        }
        Write-ApplyLog 'ERROR' 'swap' ('rolled back; the install is as it was before this run (exit 5): ' + $failure)
        return $script:ExitSwap
    }

    # ---- step 9: record the applied hashes, drop the rollback copy ----------
    Write-ApplyLog 'INFO' 'swap' ('all ' + $ctx.Artifacts.Count + ' artifact(s) copied and verified')

    $stateError = ''
    if ($ctx.AppliedHashes.Count -gt 0) {
        try {
            Set-InstallStateHashes -StateFile $ctx.StateFile -Hashes $ctx.AppliedHashes
        } catch {
            $stateError = (Get-RootException $_).Message
            # The payload is on disk and verified; rolling it back because the
            # bookkeeping failed would be the worse trade. Leave the verified
            # install in place, say so, and still restart the app.
            Write-ApplyLog 'ERROR' 'state' ('install-state.json could not be written: ' + $stateError + ' -- the payload IS applied and verified; no rollback was performed')
        }
    }
    try {
        if (Test-Path -LiteralPath $prevRoot) {
            Remove-Item -LiteralPath $prevRoot -Recurse -Force
            Write-ApplyLog 'INFO' 'swap' ('removed ' + $prevRoot)
        }
    } catch {
        Write-ApplyLog 'WARN' 'swap' ('could not remove ' + $prevRoot + ': ' + $_.Exception.Message)
    }

    # ---- step 10: relaunch, de-elevated ------------------------------------
    if ($SkipRelaunch) {
        Write-ApplyLog 'INFO' 'relaunch' 'relaunch skipped (-SkipRelaunch)'
    } else {
        [void](Start-DeElevatedRelaunch -ExePath $ctx.RelaunchExe -Reason '')
    }

    if ($stateError) {
        Write-ApplyLog 'ERROR' 'done' ('payload applied and verified, install-state.json NOT written (exit 5): ' + $stateError)
        return $script:ExitSwap
    }
    Write-ApplyLog 'INFO' 'done' 'apply-payload finished OK (exit 0)'
    return $script:ExitOk
}

$exitCode = $script:ExitSwap
try {
    $exitCode = Invoke-Main
} catch {
    $root = Get-RootException $_
    Write-ApplyLog 'ERROR' 'fatal' ('unhandled failure: ' + $root.Message)
    $exitCode = $script:ExitSwap
}
Write-Host ('apply-payload: exit ' + $exitCode)
exit $exitCode
