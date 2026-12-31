#Requires -Version 5.1
# ============================================================
# run-edari-autoprint.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. One cycle of the Edari automatic print worker
# (accounting-provider/workers/edari-autoprint.js): fresh Edari snapshot ->
# sync-state diff -> new sale invoices -> A4 (wholesale) / 80mm (retail).
# Meant to run from the task registered by tools/register-edari-autoprint-task.ps1,
# through the deploy-gate launcher (run-repo-task.ps1).
#
# Safety (all must hold before any paper is printed):
#   1. The repository mapping print section is filled (owner approval after a
#      paper test). Until then the worker stops with PRINT_UNMAPPED (exit 3).
#   2. The local modes file says print_auto primary = edari with cutoverAt.
#      Otherwise the worker is idle and does not connect to Edari.
#   3. -Print is honoured only while "$StateDir\print-enabled.flag" exists AND
#      the config sets ledgerMode = enforce (the Supabase emitter ledger checks
#      the Supabase modes and blocks duplicates across machines). Otherwise the
#      cycle is a dry run: rendered files only, under $StateDir\out.
#      Rollback of automatic printing = delete that flag.
#   4. History never prints: first run = baseline only; migrated and
#      pre-cutover invoices are suppressed; changed invoices go to manual reprint.
#
# -LoopSeconds N (owner 2026-12-10 11:06Z: the receipt must come out right after the invoice
# is saved): run cycles back to back, starting one every N seconds, until -LoopBudgetSeconds
# have passed, then exit (the minute task starts the next loop; IgnoreNew prevents overlap).
# The flag, the env file and the cycle itself are re-checked on every cycle, so deleting
# print-enabled.flag stops paper from the next cycle. A failed cycle ends the loop with its
# exit code. Default 0 = one cycle (unchanged behaviour).
# -Watch (owner 2026-12-10 13:26Z: print the moment the invoice is saved, not on a poll cycle):
# stay resident with ONE open read-only Edari connection and ask a single tiny question every
# -PollMilliseconds (default 1000): SELECT MAX(Seq) FROM file14n (queries/autoprint_probe.sql,
# primary key, guarded like every other Edari read). When it moves, wait until it is stable for
# -SettleMilliseconds (the save is complete: head and all its lines written), then run one cycle at
# once. The cycle is the unchanged worker, so every gate still applies (modes, flag, ledger enforce,
# migrated/pre-cutover/changed/awaiting-post rules, the Supabase emitter ledger and the local print
# log, which survive a reboot). A backstop cycle also runs every -BackstopSeconds (posting changes
# that add no line, retries). No trigger, no file watching, nothing written to Edari.
# Connection lost => closed, reopened with backoff 1-2-4-8-15-30 s; -WatchMinutes 0 = until stopped.
# Speed (owner 2026-12-10 16:09Z: under 3 s from save to confirmed paper, no accounting shortcut):
# before each cycle the watcher asks the worker for its read plan (node ... --plan: cursor, full pass,
# no-balance accounts; nothing written) and reads the TARGETED snapshot itself over its open connection
# (edari-autoprint-snapshot.ps1: the changed bills only, their items, party cards and the whole journal of
# those parties), then runs the cycle with --snapshot-dir. No new PowerShell, no new connection, no
# re-compiled reader per cycle. The worker uses that snapshot only if its own plan is still exactly the
# same; otherwise it deletes it and reads its own (same targeted profile). Every gate is unchanged.
# --detected-at (the moment the probe first moved) lets the print log measure save -> paper.
# One watcher per machine (named mutex); it leaves at once when the deploy gate raises
# deploying.flag. The scheduled task starts it at boot and every 5 minutes if it is not running
# (IgnoreNew while it runs), so it comes back after a reboot, a crash or a deploy.
# -WhatIf: print the node command line that would run and exit (no snapshot).
# Secrets: only when printing, the accounting worker identity is read from
# -EnvFile (outside the repository); values are never printed or logged.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariAutoPrint',
    [string]$ConfigFile = '',
    [string]$NodeExe = 'node.exe',
    [switch]$Print,
    [ValidateRange(0, 60)][int]$LoopSeconds = 0,
    [ValidateRange(1, 230)][int]$LoopBudgetSeconds = 50,
    [switch]$Watch,
    [ValidateRange(250, 10000)][int]$PollMilliseconds = 300,
    [ValidateRange(0, 3000)][int]$SettleMilliseconds = 300,
    [ValidateRange(5, 600)][int]$BackstopSeconds = 30,
    [ValidateRange(0, 10080)][int]$WatchMinutes = 0,
    [string]$DeployFlagPath = 'C:\ProgramData\OZK-TOBACCO\DeployGate\deploying.flag',
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-autoprint.js'
if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw 'edari autoprint: worker script not found' }
if ($ConfigFile -eq '') { $ConfigFile = Join-Path $StateDir 'config.json' }
if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) { throw 'edari autoprint: config file missing (see tools/edari-read/edari-autoprint.config.example.json)' }

$flag = Join-Path $StateDir 'print-enabled.flag'
$baseArgs = @($worker, '--config', $ConfigFile, '--state-dir', $StateDir)

if ($WhatIf) {
    $w = $baseArgs
    if ($Print -and (Test-Path -LiteralPath $flag -PathType Leaf)) { $w += '--print' }
    Write-Output ('WHATIF {0} {1} loopSeconds={2} watch={3} pollMs={4}' -f $NodeExe, ($w -join ' '), $LoopSeconds, [bool]$Watch, $PollMilliseconds)
    exit 0
}

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
# Start of this run's print window (stale guard in the worker): an invoice whose save began before this moment is
# never printed automatically, however recent (it was saved while nothing was watching) -> manual reprint only.
$windowStart = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
$baseArgs += @('--window-start', $windowStart)
$logFile = Join-Path $StateDir ('worker-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
# Logging never stops the watcher and never loses a line (live window 2026-12-10 19:01Z: a reader held the log,
# Add-Content threw, the error handler's own log line threw again and the watcher exited after printing 7229).
# The log is opened for append with shared read/write/delete, retried briefly; a line that still cannot be
# written waits in memory and goes out ahead of the next one. On exit, anything still waiting goes to a new
# side file (worker-<month>.pending-<pid>-<time>.log) that no reader can be holding. The print decision and
# the duplicate guard never depend on this log (they are print-log.json and the emitter ledger).
$script:logPending = New-Object System.Collections.Generic.List[string]
function Write-LogBytes([string]$Path, [string]$Text) {
    $bytes = (New-Object System.Text.UTF8Encoding($false)).GetBytes($Text)
    for ($try = 1; $try -le 3; $try++) {
        $fs = $null
        try {
            $fs = [IO.File]::Open($Path, [IO.FileMode]::Append, [IO.FileAccess]::Write, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
            $fs.Write($bytes, 0, $bytes.Length)
            return $true
        } catch {
            Start-Sleep -Milliseconds 50
        } finally {
            if ($null -ne $fs) { $fs.Dispose() }
        }
    }
    return $false
}
function Write-WorkerLog([string]$Text) {
    $script:logPending.Add(('{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text))
    $chunk = ($script:logPending -join [Environment]::NewLine) + [Environment]::NewLine
    if (Write-LogBytes -Path $logFile -Text $chunk) { $script:logPending.Clear() }
}
function Close-WorkerLog {
    if ($script:logPending.Count -eq 0) { return }
    $chunk = ($script:logPending -join [Environment]::NewLine) + [Environment]::NewLine
    if (Write-LogBytes -Path $logFile -Text $chunk) { $script:logPending.Clear(); return }
    $side = $logFile -replace '\.log$', ('.pending-{0}-{1}.log' -f $PID, (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ'))
    if (Write-LogBytes -Path $side -Text $chunk) { $script:logPending.Clear() }
}

$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')

# --- M1: resident worker (config.json "residentWorker": true; off by default) -------------------------------------
# A node process that stays alive (worker --serve) and answers one JSON line per cycle over stdin/stdout, so the
# per-invoice node start and Supabase sign-in disappear from the critical path. Same main() runs per request (lock,
# print log, flag, modes and snapshot are read afresh each cycle), so every print protection is unchanged. It lives
# only while print-enabled.flag exists; it ends when the watcher ends (stdin closes). If it is missing, slow to
# start or dead, the cycle falls back to the one-shot node process exactly as before; a hung resident is killed
# (an unfinished dispatch is then in_doubt on the next cycle, never reprinted automatically).
$script:residentEnabled = $false
# config.json "fastPath": true (off by default; needs residentWorker): the read plan comes from the resident instead of a
# new node process, the probe runs every 100 ms, and the
# 10-minute deletion pass waits for an idle cycle. No print decision changes.
$script:fastPath = $false
$script:rw = $null
$script:rwNextTryAt = [datetime]::MinValue
$script:rwSeq = 0
$ResidentCycleTimeoutMs = 330000

function Read-WorkerIdentity {
    $id = @{}
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { return $id }
    foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $k = $l.Substring(0, $i).Trim()
        if ($allowed -notcontains $k) { continue }
        $id[$k] = $l.Substring($i + 1).Trim().Trim('"')
    }
    return $id
}

function Stop-ResidentWorker([string]$Why) {
    $w = $script:rw
    $script:rw = $null
    if ($null -eq $w) { return }
    try { $w.Proc.StandardInput.Close() } catch { }
    try { if (-not $w.Proc.WaitForExit(3000)) { $w.Proc.Kill() } } catch { }
    try { $w.Proc.Dispose() } catch { }
    Write-WorkerLog ('RESIDENT stop ({0})' -f $Why)
}

function Start-ResidentWorker {
    if ((Get-Date) -lt $script:rwNextTryAt) { return }
    $script:rwNextTryAt = (Get-Date).AddSeconds(30)
    try {
        $id = Read-WorkerIdentity
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $NodeExe
        $stderrFile = Join-Path $StateDir 'resident-stderr.log'
        $psi.Arguments = ('"{0}" --serve --stderr-file "{1}"' -f $worker, $stderrFile)
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.RedirectStandardInput = $true
        $psi.RedirectStandardOutput = $true
        $psi.StandardOutputEncoding = New-Object System.Text.UTF8Encoding($false)
        foreach ($k in $id.Keys) { $psi.EnvironmentVariables[$k] = [string]$id[$k] }
        $p = [System.Diagnostics.Process]::Start($psi)
        $first = $p.StandardOutput.ReadLineAsync()
        if (-not $first.Wait(20000)) { try { $p.Kill() } catch { }; throw 'resident did not report ready in 20 s' }
        $hello = ConvertFrom-Json $first.Result
        if (-not $hello.ready) { try { $p.Kill() } catch { }; throw 'resident ready line missing' }
        $script:rw = [pscustomobject]@{ Proc = $p; Pending = $null }
        Write-WorkerLog ('RESIDENT start pid={0} identity={1}' -f $p.Id, [bool]$hello.identity)
        # Warm the Supabase session now (before the first invoice), not on it.
        [void](Send-ResidentRequest -Request ([ordered]@{ id = 'warm'; op = 'warm'; config = $ConfigFile }) -TimeoutMs 30000)
    } catch {
        Write-WorkerLog ('RESIDENT start failed (falls back to one-shot node): ' + [string]$_.Exception.Message)
        Stop-ResidentWorker 'start failed'
    }
}

# One request/response line. $null = no usable answer (the resident is stopped; the caller falls back).
function Send-ResidentRequest($Request, [int]$TimeoutMs) {
    $w = $script:rw
    if ($null -eq $w -or $w.Proc.HasExited) { Stop-ResidentWorker 'not running'; return $null }
    try {
        $w.Proc.StandardInput.WriteLine((ConvertTo-Json -InputObject $Request -Compress -Depth 6))
        $w.Proc.StandardInput.Flush()
        $r = $w.Proc.StandardOutput.ReadLineAsync()
        if (-not $r.Wait($TimeoutMs)) { Stop-ResidentWorker 'timeout'; return $null }
        if ($null -eq $r.Result) { Stop-ResidentWorker 'closed'; return $null }
        return (ConvertFrom-Json $r.Result)
    } catch {
        Write-WorkerLog ('RESIDENT request failed: ' + [string]$_.Exception.Message)
        Stop-ResidentWorker 'request failed'
        return $null
    }
}

# Called every watch iteration: the resident exists while the print flag does, and not otherwise (no identity kept
# in memory while printing is off).
function Sync-ResidentWorker {
    if (-not $script:residentEnabled) { return }
    $flagOn = $Print -and (Test-Path -LiteralPath $flag -PathType Leaf)
    if ($flagOn -and $null -eq $script:rw) { Start-ResidentWorker }
    elseif (-not $flagOn -and $null -ne $script:rw) { Stop-ResidentWorker 'print flag removed' }
}

# One worker cycle. The flag is read here, so removing it stops paper from the next cycle.
# -SnapshotDir: a snapshot the watcher has just read (used only if the worker's plan still matches).
function Invoke-AutoPrintCycle {
    param([string]$SnapshotDir = '', [string]$DetectedAt = '', [switch]$NewInvoice)
    $doPrint = [bool]($Print -and (Test-Path -LiteralPath $flag -PathType Leaf))
    $nodeArgs = $baseArgs
    if ($doPrint) { $nodeArgs += '--print' }
    if ($NewInvoice) { $nodeArgs += '--new-invoice' }
    if ($SnapshotDir) { $nodeArgs += @('--snapshot-dir', $SnapshotDir) }
    if ($DetectedAt) { $nodeArgs += @('--detected-at', $DetectedAt) }
    if ($doPrint -and $script:residentEnabled -and $null -ne $script:rw) {
        $script:rwSeq++
        $reply = Send-ResidentRequest -Request ([ordered]@{ id = [string]$script:rwSeq; argv = @($nodeArgs | Select-Object -Skip 1) }) -TimeoutMs $ResidentCycleTimeoutMs
        if ($null -ne $reply -and ($reply.PSObject.Properties.Name -contains 'code')) {
            $rsum = ''
            if ($reply.PSObject.Properties.Name -contains 'summary' -and $null -ne $reply.summary) { $rsum = ConvertTo-Json -InputObject $reply.summary -Compress -Depth 8 }
            elseif ($reply.PSObject.Properties.Name -contains 'error') { $rsum = [string]$reply.error }
            if ($rsum.Length -gt 600) { $rsum = $rsum.Substring(0, 600) }
            Write-WorkerLog ('cycle print={0} exit={1} resident=1 {2}' -f $doPrint, $reply.code, $rsum)
            Write-Output $rsum
            return [int]$reply.code
        }
        # No usable answer: the resident was stopped; this cycle runs as a one-shot node process below. The
        # in-flight invoice (if any) is protected by the print log / ledger exactly as after any interruption.
    }

    if ($doPrint) {
        # Worker identity for the emitter ledger: only these three keys are taken from the file.
        if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { Write-WorkerLog 'FAIL env file missing'; throw 'edari autoprint: worker env file missing' }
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

    # Under 5.1 a native command's stderr redirected with 2>&1 becomes a terminating NativeCommandError when
    # ErrorActionPreference is Stop, and the worker writes emitter-ledger diagnostics to stderr on every claim:
    # 'Continue' for the call itself, Node's exit code decides, and the identity is cleared whatever happens.
    $out = @(); $code = 1
    try {
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $raw = @(& $NodeExe @nodeArgs 2>&1)
        $code = $LASTEXITCODE
        # The summary is the worker's last STDOUT line; stderr records are kept out of it.
        $out = @($raw | Where-Object { -not ($_ -is [System.Management.Automation.ErrorRecord]) } | ForEach-Object { [string]$_ })
    } finally {
        $ErrorActionPreference = 'Stop'
        foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
    }

    $summary = ($out | Select-Object -Last 1)
    if ($null -eq $summary) { $summary = '' }
    if ($summary.Length -gt 600) { $summary = $summary.Substring(0, 600) }
    Write-WorkerLog ('cycle print={0} exit={1} {2}' -f $doPrint, $code, $summary)
    Write-Output $summary
    return [int]$code
}

# Owner alerts (owner 2026-12-15, item 9): a real customer's balance could not be verified, so the
# receipt printed the "balance could not be verified" notice and no number. The worker queues one JSON
# line per invoice in $StateDir\balance-alerts.jsonl; this sends each line through
# tools\send-telegram-notification.ps1 (best-effort, once per invoice) and removes the file.
# Never fatal and never a print decision: a failure is logged and the lines stay for the next cycle.
function Send-BalanceAlerts {
    $file = Join-Path $StateDir 'balance-alerts.jsonl'
    $sending = $file + '.sending'
    if (-not (Test-Path -LiteralPath $file -PathType Leaf) -and -not (Test-Path -LiteralPath $sending -PathType Leaf)) { return }
    try {
        if (-not (Test-Path -LiteralPath $sending -PathType Leaf)) { Move-Item -LiteralPath $file -Destination $sending -Force }
        $notify = Join-Path (Join-Path $repoRoot 'tools') 'send-telegram-notification.ps1'
        foreach ($line in [IO.File]::ReadAllLines($sending, [Text.Encoding]::UTF8)) {
            if (-not $line.Trim()) { continue }
            $a = ConvertFrom-Json $line
            $key = 'edari-balance-unverified-' + [string]$a.partySeq + '-' + [string]$a.number
            & $notify -Message ([string]$a.message) -EventType 'edari_balance_unverified' -DedupeKey $key -DedupeMinutes 1440 *> $null
            Write-WorkerLog ('BALANCE-ALERT invoice={0} party={1} reason={2}' -f $a.number, $a.partySeq, $a.reason)
        }
        Remove-Item -LiteralPath $sending -Force
    } catch {
        Write-WorkerLog ('BALANCE-ALERT send skipped: ' + [string]$_.Exception.Message)
    }
}

# Owner alert when receipts stop (2026-12-31: a power cut left the state files unreadable, every cycle failed closed and
# nobody was told). Printing on + cycles failing for $FailAlertMinutes in a row => one message (server dedupe 60 min,
# local retry every 15 min in case the network was the fault). Carries no invoice data. Never fatal, never a print decision.
$FailAlertMinutes = 3
$script:failSince = $null
$script:failAlertNext = [datetime]::MinValue
function Get-AutoPrintNow { return (Get-Date) }
function Send-FailAlert([int]$Minutes) {
    $notify = Join-Path (Join-Path $repoRoot 'tools') 'send-telegram-notification.ps1'
    $text = [regex]::Unescape('\uD83D\uDEA8 \u0637\u0628\u0627\u0639\u0629 \u0625\u064A\u0635\u0627\u0644\u0627\u062A \u0627\u0644\u0645\u0641\u0631\u0642 \u0627\u0644\u062A\u0644\u0642\u0627\u0626\u064A\u0629 \u0645\u062A\u0648\u0642\u0641\u0629 \u0639\u0644\u0649 OZK2026 \u0645\u0646\u0630 {0} \u062F\u0642\u064A\u0642\u0629: \u0643\u0644 \u062F\u0648\u0631\u0629 \u062A\u0641\u0634\u0644\u060C \u0641\u0644\u0627 \u064A\u062E\u0631\u062C \u0625\u064A\u0635\u0627\u0644 \u0623\u064A \u0641\u0627\u062A\u0648\u0631\u0629 \u062C\u062F\u064A\u062F\u0629. \u0627\u0637\u0628\u0639\u0647\u0627 \u0645\u0646 \u0623\u062F\u0627\u0629 \u0625\u0639\u0627\u062F\u0629 \u0627\u0644\u0637\u0628\u0627\u0639\u0629 \u062D\u062A\u0649 \u064A\u064F\u0639\u0627\u0644\u062C \u0627\u0644\u0639\u0637\u0644.')
    & $notify -Message ($text -f $Minutes) -EventType 'edari_autoprint_down' -DedupeKey 'edari-autoprint-down' -DedupeMinutes 60 *> $null
}
function Watch-CycleHealth([int]$Code) {
    try {
        if ($Code -eq 0 -or -not ($Print -and (Test-Path -LiteralPath $flag -PathType Leaf))) { $script:failSince = $null; $script:failAlertNext = [datetime]::MinValue; return }
        $now = Get-AutoPrintNow
        if ($null -eq $script:failSince) { $script:failSince = $now; return }
        $minutes = [int][Math]::Floor(($now - $script:failSince).TotalMinutes)
        if ($minutes -lt $FailAlertMinutes -or $now -lt $script:failAlertNext) { return }
        $script:failAlertNext = $now.AddMinutes(15)
        Send-FailAlert -Minutes $minutes
        Write-WorkerLog ('FAIL-ALERT cycles failing for {0} min (last exit={1})' -f $minutes, $Code)
    } catch {
        Write-WorkerLog ('FAIL-ALERT skipped: ' + [string]$_.Exception.Message)
    }
}

# The worker's read plan for the next cycle (no lock, nothing written, no Edari connection), or $null.
function Get-AutoPrintPlan {
    param([switch]$NewInvoice)
    $planArgs = $baseArgs + @('--plan')
    if ($Print -and (Test-Path -LiteralPath $flag -PathType Leaf)) { $planArgs += '--print' }
    if ($NewInvoice) { $planArgs += '--new-invoice' }
    if ($script:fastPath -and $null -ne $script:rw) {
        $reply = Send-ResidentRequest -Request ([ordered]@{ id = 'plan'; op = 'plan'; argv = @($planArgs | Select-Object -Skip 1) }) -TimeoutMs 5000
        if ($null -ne $reply) {
            if (-not ($reply.PSObject.Properties.Name -contains 'summary') -or $null -eq $reply.summary) { return $null }
            return (ConvertTo-AutoPrintPlan (ConvertTo-Json -InputObject $reply.summary -Compress -Depth 6))
        }
    }
    $raw = @(); $code = 1
    try {
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $raw = @(& $NodeExe @planArgs 2>&1)
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = 'Stop' }
    if ($code -ne 0) { return $null }
    $line = @($raw | Where-Object { -not ($_ -is [System.Management.Automation.ErrorRecord]) } | ForEach-Object { [string]$_ } | Where-Object { $_.Trim().StartsWith('{') } | Select-Object -Last 1)
    if ($line.Count -eq 0) { return $null }
    return (ConvertTo-AutoPrintPlan $line[0])
}

function ConvertTo-AutoPrintPlan([string]$Json) {
    try { $plan = ConvertFrom-Json $Json } catch { return $null }
    if (-not ($plan.PSObject.Properties.Name -contains 'read') -or -not $plan.read -or $plan.baseline -or -not $plan.cursor) { return $null }
    return [pscustomobject]@{ Json = $Json; Plan = $plan }
}

if ($Watch) {
    # One resident watcher per machine; a second start (the task's repeat trigger) exits at once.
    $mutex = New-Object System.Threading.Mutex($false, 'Global\OZK_EdariAutoPrintWatch')
    if (-not $mutex.WaitOne(0)) { Write-Output 'WATCH already running'; exit 0 }
    $conn = $null
    try {
        . (Join-Path $PSScriptRoot 'edari-read-lib.ps1')
        . (Join-Path $PSScriptRoot 'edari-autoprint-snapshot.ps1')
        $snapRoot = Join-Path $StateDir 'snapshots'
        $alias = ''
        $cfgObj = ConvertFrom-Json ([IO.File]::ReadAllText($ConfigFile, [Text.Encoding]::UTF8))
        if (($cfgObj.PSObject.Properties.Name -contains 'alias') -and [string]$cfgObj.alias) { $alias = [string]$cfgObj.alias }
        $alias = Resolve-EdariActiveAlias $alias
        $probeSql = [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'queries\autoprint_probe.sql'), [Text.Encoding]::UTF8).Trim()
        Assert-EdariReadOnlySelect -Sql $probeSql
        $conn = $null; $last = $null; $backoff = 0
        if (($cfgObj.PSObject.Properties.Name -contains 'residentWorker') -and [bool]$cfgObj.residentWorker) { $script:residentEnabled = $true }
        $pollMs = $PollMilliseconds   # the parameter itself refuses less than 250
        if ($script:residentEnabled -and ($cfgObj.PSObject.Properties.Name -contains 'fastPath') -and [bool]$cfgObj.fastPath) { $script:fastPath = $true; $pollMs = 100 }
        $lastCycle = [Diagnostics.Stopwatch]::StartNew()
        $clock = [Diagnostics.Stopwatch]::StartNew()
        Write-WorkerLog ('WATCH start alias={0} pollMs={1} settleMs={2} backstopS={3} fast={4}' -f $alias, $pollMs, $SettleMilliseconds, $BackstopSeconds, $script:fastPath)
        function Close-WatchConnection($Connection) {
            if ($null -eq $Connection) { return }
            try { $Connection.Close(); $Connection.Dispose() }
            catch { Write-WorkerLog ('WATCH close ignored: ' + (Protect-EdariErrorText -Text ([string]$_.Exception.Message))) }
        }
        function Get-ProbeValue {
            $rows = Invoke-EdariSelect -Connection $script:conn -Sql $probeSql -TimeoutSeconds 10 -MaxRows 1
            if ($rows.Count -lt 1) { return '' }
            return [string]$rows[0]['MaxLine']
        }
        # Targeted snapshot over the open connection (see header). '' = the worker reads its own snapshot: logged,
        # never fatal, never a print decision.
        function Read-WatchSnapshot([switch]$NewInvoice) {
            try {
                $planInfo = Get-AutoPrintPlan -NewInvoice:$NewInvoice
                if ($null -eq $planInfo) { return '' }
                $p = $planInfo.Plan
                $skipIds = @(@($p.skipLedgerAccounts) | Where-Object { $null -ne $_ -and [string]$_ -ne '' } | ForEach-Object { [long]$_ })
                return [string](Save-EdariAutoPrintSnapshot -Connection $script:conn -OutRoot $snapRoot -Since ([datetime]$p.cursor) -FullPass:([bool]$p.fullPass) -SkipLedgerAccounts $skipIds -Alias $alias -Plan $planInfo.Json)
            } catch {
                Write-WorkerLog ('WATCH pre-read skipped: ' + (Protect-EdariErrorText -Text ([string]$_.Exception.Message)))
                return ''
            }
        }
        function Remove-WatchSnapshot([string]$Dir) {
            if ($Dir -and (Test-Path -LiteralPath $Dir)) { Remove-Item -LiteralPath $Dir -Recurse -Force -ErrorAction SilentlyContinue }
        }
        while ($WatchMinutes -le 0 -or $clock.Elapsed.TotalMinutes -lt $WatchMinutes) {
            # A deploy is starting: leave at once so the gate can drain and swap the files; the task
            # starts the watcher again after the deploy (the launcher skips while the flag is fresh).
            if ($DeployFlagPath -and (Test-Path -LiteralPath $DeployFlagPath)) { Write-WorkerLog 'WATCH stop (deploy in progress)'; break }
            Sync-ResidentWorker
            try {
                if ($null -eq $conn) {
                    $script:conn = Open-EdariConnection -Alias $alias
                    $conn = $script:conn
                    if ($backoff -gt 0) { Write-WorkerLog 'WATCH reconnected' }
                    $backoff = 0
                }
                $value = Get-ProbeValue
                $changed = ($null -ne $last -and $value -ne $last)
                $detectedAt = $(if ($changed) { (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ss.fffZ') } else { '' })
                $fast = [bool]($changed -and $script:fastPath)
                $settle = [Diagnostics.Stopwatch]::StartNew()
                if ($changed -and $SettleMilliseconds -gt 0) {
                    # Saved completely = the probe has stopped moving (head and every line written).
                    do {
                        $before = $value
                        Start-Sleep -Milliseconds $SettleMilliseconds
                        $value = Get-ProbeValue
                    } while ($value -ne $before -and $settle.Elapsed.TotalSeconds -lt 5)
                }
                $first = ($null -eq $last)
                $last = $value
                if ($first -or $changed -or $lastCycle.Elapsed.TotalSeconds -ge $BackstopSeconds) {
                    $why = $(if ($first) { 'start' } elseif ($changed) { 'new-line' } else { 'backstop' })
                    $sw = [Diagnostics.Stopwatch]::StartNew()
                    $snapDir = ''; $preMs = -1
                    try {
                        if (-not $first) { $snapDir = Read-WatchSnapshot -NewInvoice:$fast }
                        if ($snapDir) { $preMs = $sw.ElapsedMilliseconds }
                        $results = @(Invoke-AutoPrintCycle -SnapshotDir $snapDir -DetectedAt $detectedAt -NewInvoice:$fast)
                    } finally {
                        # The worker deletes the snapshot it used; this only removes one it never reached (names, balances).
                        Remove-WatchSnapshot $snapDir
                    }
                    $results | Select-Object -SkipLast 1 | ForEach-Object { Write-Output $_ }
                    Send-BalanceAlerts
                    Watch-CycleHealth ([int]$results[-1])
                    if ($changed) { Write-WorkerLog ('WATCH trigger={0} probe={1} detectedAt={2} preReadMs={3} cycleMs={4} exit={5}' -f $why, $value, $detectedAt, $preMs, $sw.ElapsedMilliseconds, $results[-1]) }
                    $lastCycle.Restart()
                }
                Start-Sleep -Milliseconds $pollMs
            } catch {
                $msg = Protect-EdariErrorText -Text ([string]$_.Exception.Message)
                Close-WatchConnection $conn
                $conn = $null; $script:conn = $null
                $backoff = [Math]::Min(30, [Math]::Max(1, $backoff * 2))
                if ($backoff -eq 16) { $backoff = 15 }
                Write-WorkerLog ('WATCH error (connection closed), retry in {0}s: {1}' -f $backoff, $msg)
                Start-Sleep -Seconds $backoff
            }
        }
        Write-WorkerLog 'WATCH stop'
    } finally {
        if ($null -ne $conn) { Close-WatchConnection $conn }
        Stop-ResidentWorker 'watcher ended'
        Close-WorkerLog
        $mutex.ReleaseMutex(); $mutex.Dispose()
    }
    exit 0
}

$started = [Diagnostics.Stopwatch]::StartNew()
$code = 0
do {
    $cycleStart = $started.Elapsed.TotalSeconds
    $results = @(Invoke-AutoPrintCycle)
    $code = [int]$results[-1]
    Send-BalanceAlerts
    $results | Select-Object -SkipLast 1 | ForEach-Object { Write-Output $_ }
    if ($LoopSeconds -le 0 -or $code -ne 0) { break }
    $next = $cycleStart + $LoopSeconds
    if ($next -ge $LoopBudgetSeconds) { break }
    $wait = $next - $started.Elapsed.TotalSeconds
    if ($wait -gt 0) { Start-Sleep -Milliseconds ([int]($wait * 1000)) }
} while ($started.Elapsed.TotalSeconds -lt $LoopBudgetSeconds)
Close-WorkerLog
exit $code
