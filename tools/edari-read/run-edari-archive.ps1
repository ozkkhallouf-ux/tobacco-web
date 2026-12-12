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
#      lock (47618). A second cycle that finds the lock held exits 0 at once.
#   4. Host guard: refuses to run anywhere but -ExpectedHost.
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
    [string]$Alias = 'edari2026',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariArchive',
    [string]$NodeExe = 'node.exe',
    [string]$ExpectedHost = 'OZK2026',
    [int]$KeepRuns = 3
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

if ($ExpectedHost -and ($env:COMPUTERNAME -ne $ExpectedHost)) { throw ('edari archive: wrong host ' + $env:COMPUTERNAME) }
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-archive.js'
$snapshotScript = Join-Path $PSScriptRoot 'edari-snapshot.ps1'
foreach ($f in @($worker, $snapshotScript)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari archive: missing ' + (Split-Path -Leaf $f)) }
}
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari archive: invalid alias' }
if ($KeepRuns -lt 1) { $KeepRuns = 1 }
if (-not (Test-Path -LiteralPath $StateDir -PathType Container)) { throw ('edari archive: state directory missing: ' + $StateDir) }

$logFile = Join-Path $StateDir ('runner-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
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
function Invoke-Node([string[]]$NodeArgs) {
    # Under 5.1 a native command's stderr redirected with 2>&1 becomes a terminating
    # NativeCommandError when ErrorActionPreference is Stop; the exit code is what counts here.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $out = @(& $NodeExe @NodeArgs 2>&1 | ForEach-Object { [string]$_ })
    return @{ Code = $LASTEXITCODE; Last = [string]($out | Select-Object -Last 1) }
}

# ---- one cycle at a time ----
$lockPath = Join-Path $StateDir 'runner.lock'
try {
    $script:cycleLock = [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
    Write-RunnerLog 'SKIP previous cycle still running (lock held)'
    Write-Output 'BUSY'
    exit 0
}

# ---- 0. modes (local file only, before any snapshot) ----
$m = Invoke-Node @($worker, '--check-modes')
if ($m.Code -ne 0) { Write-RunnerLog ('FAIL modes check exit={0} {1}' -f $m.Code, (Limit $m.Last)); throw 'edari archive: modes check failed' }
$modes = $m.Last | ConvertFrom-Json
if ([string]$modes.archive -ne 'produce') {
    Write-RunnerLog ('idle modes={0} archive={1}' -f $modes.modesState, $modes.archive)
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
    $r = Invoke-Node @($worker, '--snap', $snapDir)
} finally {
    Clear-WorkerEnv
}
Write-RunnerLog ('cycle enabled={0} exit={1} {2}' -f $enabled, $r.Code, (Limit $r.Last))

# ---- retention: snapshots hold balances; keep only the latest few ----
if (Test-Path -LiteralPath $snapRoot) {
    $old = @(Get-ChildItem -LiteralPath $snapRoot -Directory | Sort-Object Name -Descending | Select-Object -Skip $KeepRuns)
    foreach ($o in $old) { Remove-Item -LiteralPath $o.FullName -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Output (Limit $r.Last)
exit $r.Code
