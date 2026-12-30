#Requires -Version 5.1
# ============================================================
# run-edari-price-worker.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. One cycle of the automatic site -> Edari price
# worker (accounting-provider/workers/edari-price-live.js). Meant to run from
# the scheduled task registered by tools/register-edari-price-worker-task.ps1,
# through the deploy-gate launcher (run-repo-task.ps1).
#
# Safety (all must hold before anything is written to Edari):
#   1. The worker itself stays idle unless the local modes file says
#      prices_write primary = edari (owner switch), and Edari write access is
#      registered as verified with owner approval (edari.constants.json).
#   2. The Supabase single-writer lease (migration 32) is granted only to the
#      primary provider, so Ameen and Edari never write prices together.
#   3. -Apply is honoured only while "$StateDir\apply-enabled.flag" exists.
#      Without it the cycle is a dry run (plan + read-back only). Rollback of
#      automatic writes = delete that flag.
#
# Secrets: the accounting worker identity is read from -EnvFile (outside the
# repository, NTFS restricted). Values go to this process environment only;
# they are never printed or logged.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariPriceWorker',
    [string]$NodeExe = 'node.exe',
    [int]$MaxBatch = 200,
    [switch]$Apply,
    # Resident mode (owner order 2026-12-13 19:14Z): one long-lived node process polls the
    # Supabase price queue (migration 50) every -PollMs and writes only the changed items,
    # with a full compare at start and every 30 minutes. apply-enabled.flag is re-checked
    # by the worker before every cycle, so deleting it turns writes off within seconds.
    [switch]$Watch,
    [ValidateRange(1, 1440)][int]$WatchMinutes = 1440,
    [ValidateRange(1000, 60000)][int]$PollMs = 3000
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-price-live.js'
if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw 'edari price worker: worker script not found' }
# Company year: the active one of fiscal-years.json; an alias of another year is refused.
. (Join-Path $PSScriptRoot '..\edari-read\edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari price worker: invalid alias' }
if ($MaxBatch -lt 1 -or $MaxBatch -gt 200) { throw 'edari price worker: MaxBatch must be 1..200' }

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
$logFile = Join-Path $StateDir ('worker-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
function Write-WorkerLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

# Worker identity: only these three keys are taken from the file.
$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { Write-WorkerLog 'FAIL env file missing'; throw 'edari price worker: worker env file missing' }
foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
    $l = $raw.Trim()
    if ($l -eq '' -or $l.StartsWith('#')) { continue }
    $i = $l.IndexOf('=')
    if ($i -lt 1) { continue }
    $k = $l.Substring(0, $i).Trim()
    if ($allowed -notcontains $k) { continue }
    $v = $l.Substring($i + 1).Trim().Trim('"')
    [Environment]::SetEnvironmentVariable($k, $v, 'Process')
}
foreach ($k in $allowed) {
    if ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable($k, 'Process'))) {
        Write-WorkerLog "FAIL missing $k"
        throw "edari price worker: $k missing in env file"
    }
}

$applyFlag = Join-Path $StateDir 'apply-enabled.flag'
$doApply = [bool]($Apply -and (Test-Path -LiteralPath $applyFlag -PathType Leaf))
$report = Join-Path $StateDir 'last-report.json'
if ($Watch) {
    # The flag is checked by the worker itself before each cycle; -Apply only allows it.
    $doApply = [bool]$Apply
    $nodeArgs = @($worker, '--watch', '--alias', $Alias, '--max', [string]$MaxBatch, '--state-dir', $StateDir,
        '--apply-flag', $applyFlag, '--watch-minutes', [string]$WatchMinutes, '--poll-ms', [string]$PollMs)
    # Stop-ScheduledTask kills only the launcher: the worker exits when this script or its launcher is gone,
    # so a stopped task really stops and the next trigger starts a fresh worker.
    $parentPids = @($PID)
    try {
        $launcherPid = [int](Get-CimInstance Win32_Process -Filter ("ProcessId=" + $PID) -ErrorAction Stop).ParentProcessId
        if ($launcherPid -gt 0) { $parentPids += $launcherPid }
    } catch { Write-WorkerLog ('parent pid lookup failed: ' + $_.Exception.Message) }
    $nodeArgs += @('--parent-pids', ($parentPids -join ','))
} else {
    $nodeArgs = @($worker, '--alias', $Alias, '--max', [string]$MaxBatch, '--report', $report)
}
if ($doApply) { $nodeArgs += '--apply' }
# Company years after 2026: the worker matches cards by the owner's approved links, never by a reused item code.
# It refuses to run without both files; for 2026 they are not read.
$nodeArgs += @('--identity', 'C:\ProgramData\OZK-TOBACCO\EdariReportPublisher\reference\identity-approved.json', '--links', 'C:\ProgramData\OZK\control\year-cards\fiscal-links.json')
Write-WorkerLog ('start watch={0} apply={1}' -f [bool]$Watch, $doApply)

$global:LASTEXITCODE = 0
$out = @(& $NodeExe @nodeArgs 2>&1 | ForEach-Object { [string]$_ })
$code = $LASTEXITCODE
foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }

$summary = ($out | Select-Object -Last 1)
if ($null -eq $summary) { $summary = '' }
if ($summary.Length -gt 400) { $summary = $summary.Substring(0, 400) }
Write-WorkerLog ('cycle apply={0} exit={1} {2}' -f $doApply, $code, $summary)
Write-Output $summary
exit $code
