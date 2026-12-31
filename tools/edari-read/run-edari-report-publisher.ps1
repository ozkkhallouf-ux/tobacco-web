#Requires -Version 5.1
# ============================================================
# run-edari-report-publisher.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Phase A of the Ameen -> Edari cutover (2026-12-05). Scheduled every minute by
# tools/register-edari-report-publisher-task.ps1 only with the owner's approval
# (customer invoices, 2026-12-12).
# One cycle of the Edari -> site report publisher:
#   0. modes      : node edari-report-publisher.js --check-modes (local modes
#                   file only, no network). No report domain on Edari -> idle,
#                   exit 0, nothing else runs (this is the state today).
#   1. snapshot   : tools/edari-read/edari-snapshot.ps1 -Profile full (read only).
#   2. producer   : accounting-provider/workers/edari-report-producer.js
#                   (files only: stock/balance rows in the Ameen query shape,
#                   customer invoices v2, daily movement, daily profit).
#   3. reports    : stock-report.json / balance-report.json built from those
#                   rows by Ameen's OWN Build-InventoryReport and
#                   Build-CustomerBalanceReport, loaded from
#                   tools/ameen-sync-agent.ps1 through the PowerShell parser
#                   (function definitions only; the agent's loop never runs),
#                   so the low-stock rule and the card shape cannot drift.
#   4. publisher  : accounting-provider/workers/edari-report-publisher.js
#                   -> accounting_edari_publish_report (migration 37) per
#                   payload whose domain primary is edari, then
#                   accounting_provider_report_status per active domain.
#
# Safety (all must hold before anything reaches Supabase):
#   1. The local modes file (owner switch) says the domain primary = edari,
#      and Edari read access is verified (edari.constants.json). The server
#      function checks the same thing again from accounting_provider_modes.
#   2. -Apply is honoured only while "$StateDir\publish-enabled.flag" exists.
#      Without it the cycle is a dry run: no sign-in, no network write.
#      Rollback of automatic publishing = delete that flag.
#   3. Only payloads the producer marked ok=true and a snapshot younger than
#      -MaxAgeMinutes are sent.
#   4. No publish without a change (owner, 2026-12-12: invoices every minute):
#      the publisher compares a SHA-256 of each payload (time fields excluded)
#      with the last successful publish in "$StateDir\published-state.json".
#      Unchanged -> no new inventory_reports row; only the last-successful-sync
#      indicator (accounting_provider_status.last_sync_at) moves.
#   5. One cycle at a time: an exclusive lock on "$StateDir\publisher.lock"
#      (released by Windows when the process ends, so a killed run never leaves
#      a stale lock). A second cycle that finds it held exits 0 at once.
#   6. Any failure before the publish step (snapshot, producer, references,
#      env) is reported as connection=error for the active domains while
#      publishing is enabled, so migration 41 counts consecutive failures.
#
# Inputs owned by the owner (never in the repository), under -ReferenceDir:
#   ameen-stock.json      items of the last approved ameen_sql_agent report
#   ameen-balances.json   items of the last approved ameen_customer_balances report
#   identity-approved.json approved identity map rows (items and parties)
#
# Secrets: the accounting worker identity is read from -EnvFile (outside the
# repository, NTFS restricted), the same file as the Edari price worker, and
# only when publishing is enabled. Values go to this process environment only;
# they are never printed or logged.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariReportPublisher',
    [string]$ReferenceDir = '',
    [string]$ModesPath = '',
    [string]$NodeExe = 'node.exe',
    [string]$LinksFile = 'C:\ProgramData\OZK\control\year-cards\fiscal-links.json',
    # Last weeks of the closed year, built once at the switch (--tail-out). Read only when the active year is after 2026.
    [string]$PreviousTailFile = 'C:\ProgramData\OZK\control\year-cards\previous-year-tail.json',
    [int]$LowThreshold = 50,
    [int]$MaxAgeMinutes = 30,
    [int]$KeepRuns = 3,
    # Customer-invoice window, the same as push-customer-invoices.ps1 -PeriodDays: the site reads only the latest
    # report, so a one-day report would drop every earlier invoice from the site.
    [ValidateRange(1, 366)][int]$InvoicePeriodDays = 60,
    [switch]$Apply
)

$ErrorActionPreference = 'Stop'
# No Set-StrictMode here on purpose: step 3 runs Ameen's own report builders, which run without strict
# mode in production (they read optional row columns that may be absent).

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$producer = Join-Path $repoRoot 'accounting-provider\workers\edari-report-producer.js'
$publisher = Join-Path $repoRoot 'accounting-provider\workers\edari-report-publisher.js'
$snapshotScript = Join-Path $PSScriptRoot 'edari-snapshot.ps1'
$ameenAgent = Join-Path $repoRoot 'tools\ameen-sync-agent.ps1'
$bulletinLib = Join-Path $repoRoot 'tools\lib\bulletin-stock.ps1'
foreach ($f in @($producer, $publisher, $snapshotScript, $ameenAgent, $bulletinLib)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari report publisher: missing ' + (Split-Path -Leaf $f)) }
}
if ($MaxAgeMinutes -lt 1 -or $MaxAgeMinutes -gt 120) { throw 'edari report publisher: MaxAgeMinutes must be 1..120' }
if ($KeepRuns -lt 1) { $KeepRuns = 1 }
if (-not $ReferenceDir) { $ReferenceDir = Join-Path $StateDir 'reference' }

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
$logFile = Join-Path $StateDir ('publisher-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
function Write-PublisherLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}
function Limit([string]$Text, [int]$Max = 400) {
    if ($null -eq $Text) { return '' }
    $t = ($Text -replace '[\r\n]+', ' ')
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) }
    return $t
}
function Invoke-Node([string[]]$NodeArgs) {
    # Under 5.1 a native command's stderr redirected with 2>&1 becomes a terminating
    # NativeCommandError when ErrorActionPreference is Stop; the exit code is what counts here.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $out = @(& $NodeExe @NodeArgs 2>&1 | ForEach-Object { [string]$_ })
    return @{ Code = $LASTEXITCODE; Last = [string]($out | Select-Object -Last 1) }
}

# ---- one cycle at a time ----
$lockPath = Join-Path $StateDir 'publisher.lock'
try {
    $script:cycleLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
    Write-PublisherLog 'SKIP previous cycle still running (lock held)'
    Write-Output 'BUSY'
    exit 0
}

$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
$applyFlag = Join-Path $StateDir 'publish-enabled.flag'
$doApply = [bool]($Apply -and (Test-Path -LiteralPath $applyFlag -PathType Leaf))
# Worker identity: only these three keys are taken from the file, and only when publishing.
function Import-WorkerEnv {
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { Write-PublisherLog 'FAIL env file missing'; throw 'edari report publisher: worker env file missing' }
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
        if ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($k, 'Process'))) {
            Write-PublisherLog "FAIL missing $k"
            throw "edari report publisher: $k missing in env file"
        }
    }
}
function Clear-WorkerEnv { foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') } }
# A failed cycle is reported (connection=error) only while publishing is enabled; never more than once per run,
# and a failure of the report itself is only logged (the 10-minute staleness alert still fires on the server).
$script:failureReported = $false
function Send-CycleFailure([string]$Reason) {
    if (-not $doApply -or $script:failureReported) { return }
    $script:failureReported = $true
    try {
        Import-WorkerEnv
        $fa = @($publisher, '--report-failure', (Limit $Reason 300), '--apply')
        if ($ModesPath) { $fa += @('--modes', $ModesPath) }
        $f = Invoke-Node $fa
        Write-PublisherLog ('failure reported exit={0} {1}' -f $f.Code, (Limit $f.Last))
    } catch {
        Write-PublisherLog ('WARN failure not reported: ' + (Limit $_.Exception.Message 200))
    } finally {
        Clear-WorkerEnv
    }
}
trap {
    Send-CycleFailure $_.Exception.Message
    break
}

# Company year: the active one of fiscal-years.json; an alias of another year is refused (after the trap: a failure here is reported).
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari report publisher: invalid alias' }

# ---- 0. modes (local file only) ----
$modeArgs = @($publisher, '--check-modes')
if ($ModesPath) { $modeArgs += @('--modes', $ModesPath) }
$m = Invoke-Node $modeArgs
if ($m.Code -ne 0) { Write-PublisherLog ('FAIL modes check exit={0} {1}' -f $m.Code, (Limit $m.Last)); throw 'edari report publisher: modes check failed' }
$modes = $m.Last | ConvertFrom-Json
$active = @($modes.active)
if ($active.Count -eq 0) {
    Write-PublisherLog ('idle modes={0} active=none' -f $modes.modesState)
    Write-Output ('IDLE modes={0}' -f $modes.modesState)
    exit 0
}

# ---- reference inputs ----
$refStock = Join-Path $ReferenceDir 'ameen-stock.json'
$refBalances = Join-Path $ReferenceDir 'ameen-balances.json'
$refIdentity = Join-Path $ReferenceDir 'identity-approved.json'
foreach ($f in @($refStock, $refBalances, $refIdentity)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) {
        Write-PublisherLog ('FAIL reference missing: ' + (Split-Path -Leaf $f))
        throw ('edari report publisher: reference file missing: ' + (Split-Path -Leaf $f))
    }
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$snapRoot = Join-Path $StateDir 'snapshots'
$runDir = Join-Path (Join-Path $StateDir 'runs') $stamp
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

# ---- 1. snapshot (read only) ----
try {
    $snapOut = @(& $snapshotScript -Alias $Alias -Profile full -OutRoot $snapRoot)
} catch {
    Write-PublisherLog ('FAIL snapshot: ' + (Limit $_.Exception.Message 200))
    throw
}
$snapDir = [string]($snapOut | Select-Object -Last 1)
if (-not $snapDir -or -not (Test-Path -LiteralPath (Join-Path $snapDir 'manifest.json'))) {
    Write-PublisherLog 'FAIL snapshot produced no manifest'
    throw 'edari report publisher: snapshot failed'
}

# ---- 2. producer (files only) ----
$date = (Get-Date).ToString('yyyy-MM-dd')
$invoicesFrom = (Get-Date).Date.AddDays(-$InvoicePeriodDays).ToString('yyyy-MM-dd')
$producerArgs = @($producer, '--snapshot', $snapDir, '--ameen-stock', $refStock, '--ameen-balances', $refBalances,
    '--identity', $refIdentity, '--links', $LinksFile, '--previous-tail', $PreviousTailFile, '--date', $date, '--invoices-from', $invoicesFrom, '--out', $runDir)
# Owner-approved ledger line overrides (production data, never in git). The repo pins its SHA-256
# (mapping.lineKinds.overridesSha256); the producer verifies it and runs without line kinds when absent or different.
$refLineKinds = Join-Path $ReferenceDir 'line-kinds-overrides.json'
if (Test-Path -LiteralPath $refLineKinds -PathType Leaf) { $producerArgs += @('--line-kinds-overrides', $refLineKinds) }
$p = Invoke-Node $producerArgs
if ($p.Code -ne 0) { Write-PublisherLog ('FAIL producer exit={0} {1}' -f $p.Code, (Limit $p.Last)); throw 'edari report publisher: producer failed' }

# ---- 3. Ameen report builders, loaded as definitions only ----
$builderNames = @('Normalize-ItemName', 'To-Number', 'To-IsoDate', 'New-TextFromCodePoints', 'Test-TextContains',
    'Get-LowStockRule', 'Read-JsonArray', 'Build-InventoryReport', 'Build-CustomerBalanceReport')
# Top-level definitions only (searchNestedScriptBlocks = false): nothing inside the agent's functions or loop.
# The name and number helpers live in lib\bulletin-stock.ps1, the report builders in the agent.
$builderDefs = @(foreach ($builderFile in @($bulletinLib, $ameenAgent)) {
    $parseErrors = $null
    $builderAst = [System.Management.Automation.Language.Parser]::ParseFile($builderFile, [ref]$null, [ref]$parseErrors)
    if ($parseErrors -and @($parseErrors).Count -gt 0) { throw ('edari report publisher: {0} does not parse' -f (Split-Path -Leaf $builderFile)) }
    $builderAst.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) |
        Where-Object { $builderNames -contains $_.Name }
})
if ($builderDefs.Count -ne $builderNames.Count) { throw 'edari report publisher: report builders not found in ameen-sync-agent.ps1 and lib\bulletin-stock.ps1' }
foreach ($d in $builderDefs) { . ([ScriptBlock]::Create($d.Extent.Text)) }

Add-Type -AssemblyName System.Web.Extensions
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$serializer.MaxJsonLength = [int]::MaxValue
$utf8 = New-Object System.Text.UTF8Encoding($false)

# Producer rows -> PSCustomObject rows (the shape Invoke-SqlRows gives the builders), or $null when refused.
function Read-ProducerRows([string]$Path) {
    $obj = $serializer.DeserializeObject([IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8))
    if ($null -eq $obj -or $obj['ok'] -ne $true) { return $null }
    $rows = New-Object System.Collections.Generic.List[object]
    foreach ($d in @($obj['rows'])) {
        $h = [ordered]@{}
        foreach ($k in $d.Keys) { $h[[string]$k] = $d[$k] }
        $rows.Add([PSCustomObject]$h)
    }
    return , $rows
}
function Write-Report([string]$Name, $Report) {
    $body = [ordered]@{ summary = $Report.Summary; items = $Report.Items } | ConvertTo-Json -Depth 20
    [IO.File]::WriteAllText((Join-Path $runDir $Name), $body, $utf8)
}

$built = @()
try {
    $rows = Read-ProducerRows (Join-Path $runDir 'stock-rows.json')
    if ($null -ne $rows) { Write-Report 'stock-report.json' (Build-InventoryReport -Rows $rows -LowThreshold $LowThreshold); $built += 'stock' }
} catch { Write-PublisherLog ('WARN stock report not built: ' + (Limit $_.Exception.Message 200)) }
try {
    $rows = Read-ProducerRows (Join-Path $runDir 'balance-rows.json')
    if ($null -ne $rows) { Write-Report 'balance-report.json' (Build-CustomerBalanceReport -Rows $rows); $built += 'balances' }
} catch { Write-PublisherLog ('WARN balance report not built: ' + (Limit $_.Exception.Message 200)) }

# ---- 4. publisher ----
if ($doApply) { Import-WorkerEnv }

$pubArgs = @($publisher, '--in', $runDir, '--report', (Join-Path $runDir 'publish-report.json'), '--max-age-minutes', [string]$MaxAgeMinutes,
    '--state-file', (Join-Path $StateDir 'published-state.json'))
if ($ModesPath) { $pubArgs += @('--modes', $ModesPath) }
if ($doApply) { $pubArgs += '--apply' }
try {
    $r = Invoke-Node $pubArgs
} finally {
    Clear-WorkerEnv
}
Write-PublisherLog ('cycle apply={0} active={1} built={2} exit={3} {4}' -f $doApply, ($active -join ','), ($built -join ','), $r.Code, (Limit $r.Last))

# ---- retention: the run folders hold balances; keep only the latest few ----
foreach ($root in @((Join-Path $StateDir 'runs'), $snapRoot)) {
    if (-not (Test-Path -LiteralPath $root)) { continue }
    $old = @(Get-ChildItem -LiteralPath $root -Directory | Sort-Object Name -Descending | Select-Object -Skip $KeepRuns)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Output (Limit $r.Last)
exit $r.Code
