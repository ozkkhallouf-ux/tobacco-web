#Requires -Version 5.1
# ============================================================
# run-edari-archive.ps1  (ASCII only: Windows PowerShell 5.1)
#
# One cycle of the Edari document archive (owner, 2026-12-12): new Edari sales
# invoices (wholesale and retail), receipt vouchers and payment vouchers ->
# PDF (official A4 template) -> Google Drive -> Telegram, through the existing
# archive queue, Drive client and notify function (no parallel system).
# Scheduled by tools/register-edari-archive-task.ps1 only with the owner's
# approval.
#
#   0. modes    : node edari-archive.js --check-modes (local modes file only,
#                 no network). Archive domain not on Edari -> idle, exit 0,
#                 no snapshot is taken (this is the state today: archive=ameen).
#   1. snapshot : tools/edari-read/edari-snapshot.ps1 -Profile full (read only:
#                 single SELECT queries, one connection).
#   2. worker   : node accounting-provider/workers/edari-archive.js --snap <dir>
#                 (detect -> stable -> render + content check -> upload ->
#                 notify -> report). Edari and Ameen are never written.
#
# Safety:
#   1. Real upload/send needs BOTH the worker mode (drive|live in
#      "$StateDir\config.json") AND "$StateDir\archive-enabled.flag". Without
#      the flag every cycle is a dry run (local PDF only, no network).
#      Rollback of automatic sending = delete that flag.
#   2. Historical documents are never sent automatically: the worker keeps a
#      baseline; documents before it go only through an explicit owner-approved
#      catch-up list (edari-archive.js --catch-up), never from this wrapper.
#   3. One cycle at a time: an exclusive lock on "$StateDir\runner.lock"
#      (released by Windows when the process ends) plus the worker's own port
#      lock (47618).
#   4. Host guard: refuses to run anywhere but -ExpectedHost.
#
# Stuck-cycle protection (incident 2026-12-18 21:00 -> 2026-12-19: one cycle hung
# for ~16 hours with no CPU and no connection, kept runner.lock, and every later
# cycle logged "SKIP ... lock held" and exited 0, so the task looked green while
# nothing was sent. Likely chain: Task Scheduler's ExecutionTimeLimit stops only
# the launcher (run-repo-task.ps1), leaving this script and its node child as
# orphans; the worker had no timeout on its Drive and ledger connections):
#   5. Every node call runs as a child process with a hard limit
#      (-CycleTimeoutSeconds for the worker, 60 s for the modes check). Past it
#      the whole process tree is stopped (taskkill /T /F), the cycle exits 124
#      and the owner is alerted. The worker also ends itself earlier
#      (cycleTimeoutSeconds in config.json, default 240 s), and its Drive,
#      ledger and notify connections have their own timeouts.
#   6. Lock held: the holders are identified by command line (this runner,
#      its launcher, or "node ...edari-archive.js --snap", never a manual
#      --catch-up/--baseline/--list-since run) and start time. Holders older
#      than -StaleLockMinutes are stopped (only those processes and their
#      children), the lock is released by Windows when they end, and this cycle
#      continues; the owner is alerted. Younger holders -> BUSY, exit 0 (a real
#      overlap). A lock still held after that, or held by a process that is not
#      ours for longer than -StaleLockMinutes -> exit 3 + alert: a skipped cycle
#      is never reported as success. The lock file itself is never deleted.
#   7. Re-sending is impossible by construction: Drive finds a file already
#      uploaded by its job id, the notify function refuses a job id it already
#      sent, and the emitter ledger (enforce) refuses a second claim.
#   8. Alerts go through tools\send-telegram-notification.ps1 in a separate
#      process (best effort, deduplicated on the server): stuck lock, timeout,
#      -FailAlertAfter consecutive failures, documents late for more than the
#      worker's lateMinutes (its "backlog" output), and one "recovered" message
#      when a cycle succeeds after an alert. "$StateDir\runner-status.json"
#      keeps the last start, last success, consecutive failures and last error.
#
# Optional side steps on the same snapshot (owner, 2026-12-22). Both run even
# when the main worker failed, each as its own bounded process, and neither can
# change this cycle's result or exit code:
#   9. staff bot   : accounting-provider/workers/edari-archive-staff.js - only
#      when "$StateDir\staff-config.json" exists (its own config, secret, state,
#      log and Edge function). Remove that file to stop it.
#  10. expenses    : accounting-provider/workers/edari-expense-alerts.js - only
#      when "$StateDir\expense-alerts.flag" exists: a message to the owner's own
#      bot for every new, edited or deleted expense entry.
#
# Secrets: the accounting worker identity (emitter ledger) is read from
# -EnvFile (outside the repository, NTFS restricted) only while the flag
# exists; values go to this process environment only and are never printed.
# Google and notify secrets stay DPAPI-protected where the Ameen archive keeps
# them; the worker reads them itself.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariArchive',
    [string]$NodeExe = 'node.exe',
    [string]$ExpectedHost = 'OZK2026',
    [int]$KeepRuns = 3,
    [int]$CycleTimeoutSeconds = 300,
    [double]$StaleLockMinutes = 10,
    [int]$FailAlertAfter = 3,
    [string]$SnapshotScript = '',
    [string]$NotifyScript = '',
    [switch]$NoAlerts
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

if ($ExpectedHost -and ($env:COMPUTERNAME -ne $ExpectedHost)) { throw ('edari archive: wrong host ' + $env:COMPUTERNAME) }
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-archive.js'
$snapshotScript = $SnapshotScript
if (-not $snapshotScript) { $snapshotScript = Join-Path $PSScriptRoot 'edari-snapshot.ps1' }
if (-not $NotifyScript) { $NotifyScript = Join-Path $repoRoot 'tools\send-telegram-notification.ps1' }
foreach ($f in @($worker, $snapshotScript)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari archive: missing ' + (Split-Path -Leaf $f)) }
}
if ($KeepRuns -lt 1) { $KeepRuns = 1 }
if ($CycleTimeoutSeconds -lt 5) { $CycleTimeoutSeconds = 5 }
if ($FailAlertAfter -lt 1) { $FailAlertAfter = 1 }
if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { throw ('edari archive: state directory missing: ' + $StateDir) }

$psExe = (Get-Process -Id $PID).Path
$utf8 = New-Object System.Text.UTF8Encoding($false)
$logFile = Join-Path $StateDir ('runner-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
$statusFile = Join-Path $StateDir 'runner-status.json'
function Write-RunnerLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}
function Limit([string]$Text, [int]$Max = 400) {
    if ($null -eq $Text) { return '' }
    $t = ($Text -replace '[\r\n]+', ' ')
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) }
    return $t
}
function UtcNow { return (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ') }
# Arabic owner messages are kept as \u escapes so this file stays ASCII (PowerShell 5.1 reads ANSI).
function U([string]$Escaped) { return [regex]::Unescape($Escaped) }
$MsgStuckRecovered = U '\u26A0\uFE0F \u0623\u0631\u0634\u0641\u0629 \u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A: \u062F\u0648\u0631\u0629 \u0639\u0627\u0644\u0642\u0629 \u0645\u0646\u0630 {0} \u062F\u0642\u064A\u0642\u0629 \u0643\u0627\u0646\u062A \u062A\u0645\u0633\u0643 \u0627\u0644\u0642\u0641\u0644 \u0648\u062A\u0648\u0642\u0641 \u0625\u0631\u0633\u0627\u0644 \u0627\u0644\u0641\u0648\u0627\u062A\u064A\u0631 \u0625\u0644\u0649 \u062A\u064A\u0644\u064A\u063A\u0631\u0627\u0645. \u0623\u064F\u0648\u0642\u0641\u062A \u0627\u0644\u0639\u0645\u0644\u064A\u0627\u062A \u0627\u0644\u0639\u0627\u0644\u0642\u0629 ({1}) \u0648\u062A\u062D\u0631\u0651\u0631 \u0627\u0644\u0642\u0641\u0644\u060C \u0648\u0627\u0644\u062F\u0648\u0631\u0629 \u062A\u0643\u0645\u0644 \u0627\u0644\u0622\u0646 \u0628\u0644\u0627 \u062A\u0643\u0631\u0627\u0631 \u0644\u0645\u0627 \u0623\u064F\u0631\u0633\u0644.'
$MsgStuckFailed = U '\uD83D\uDEA8 \u0623\u0631\u0634\u0641\u0629 \u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A \u0645\u062A\u0648\u0642\u0641\u0629: \u0627\u0644\u0642\u0641\u0644 \u0645\u0645\u0633\u0648\u0643 \u0645\u0646\u0630 {0} \u062F\u0642\u064A\u0642\u0629 \u0648\u0644\u0645 \u064A\u064F\u062D\u0631\u064E\u0651\u0631 ({1}). \u0627\u0644\u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u062C\u062F\u064A\u062F\u0629 \u0644\u0627 \u062A\u064F\u0631\u0633\u0644 \u0625\u0644\u0649 \u062A\u064A\u0644\u064A\u063A\u0631\u0627\u0645 \u062D\u062A\u0649 \u064A\u064F\u0639\u0627\u0644\u062C \u0639\u0644\u0649 OZK2026.'
$MsgTimeout = U '\uD83D\uDEA8 \u0623\u0631\u0634\u0641\u0629 \u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A: \u0627\u0644\u062F\u0648\u0631\u0629 \u062A\u062C\u0627\u0648\u0632\u062A \u0645\u0647\u0644\u062A\u0647\u0627 ({0} \u062B\u0627\u0646\u064A\u0629) \u0641\u0623\u064F\u0648\u0642\u0641\u062A \u0645\u0639 \u0639\u0645\u0644\u064A\u0627\u062A\u0647\u0627. \u0627\u0644\u062F\u0648\u0631\u0629 \u0627\u0644\u062A\u0627\u0644\u064A\u0629 \u062A\u0639\u064A\u062F \u0627\u0644\u0645\u062D\u0627\u0648\u0644\u0629 \u0628\u0644\u0627 \u062A\u0643\u0631\u0627\u0631 \u0644\u0645\u0627 \u0623\u064F\u0631\u0633\u0644.'
$MsgFailing = U '\uD83D\uDEA8 \u0623\u0631\u0634\u0641\u0629 \u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A \u0645\u062A\u0648\u0642\u0641\u0629: {0} \u062F\u0648\u0631\u0627\u062A \u0641\u0627\u0634\u0644\u0629 \u0645\u062A\u062A\u0627\u0644\u064A\u0629\u060C \u0641\u0644\u0627 \u062A\u064F\u0631\u0633\u0644 \u0627\u0644\u0641\u0648\u0627\u062A\u064A\u0631 \u0625\u0644\u0649 \u062A\u064A\u0644\u064A\u063A\u0631\u0627\u0645. \u0622\u062E\u0631 \u062E\u0637\u0623: {1}'
$MsgBacklog = U '\u23F3 \u0645\u0633\u062A\u0646\u062F\u0627\u062A \u0645\u0646 \u0627\u0644\u0625\u062F\u0627\u0631\u064A \u0644\u0645 \u062A\u0635\u0644 \u0625\u0644\u0649 \u062A\u064A\u0644\u064A\u063A\u0631\u0627\u0645 \u0645\u0646\u0630 \u0623\u0643\u062B\u0631 \u0645\u0646 {0} \u062F\u0642\u064A\u0642\u0629 ({1}): {2}'
$MsgRecovered = U '\u2705 \u0623\u0631\u0634\u0641\u0629 \u0641\u0648\u0627\u062A\u064A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A \u0639\u0627\u062F\u062A \u0644\u0644\u0639\u0645\u0644.'
$MsgPurchaseHeld = U '\u26A0\uFE0F \u0645\u0633\u062A\u0646\u062F\u0627\u062A \u0645\u0646 \u0627\u0644\u0625\u062F\u0627\u0631\u064A (\u0645\u0634\u062A\u0631\u064A\u0627\u062A \u0623\u0648 \u0645\u0631\u062A\u062C\u0639\u0627\u062A) \u0645\u062D\u062C\u0648\u0632\u0629 \u0648\u0644\u0645 \u062A\u064F\u0631\u0633\u0644 \u0625\u0644\u0649 \u062A\u064A\u0644\u064A\u063A\u0631\u0627\u0645 ({0}): {1}. \u0644\u0627 \u064A\u064F\u0631\u0633\u0644 \u0631\u0635\u064A\u062F \u063A\u064A\u0631 \u0645\u062B\u0628\u062A \u0645\u0646 \u062F\u0641\u062A\u0631 \u0627\u0644\u0625\u062F\u0627\u0631\u064A\u061B \u062A\u064F\u0639\u0627\u062F \u0645\u062D\u0627\u0648\u0644\u0629 \u0627\u0644\u062A\u062D\u0642\u0642 \u0643\u0644 \u062F\u0648\u0631\u0629. \u0631\u0627\u062C\u0639 \u0643\u0634\u0641 \u0627\u0644\u062D\u0633\u0627\u0628 \u0641\u064A \u0627\u0644\u0625\u062F\u0627\u0631\u064A.'

$MsgStaffFailing = U '\u26A0\uFE0F \u0628\u0648\u062A \u0627\u0644\u0645\u0648\u0638\u0641\u064A\u0646 OZK STAFF \u0645\u062A\u0648\u0642\u0641 \u0639\u0646 \u0627\u0644\u0625\u0631\u0633\u0627\u0644 \u0645\u0646\u0630 {0} \u062F\u0648\u0631\u0627\u062A \u0645\u062A\u062A\u0627\u0644\u064A\u0629 ({1}). \u0628\u0648\u062A \u0627\u0644\u0625\u062F\u0627\u0631\u0629 \u0648\u0627\u0644\u0623\u0631\u0634\u0641\u0629 \u063A\u064A\u0631 \u0645\u062A\u0623\u062B\u0631\u064A\u0646\u060C \u0648\u064A\u064F\u0639\u0627\u062F \u0627\u0644\u0625\u0631\u0633\u0627\u0644 \u062A\u0644\u0642\u0627\u0626\u064A\u0627\u064B \u0639\u0646\u062F \u0632\u0648\u0627\u0644 \u0627\u0644\u0639\u0637\u0644.'

# ---- status (runner-status.json) ----
function Read-Status {
    if (-not (Test-Path -LiteralPath $statusFile -PathType Leaf)) { return [ordered]@{} }
    try {
        $o = [IO.File]::ReadAllText($statusFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $h = [ordered]@{}
        foreach ($p in $o.PSObject.Properties) { $h[$p.Name] = $p.Value }
        return $h
    } catch { return [ordered]@{} }
}
function Write-Status($Status) {
    try {
        $tmp = $statusFile + '.tmp'
        [IO.File]::WriteAllText($tmp, ($Status | ConvertTo-Json -Depth 6), $utf8)
        Move-Item -LiteralPath $tmp -Destination $statusFile -Force
    } catch { Write-RunnerLog ('WARN status not written: ' + (Limit $_.Exception.Message 200)) }
}
function StatusValue($Status, [string]$Name, $Default) {
    if ($Status.Contains($Name) -and $null -ne $Status[$Name]) { return $Status[$Name] }
    return $Default
}

# ---- child processes with a hard limit ----
function Quote-Arg([string]$a) {
    if ($a -eq '') { return '""' }
    if ($a -notmatch '[\s"]') { return $a }
    return '"' + ($a -replace '"', '\"') + '"'
}
# The process and every child (node -> Edge). Fallback: the process alone.
function Stop-Tree([int]$ProcessId) {
    $ErrorActionPreference = 'Continue'
    try { $null = & taskkill.exe /PID $ProcessId /T /F 2>&1 } catch { Stop-Process -Id $ProcessId -Force -ErrorAction SilentlyContinue }
}
function Read-Tail([string]$Path, [int]$Lines = 1) {
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return '' }
    $all = @([IO.File]::ReadAllLines($Path, [Text.Encoding]::UTF8) | Where-Object { $_.Trim() -ne '' })
    return [string](($all | Select-Object -Last $Lines) -join ' ')
}
function Invoke-Bounded([string]$Exe, [string[]]$ArgList, [int]$TimeoutSeconds, [string]$Tag) {
    $runDir = Join-Path $StateDir 'run'
    if (-not (Test-Path -LiteralPath $runDir)) { New-Item -ItemType Directory -Path $runDir -Force | Out-Null }
    $outFile = Join-Path $runDir ($Tag + '.out')
    $errFile = Join-Path $runDir ($Tag + '.err')
    $line = (@($ArgList | ForEach-Object { Quote-Arg ([string]$_) })) -join ' '
    $p = Start-Process -FilePath $Exe -ArgumentList $line -NoNewWindow -PassThru -RedirectStandardOutput $outFile -RedirectStandardError $errFile
    $null = $p.Handle # keeps ExitCode readable under 5.1
    if (-not $p.WaitForExit($TimeoutSeconds * 1000)) {
        Stop-Tree $p.Id
        $null = $p.WaitForExit(15000)
        return @{ Code = 124; TimedOut = $true; Pid = $p.Id; Last = (Read-Tail $outFile); Err = (Read-Tail $errFile 3) }
    }
    $p.WaitForExit()
    $code = $p.ExitCode
    if ($null -eq $code) { $code = 1 }
    return @{ Code = [int]$code; TimedOut = $false; Pid = $p.Id; Last = (Read-Tail $outFile); Err = (Read-Tail $errFile 3) }
}

# ---- owner alerts (separate process: tools\.env never enters this process or the worker) ----
function Send-Alert([string]$Message, [string]$Key, [int]$Minutes) {
    Write-RunnerLog ('ALERT key={0} {1}' -f $Key, (Limit $Message 200))
    if ($NoAlerts) { return }
    if (-not (Test-Path -LiteralPath $NotifyScript -PathType Leaf)) { Write-RunnerLog 'WARN notify script missing'; return }
    try {
        $msg = ($Message -replace '"', "'")
        $r = Invoke-Bounded $psExe @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $NotifyScript,
            '-Message', $msg, '-EventType', 'edari_archive', '-DedupeKey', $Key, '-DedupeMinutes', [string]$Minutes) 60 'notify'
        # The notify script always exits 0; its last line is the only sign of a skipped or failed send.
        if ($r.TimedOut -or $r.Code -ne 0) { Write-RunnerLog ('WARN alert not sent: exit={0} {1}' -f $r.Code, (Limit $r.Err 200)) }
        elseif ($r.Last -match '^TELEGRAM-NOTIFY (SKIPPED|FAILED)') { Write-RunnerLog ('WARN alert not sent: ' + (Limit $r.Last 200)) }
    } catch { Write-RunnerLog ('WARN alert not sent: ' + (Limit $_.Exception.Message 200)) }
}

function Register-Failure([string]$Reason, [switch]$Immediate) {
    $s = Read-Status
    $n = 1 + [int](StatusValue $s 'consecutiveFailures' 0)
    $s['consecutiveFailures'] = $n
    $s['lastError'] = (Limit $Reason 300)
    $s['lastErrorAt'] = (UtcNow)
    if ($Immediate -or $n -ge $FailAlertAfter) { $s['alertOpen'] = $true }
    Write-Status $s
    if (-not $Immediate -and $n -ge $FailAlertAfter) {
        Send-Alert ($MsgFailing -f $n, (Limit $Reason 150)) 'edari-archive-failing' 60
    }
}
function Register-Success([string]$Result) {
    $s = Read-Status
    $wasOpen = [bool](StatusValue $s 'alertOpen' $false)
    $s['consecutiveFailures'] = 0
    $s['lastSuccessAt'] = (UtcNow)
    $s['lastResult'] = $Result
    $s['alertOpen'] = $false
    if ($s.Contains('busySince')) { $s.Remove('busySince') }
    Write-Status $s
    if ($wasOpen) { Send-Alert $MsgRecovered ('edari-archive-recovered-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddHHmm')) 1 }
}

# ---- who holds the lock ----
function Get-ArchiveHolders {
    $selfParent = 0
    try { $selfParent = [int](Get-CimInstance Win32_Process -Filter ('ProcessId=' + $PID)).ParentProcessId } catch { $selfParent = 0 }
    $now = Get-Date
    $out = @()
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='pwsh.exe' OR Name='node.exe'")) {
        $id = [int]$p.ProcessId
        if ($id -eq $PID -or $id -eq $selfParent) { continue }
        $cmd = [string]$p.CommandLine
        $role = ''
        if ($p.Name -eq 'node.exe') {
            if ($cmd -match 'edari-archive\.js' -and $cmd -match '--snap' -and $cmd -notmatch '--catch-up|--baseline|--list-since') { $role = 'worker' }
        } elseif ($cmd -match 'run-edari-archive\.ps1') {
            if ($cmd -match 'run-repo-task\.ps1') { $role = 'launcher' } else { $role = 'runner' }
        }
        if (-not $role -or $null -eq $p.CreationDate) { continue }
        $out += [pscustomobject]@{ Pid = $id; Role = $role; Started = $p.CreationDate; AgeMinutes = ($now - $p.CreationDate).TotalMinutes }
    }
    return $out
}
function Open-CycleLock([string]$Path) {
    try { return [IO.File]::Open($Path, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None) } catch { return $null }
}

# ---- one cycle at a time ----
$lockPath = Join-Path $StateDir 'runner.lock'
$script:cycleLock = Open-CycleLock $lockPath
if (-not $script:cycleLock) {
    $holders = @()
    try { $holders = @(Get-ArchiveHolders) } catch { Write-RunnerLog ('WARN holders not listed: ' + (Limit $_.Exception.Message 200)) }
    $stale = @($holders | Where-Object { $_.AgeMinutes -ge $StaleLockMinutes })
    $desc = (@($holders | ForEach-Object { '{0}:{1}:{2}m' -f $_.Role, $_.Pid, [math]::Round($_.AgeMinutes, 1) })) -join ','
    if ($stale.Count -gt 0) {
        $oldest = [int][math]::Floor(($stale | Measure-Object -Property AgeMinutes -Maximum).Maximum)
        $order = @{ launcher = 0; runner = 1; worker = 2 }
        foreach ($h in @($stale | Sort-Object { $order[$_.Role] })) {
            Write-RunnerLog ('KILL stuck {0} pid={1} started={2} age={3}m' -f $h.Role, $h.Pid, $h.Started.ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), [math]::Round($h.AgeMinutes, 1))
            Stop-Tree $h.Pid
        }
        for ($i = 0; $i -lt 15 -and -not $script:cycleLock; $i++) {
            Start-Sleep -Seconds 1
            $script:cycleLock = Open-CycleLock $lockPath
        }
        if (-not $script:cycleLock) {
            Write-RunnerLog ('FAIL stale lock not released after stopping ' + $desc)
            Send-Alert ($MsgStuckFailed -f $oldest, $desc) 'edari-archive-stuck-failed' 30
            Register-Failure ('stale lock not released: ' + $desc) -Immediate
            Write-Output 'STUCK'
            exit 3
        }
        Write-RunnerLog ('RECOVERED stale lock released after stopping ' + $desc)
        Send-Alert ($MsgStuckRecovered -f $oldest, $desc) 'edari-archive-stuck' 30
        $s = Read-Status; $s['alertOpen'] = $true; $s['lastRecoveredAt'] = (UtcNow); Write-Status $s
    } elseif ($holders.Count -gt 0) {
        Write-RunnerLog ('SKIP previous cycle still running (lock held) ' + $desc)
        Write-Output 'BUSY'
        exit 0
    } else {
        # Held by a process that is not ours: never stopped; a failure once it lasts.
        $s = Read-Status
        $since = [string](StatusValue $s 'busySince' '')
        if (-not $since) { $since = (UtcNow); $s['busySince'] = $since; Write-Status $s }
        $age = ((Get-Date).ToUniversalTime() - [datetime]::Parse($since, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)).TotalMinutes
        if ($age -ge $StaleLockMinutes) {
            Write-RunnerLog ('FAIL lock held for {0}m by an unidentified process' -f [int]$age)
            Send-Alert ($MsgStuckFailed -f [int]$age, 'unknown') 'edari-archive-stuck-failed' 30
            Register-Failure ('lock held by an unidentified process for ' + [int]$age + 'm') -Immediate
            Write-Output 'STUCK'
            exit 3
        }
        Write-RunnerLog 'SKIP lock held (holder not identified yet)'
        Write-Output 'BUSY'
        exit 0
    }
}
$st = Read-Status
$st['lastStartAt'] = (UtcNow)
if ($st.Contains('busySince')) { $st.Remove('busySince') }
Write-Status $st

trap {
    $msg = Limit $_.Exception.Message 300
    Write-RunnerLog ('FAIL ' + $msg)
    foreach ($k in @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
    Register-Failure $msg
    break
}

# Company year: the active one of fiscal-years.json; an alias of another year is refused (after the trap: a failure here is reported).
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari archive: invalid alias' }

# ---- 0. modes (local file only, before any snapshot) ----
$m = Invoke-Bounded $NodeExe @($worker, '--check-modes') 60 'modes'
if ($m.Code -ne 0) {
    $why = $(if ($m.TimedOut) { 'timeout' } else { 'exit=' + $m.Code })
    Write-RunnerLog ('FAIL modes check {0} {1}' -f $why, (Limit $m.Err))
    throw ('edari archive: modes check failed (' + $why + ')')
}
$modes = $m.Last | ConvertFrom-Json
if ([string]$modes.archive -ne 'produce') {
    Write-RunnerLog ('idle modes={0} archive={1}' -f $modes.modesState, $modes.archive)
    Register-Success 'idle'
    Write-Output ('IDLE archive={0}' -f $modes.archive)
    exit 0
}

# ---- 1. snapshot (read only) ----
$snapRoot = Join-Path $StateDir 'snapshots'
try {
    $snapOut = @(& $snapshotScript -Alias $Alias -Profile full -OutRoot $snapRoot)
} catch {
    Write-RunnerLog ('FAIL snapshot: ' + (Limit $_.Exception.Message 200))
    throw
}
$snapDir = [string]($snapOut | Select-Object -Last 1)
if (-not $snapDir -or -not (Test-Path -LiteralPath (Join-Path $snapDir 'manifest.json'))) {
    Write-RunnerLog 'FAIL snapshot produced no manifest'
    throw 'edari archive: snapshot failed'
}

# ---- 2. worker ----
$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
$flag = Join-Path $StateDir 'archive-enabled.flag'
$enabled = Test-Path -LiteralPath $flag -PathType Leaf
function Import-WorkerEnv {
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { Write-RunnerLog 'FAIL env file missing'; throw 'edari archive: worker env file missing' }
    foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $k = $l.Substring(0, $i).Trim()
        if ($allowed -notcontains $k) { continue }
        [Environment]::SetEnvironmentVariable($k, $l.Substring($i + 1).Trim().Trim('"'), 'Process')
    }
}
function Clear-WorkerEnv { foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') } }

try {
    if ($enabled) { Import-WorkerEnv }
    $r = Invoke-Bounded $NodeExe @($worker, '--snap', $snapDir) $CycleTimeoutSeconds 'worker'
} finally {
    Clear-WorkerEnv
}

# ---- side steps (staff bot, expense alerts): never affect this cycle's result ----
# Notices: the worker lists each for 3 days; the server dedupe key (7 days) sends it once, and a local attempts
# file spaces retries to one per 30 minutes per key.
function Send-Notices($Notices, [string]$AttemptsName) {
    $attemptsFile = Join-Path $StateDir $AttemptsName
    $attempts = @{}
    if (Test-Path -LiteralPath $attemptsFile -PathType Leaf) {
        try { $o = [IO.File]::ReadAllText($attemptsFile, [Text.Encoding]::UTF8) | ConvertFrom-Json; foreach ($prop in $o.PSObject.Properties) { $attempts[$prop.Name] = [string]$prop.Value } } catch { $attempts = @{} }
    }
    $nowUtc = (Get-Date).ToUniversalTime()
    foreach ($n in @($Notices)) {
        $k = [string]$n.key
        if (-not $k -or -not $n.text) { continue }
        if ($attempts.ContainsKey($k)) {
            $last = [datetime]::MinValue
            if ([datetime]::TryParse($attempts[$k], [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal, [ref]$last) -and ($nowUtc - $last).TotalMinutes -lt 30) { continue }
        }
        Send-Alert ([string]$n.text) $k 10080
        $attempts[$k] = $nowUtc.ToString('yyyy-MM-ddTHH:mm:ssZ')
    }
    try { [IO.File]::WriteAllText($attemptsFile, ($attempts | ConvertTo-Json -Depth 2), $utf8) } catch { Write-RunnerLog ('WARN notice attempts not written: ' + (Limit $_.Exception.Message 200)) }
}
function Invoke-StaffStep {
    if (-not (Test-Path -LiteralPath (Join-Path $StateDir 'staff-config.json') -PathType Leaf)) { return }
    $sr = Invoke-Bounded $NodeExe @((Join-Path $repoRoot 'accounting-provider\workers\edari-archive-staff.js'), '--snap', $snapDir) 90 'staff'
    Write-RunnerLog ('staff exit={0} {1} {2}' -f $sr.Code, (Limit $sr.Last 200), (Limit $sr.Err 200))
    $state = 'exit ' + $sr.Code
    if ($sr.Code -eq 0) { try { $state = [string]($sr.Last | ConvertFrom-Json).status } catch { $state = 'unreadable' } }
    $file = Join-Path $StateDir 'staff-failures.txt'
    if ($state -eq 'ok' -or $state -eq 'off') { if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }; return }
    $count = 1
    if (Test-Path -LiteralPath $file -PathType Leaf) { $count = 1 + [int]([IO.File]::ReadAllText($file)) }
    [IO.File]::WriteAllText($file, [string]$count, $utf8)
    if ($count -ge 10) { Send-Alert ($MsgStaffFailing -f $count, $state) 'edari-staff-bot-failing' 360 }
}
function Invoke-ExpenseStep {
    if (-not (Test-Path -LiteralPath (Join-Path $StateDir 'expense-alerts.flag') -PathType Leaf)) { return }
    $er = Invoke-Bounded $NodeExe @((Join-Path $repoRoot 'accounting-provider\workers\edari-expense-alerts.js'), '--snap', $snapDir) 30 'expenses'
    if ($er.Code -ne 0) { Write-RunnerLog ('WARN expenses exit={0} {1}' -f $er.Code, (Limit $er.Err 200)); return }
    $eo = $er.Last | ConvertFrom-Json
    if (@($eo.notices).Count -gt 0) { Send-Notices $eo.notices 'expense-notice-attempts.json' }
}
try { Invoke-ExpenseStep } catch { Write-RunnerLog ('WARN expenses step: ' + (Limit $_.Exception.Message 200)) }
try { Invoke-StaffStep } catch { Write-RunnerLog ('WARN staff step: ' + (Limit $_.Exception.Message 200)) }

# ---- retention: snapshots hold balances; keep only the latest few ----
if (Test-Path -LiteralPath $snapRoot) {
    $old = @(Get-ChildItem -LiteralPath $snapRoot -Directory | Sort-Object Name -Descending | Select-Object -Skip $KeepRuns)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

if ($r.TimedOut) {
    Write-RunnerLog ('FAIL worker timeout after {0}s pid={1}: process tree stopped {2}' -f $CycleTimeoutSeconds, $r.Pid, (Limit $r.Err 200))
    Send-Alert ($MsgTimeout -f $CycleTimeoutSeconds) 'edari-archive-timeout' 60
    Register-Failure ('worker timeout after ' + $CycleTimeoutSeconds + 's') -Immediate
    Write-Output 'TIMEOUT'
    exit 124
}
Write-RunnerLog ('cycle enabled={0} exit={1} {2}' -f $enabled, $r.Code, (Limit $r.Last))
if ($r.Code -ne 0) {
    $why = $(if ($r.Code -eq 124) { 'worker cycle timeout' } else { 'worker exit=' + $r.Code + ' ' + (Limit $r.Err 200) })
    if ($r.Code -eq 124) {
        Send-Alert ($MsgTimeout -f $CycleTimeoutSeconds) 'edari-archive-timeout' 60
        Register-Failure $why -Immediate
    } else {
        Register-Failure $why
    }
    Write-Output (Limit $r.Last)
    exit $r.Code
}

# ---- success: late documents (backlog) are still reported ----
$result = $null
try { $result = $r.Last | ConvertFrom-Json } catch { $result = $null }
$backlogCount = 0
if ($result -and $result.PSObject.Properties['backlog'] -and $result.backlog) {
    $backlogCount = [int]$result.backlog.count
    if ($backlogCount -gt 0) {
        $nums = @($result.backlog.items | ForEach-Object { [string]$_.number })
        $list = ($nums -join ', ')
        Write-RunnerLog ('BACKLOG count={0} oldest={1}m numbers={2}' -f $backlogCount, $result.backlog.oldestMinutes, $list)
        Send-Alert ($MsgBacklog -f [int]$result.backlog.lateMinutes, $backlogCount, $list) ('edari-archive-backlog-' + (($nums | Sort-Object) -join '-')) 360
    }
}
# ---- purchase invoices (owner 2026-12-19): cancellation notices and held invoices ----
# Notices: a sent purchase invoice deleted or unposted in Edari (see Send-Notices).
if ($result -and $result.PSObject.Properties['notices'] -and $result.notices) { Send-Notices $result.notices 'notice-attempts.json' }
if ($result -and $result.PSObject.Properties['purchaseHeld'] -and $result.purchaseHeld) {
    $held = @($result.purchaseHeld)
    if ($held.Count -gt 0) {
        # label (2026-12-20): document kind from the worker (purchase invoice / purchase return / sale return); older workers omit it.
        $hl = (@($held | ForEach-Object { $lb = ''; if ($_.PSObject.Properties['label'] -and $_.label) { $lb = [string]$_.label + ' ' }; $lb + [string]$_.number + ' (' + [string]$_.reason + ')' })) -join ', '
        Write-RunnerLog ('PURCHASE_HELD count={0} {1}' -f $held.Count, (Limit $hl 200))
        Send-Alert ($MsgPurchaseHeld -f $held.Count, $hl) ('edari-purchase-held-' + ((@($held | ForEach-Object { $dt = ''; if ($_.PSObject.Properties['docType'] -and $_.docType) { $dt = [string]$_.docType + ':' }; $dt + [string]$_.number }) | Sort-Object) -join '-')) 360
    }
}
Register-Success ('ok backlog=' + $backlogCount)

Write-Output (Limit $r.Last)
exit 0
