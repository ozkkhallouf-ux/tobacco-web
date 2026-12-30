#Requires -Version 5.1
# ============================================================
# run-edari-control-scan.ps1  (ASCII only: Windows PowerShell 5.1)
#
# One cycle of the OZK control suite (audit trail, sales compliance, collections,
# cash forecast, profitability) on a fresh Edari snapshot. Scheduled by
# tools/register-edari-control-scan-task.ps1 only with the owner's approval.
#
#   1. snapshot : tools/edari-read/edari-snapshot.ps1 -Profile full (read only,
#                 no -Since: only a full pass may clear findings or mark deletions).
#   2. scan     : accounting-provider/workers/edari-control-scan.js
#                 --state-file <StateDir>\control-state.json --from-day <window> --domains <list>
#                 [--apply]  -> control_ingest_batch (migrations 52-57) as the accounting worker.
#   3. sales    : accounting-provider/workers/edari-sales-analytics.js on the SAME snapshot (no
#                 second Edari read), only with -Apply and "$StateDir\sales-analytics-apply-enabled.flag"
#                 -> control_ingest_batch (migration 58). Its own status block; a failure here is
#                 logged and counted but never fails the control cycle. Rollback = delete that flag.
#   4. year cards: tools/edari-read/run-edari-year-cards.ps1 -Apply, only with -Apply and
#                 "$StateDir\year-cards-enabled.flag" (owner 2026-12-30: the year-linking page follows the
#                 cards the owner types, read only). In its own process; a failure is logged only.
#
# Safety:
#   1. Nothing is written to Edari or Ameen: the snapshot is read once into JSON files.
#   2. -Apply is honoured only while "$StateDir\control-apply-enabled.flag" exists; the
#      worker itself checks the same flag and OZK_CONTROL_APPLY=1 again. Rollback of
#      automatic publishing = delete that flag (the next cycle is a dry run).
#   3. One cycle at a time: an exclusive lock on "$StateDir\control-scan.lock" (released by
#      Windows when the process ends, so a killed run never leaves a stale lock).
#   4. A cycle that fails after the database accepted part of a batch leaves
#      control-state.json.pending.json; the next cycle replays it before reading anything,
#      so no event is lost or duplicated. Never delete that file by hand.
#   5. The worker identity (three keys only) is read from -EnvFile into this process only
#      when publishing, and cleared right after; values are never printed or logged.
#   6. Status for the owner: "$StateDir\status.json" holds the last start, the last success,
#      the last error and the counts of the last successful cycle (no customer data).
#
# Window: --from-day is the later of -FloorDay and today minus -WindowDays. Sales before the
# floor were migrated from Ameen with unreliable costs (owner decision 2026-12-17).
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK\control',
    [string]$Domains = 'audit,sales,collections,cash,profit',
    [string]$FloorDay = '2026-12-10',
    [ValidateRange(1, 366)][int]$WindowDays = 60,
    [string]$NodeExe = 'node.exe',
    # Tests only: a stand-in for edari-snapshot.ps1 (same parameters, prints the snapshot folder last).
    [string]$SnapshotScript = '',
    [string]$YearCardsScript = '',
    [int]$KeepRuns = 3,
    # Sales analytics (migration 58): approved identity map shared with the report publisher.
    [string]$SalesIdentity = 'C:\ProgramData\OZK-TOBACCO\EdariReportPublisher\reference\identity-approved.json',
    [string]$SalesFromDay = '2026-01-01',
    # Approved links between fiscal years (owner page). Needed only when the active year is after 2026.
    [string]$LinksFile = 'C:\ProgramData\OZK\control\year-cards\fiscal-links.json',
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$scanner = Join-Path $repoRoot 'accounting-provider\workers\edari-control-scan.js'
$salesWorker = Join-Path $repoRoot 'accounting-provider\workers\edari-sales-analytics.js'
$snapScript = $(if ($SnapshotScript) { $SnapshotScript } else { Join-Path $PSScriptRoot 'edari-snapshot.ps1' })
foreach ($f in @($scanner, $snapScript)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari control scan: missing ' + (Split-Path -Leaf $f)) }
}
if ($Domains -notmatch '^[a-z]+(,[a-z]+)*$') { throw 'edari control scan: invalid domain list' }
if ($FloorDay -notmatch '^\d{4}-\d{2}-\d{2}$') { throw 'edari control scan: FloorDay must be YYYY-MM-DD' }
if ($SalesFromDay -notmatch '^\d{4}-\d{2}-\d{2}$') { throw 'edari control scan: SalesFromDay must be YYYY-MM-DD' }
if ($KeepRuns -lt 1) { $KeepRuns = 1 }

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
$logFile = Join-Path $StateDir ('control-scan-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
$statusFile = Join-Path $StateDir 'status.json'
$stateFile = Join-Path $StateDir 'control-state.json'
$applyFlag = Join-Path $StateDir 'control-apply-enabled.flag'
$salesFlag = Join-Path $StateDir 'sales-analytics-apply-enabled.flag'
$utf8 = New-Object System.Text.UTF8Encoding($false)

function Write-ScanLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}
function Limit([string]$Text, [int]$Max = 400) {
    if ($null -eq $Text) { return '' }
    $t = ($Text -replace '[\r\n]+', ' ')
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) }
    return $t
}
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
    $tmp = $statusFile + '.tmp'
    [IO.File]::WriteAllText($tmp, ($Status | ConvertTo-Json -Depth 6), $utf8)
    Move-Item -LiteralPath $tmp -Destination $statusFile -Force
}

# ---- one cycle at a time ----
$lockPath = Join-Path $StateDir 'control-scan.lock'
try {
    $script:cycleLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
    Write-ScanLog 'SKIP previous cycle still running (lock held)'
    Write-Output 'BUSY'
    exit 0
}

$doApply = [bool]($Apply -and (Test-Path -LiteralPath $applyFlag -PathType Leaf))
$startedAt = (Get-Date).ToUniversalTime()
$status = Read-Status
$status['lastStartAt'] = $startedAt.ToString('yyyy-MM-ddTHH:mm:ssZ')
$status['apply'] = $doApply
$status['domains'] = $Domains
Write-Status $status

$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
function Import-WorkerEnv([string]$ApplyVar = 'OZK_CONTROL_APPLY') {
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw 'edari control scan: worker env file missing' }
    foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $k = $l.Substring(0, $i).Trim()
        if ($allowed -notcontains $k) { continue }
        [Environment]::SetEnvironmentVariable($k, $l.Substring($i + 1).Trim().Trim('"'), 'Process')
    }
    foreach ($k in $allowed) {
        if ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($k, 'Process'))) { throw "edari control scan: $k missing in env file" }
    }
    [Environment]::SetEnvironmentVariable($ApplyVar, '1', 'Process')
}
function Clear-WorkerEnv {
    foreach ($k in @($allowed) + @('OZK_CONTROL_APPLY', 'OZK_SALES_ANALYTICS_APPLY')) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
}
function Invoke-Node([string[]]$NodeArgs) {
    # Under 5.1 a native command's stderr redirected with 2>&1 becomes a terminating
    # NativeCommandError when ErrorActionPreference is Stop; the exit code is what counts here.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $out = @(& $NodeExe @NodeArgs 2>&1 | ForEach-Object { [string]$_ })
    return @{ Code = $LASTEXITCODE; Last = [string]($out | Select-Object -Last 1) }
}

trap {
    $msg = Limit $_.Exception.Message 300
    Write-ScanLog ('FAIL ' + $msg)
    Clear-WorkerEnv
    $s = Read-Status
    $s['lastErrorAt'] = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
    $s['lastError'] = $msg
    $s['consecutiveFailures'] = 1 + [int]$(if ($s.Contains('consecutiveFailures')) { $s['consecutiveFailures'] } else { 0 })
    try { Write-Status $s } catch { Write-ScanLog ('WARN status not written: ' + (Limit $_.Exception.Message 200)) }
    break
}

# Company year: the active one of fiscal-years.json; an alias of another year is refused (after the trap: logged and counted).
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari control scan: invalid alias' }

$floor = [datetime]::ParseExact($FloorDay, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
$rolling = (Get-Date).Date.AddDays(-$WindowDays)
$fromDay = $(if ($rolling -gt $floor) { $rolling } else { $floor }).ToString('yyyy-MM-dd')

$stamp = $startedAt.ToString('yyyyMMddTHHmmssZ')
$snapRoot = Join-Path $StateDir 'snapshots'
$runDir = Join-Path (Join-Path $StateDir 'runs') $stamp
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

# ---- 1. snapshot (read only) ----
$snapOut = @(& $snapScript -Alias $Alias -Profile full -OutRoot $snapRoot)
$snapDir = [string]($snapOut | Select-Object -Last 1)
if (-not $snapDir -or -not (Test-Path -LiteralPath (Join-Path $snapDir 'manifest.json'))) { throw 'edari control scan: snapshot produced no manifest' }

# ---- 2. scan (+ publish when enabled) ----
$scanArgs = @($scanner, '--snapshot', $snapDir, '--out', $runDir, '--state-file', $stateFile, '--from-day', $fromDay, '--domains', $Domains)
if (Test-Path -LiteralPath $LinksFile -PathType Leaf) { $scanArgs += @('--links', $LinksFile) }
if ($doApply) { $scanArgs += '--apply'; Import-WorkerEnv }
try {
    $r = Invoke-Node $scanArgs
} finally {
    Clear-WorkerEnv
}
if ($r.Code -ne 0) { throw ('scan exit=' + $r.Code + ' ' + (Limit $r.Last 250)) }

$summaryPath = Join-Path $runDir 'summary.json'
$summary = $null
if (Test-Path -LiteralPath $summaryPath -PathType Leaf) { $summary = [IO.File]::ReadAllText($summaryPath, [Text.Encoding]::UTF8) | ConvertFrom-Json }
if ($null -eq $summary) { throw 'edari control scan: no summary.json' }
function Get-SummaryValue([string]$Name) { if ($summary.PSObject.Properties.Name -contains $Name) { return $summary.$Name } return $null }
if ((Get-SummaryValue 'complete') -ne $true -or (Get-SummaryValue 'ok') -ne $true) { throw ('edari control scan: pass not complete/ok reason=' + [string](Get-SummaryValue 'reason')) }

$s = Read-Status
$s['lastSuccessAt'] = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
$s['lastSuccessSeconds'] = [int]((Get-Date).ToUniversalTime() - $startedAt).TotalSeconds
$s['consecutiveFailures'] = 0
$s['fromDay'] = $fromDay
$s['applied'] = [bool](Get-SummaryValue 'applied')
$counts = [ordered]@{ events = (Get-SummaryValue 'events'); versions = (Get-SummaryValue 'versions'); problems = (Get-SummaryValue 'problems'); saleLines = (Get-SummaryValue 'saleLines') }
if ($null -ne (Get-SummaryValue 'sent')) {
    foreach ($k in @('audit', 'versions', 'sales', 'profit', 'receipts', 'parties', 'promiseAlerts', 'cashBoxes', 'cashPoints', 'cashAlerts', 'salesError', 'promisesError')) {
        if ($summary.sent.PSObject.Properties.Name -contains $k) { $counts['sent_' + $k] = $summary.sent.$k }
    }
}
$s['lastCounts'] = $counts
Write-Status $s
Write-ScanLog ('cycle apply={0} from={1} domains={2} events={3} seconds={4}' -f $doApply, $fromDay, $Domains, $counts['events'], $s['lastSuccessSeconds'])

# ---- 3. sales analytics on the same snapshot (isolated: never fails the control cycle) ----
$salesResult = 'off'
if ($Apply -and (Test-Path -LiteralPath $salesFlag -PathType Leaf)) {
    $salesStart = (Get-Date).ToUniversalTime()
    $sa = Read-Status
    $prev = $(if ($sa.Contains('salesAnalytics') -and $null -ne $sa['salesAnalytics']) { $sa['salesAnalytics'] } else { $null })
    $block = [ordered]@{}
    if ($null -ne $prev) { foreach ($p in $prev.PSObject.Properties) { $block[$p.Name] = $p.Value } }
    $block['lastStartAt'] = $salesStart.ToString('yyyy-MM-ddTHH:mm:ssZ')
    try {
        foreach ($f in @($salesWorker, $SalesIdentity)) {
            if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('sales analytics: missing ' + (Split-Path -Leaf $f)) }
        }
        $salesDir = Join-Path $runDir 'sales-analytics'
        Import-WorkerEnv 'OZK_SALES_ANALYTICS_APPLY'
        try {
            $salesArgs = @($salesWorker, '--snapshot', $snapDir, '--identity', $SalesIdentity, '--out', $salesDir, '--from-day', $SalesFromDay, '--state-dir', $StateDir, '--apply')
            if (Test-Path -LiteralPath $LinksFile -PathType Leaf) { $salesArgs += @('--links', $LinksFile) }
            $sr = Invoke-Node $salesArgs
        } finally {
            Clear-WorkerEnv
        }
        if ($sr.Code -ne 0) { throw ('sales exit=' + $sr.Code + ' ' + (Limit $sr.Last 250)) }
        $ssPath = Join-Path $salesDir 'summary.json'
        if (-not (Test-Path -LiteralPath $ssPath -PathType Leaf)) { throw 'sales analytics: no summary.json' }
        $ss = [IO.File]::ReadAllText($ssPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
        if ($ss.ok -ne $true -or $ss.complete -ne $true -or $ss.applied -ne $true) { throw 'sales analytics: pass not ok/complete/applied' }
        $block['lastSuccessAt'] = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        $block['lastSuccessSeconds'] = [int]((Get-Date).ToUniversalTime() - $salesStart).TotalSeconds
        $block['consecutiveFailures'] = 0
        $block['fromDay'] = $SalesFromDay
        $block['factCount'] = $ss.factCount
        $sent = $(if ($ss.PSObject.Properties.Name -contains 'sent') { $ss.sent } else { $null })
        if ($null -ne $sent) {
            $block['passId'] = $sent.passId
            $block['daysChanged'] = $sent.daysChanged
            $block['factsSent'] = $sent.facts
        }
        $salesResult = 'ok'
        Write-ScanLog ('sales ok days_changed={0} facts={1} seconds={2}' -f $block['daysChanged'], $block['factsSent'], $block['lastSuccessSeconds'])
    } catch {
        $msg = Limit $_.Exception.Message 300
        $block['lastErrorAt'] = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        $block['lastError'] = $msg
        $block['consecutiveFailures'] = 1 + [int]$(if ($block.Contains('consecutiveFailures')) { $block['consecutiveFailures'] } else { 0 })
        $salesResult = 'fail'
        Write-ScanLog ('SALES FAIL ' + $msg)
    }
    $sa = Read-Status
    $sa['salesAnalytics'] = $block
    Write-Status $sa
}

# ---- 4. cards of the two years for the linking page (isolated: never fails the control cycle) ----
if ($Apply -and (Test-Path -LiteralPath (Join-Path $StateDir 'year-cards-enabled.flag') -PathType Leaf)) {
    try {
        $ycScript = $(if ($YearCardsScript) { $YearCardsScript } else { Join-Path $PSScriptRoot 'run-edari-year-cards.ps1' })
        $ErrorActionPreference = 'Continue'
        $global:LASTEXITCODE = 0
        $yc = @(& (Get-Process -Id $PID).Path -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $ycScript -StateDir (Join-Path $StateDir 'year-cards') -EnvFile $EnvFile -NodeExe $NodeExe -Apply 2>&1 | ForEach-Object { [string]$_ })
        Write-ScanLog ('year cards exit={0} {1}' -f $LASTEXITCODE, (Limit ([string]($yc | Select-Object -Last 1)) 600))
    } catch {
        Write-ScanLog ('YEAR CARDS FAIL ' + (Limit $_.Exception.Message 300))
    } finally {
        $ErrorActionPreference = 'Stop'
    }
}

# ---- retention: run folders and snapshots hold customer data; keep only the latest few ----
foreach ($root in @((Join-Path $StateDir 'runs'), $snapRoot)) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $old = @(Get-ChildItem -LiteralPath $root -Directory | Sort-Object Name -Descending | Select-Object -Skip $KeepRuns)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Output ('OK apply={0} events={1} sales={2}' -f $doApply, $counts['events'], $salesResult)
exit 0
