# ============================================================
# run-edari-settings-guard.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Edari settings guard (owner request 2026-12-15, after the SYP rate = 1 and the
# "search for the last price automatically" incidents). READ ONLY: one guarded
# SELECT per table through edari-read-lib.ps1, nothing is written to Edari and
# nothing is ever blocked or corrected. It only warns on Telegram when:
#   1. the base SYP rate (the undated File17n row, valued 1/15500) changes; it values
#      the migrated USD history of every SYP account, so a change moves their balances;
#   2. a recent daily SYP rate is not plausible (outside 10,000..30,000 or a jump of
#      more than 25% over the previous sane rate). Normal daily changes are fine;
#   3. the per-user "last price" option is on (FileUAut.LDefs byte 106 = 1).
# The rules and the Arabic texts live in the worker (edari-settings-guard.js and its lib).
# FileUAut has a password column: only Seq, Username and LDefs are selected.
#
#   -Notify   send the alerts through tools/send-telegram-notification.ps1
#             (server-side dedupe per key). Without it: dry run, result file only.
# Result of the last run: <StateDir>\last-check.json ; log: <StateDir>\guard-<yyyy-MM>.log
# Optional thresholds: <StateDir>\guard-config.json (keys of DEFAULTS in the lib).
# ============================================================
[CmdletBinding()]
param(
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariSettingsGuard',
    [string]$NodeExe = 'node.exe',
    [switch]$Notify
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-settings-guard.js'
$notifyScript = Join-Path $repoRoot 'tools\send-telegram-notification.ps1'
foreach ($f in @($worker, $notifyScript)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari settings guard: missing ' + (Split-Path -Leaf $f)) }
}
# Company year: the active one of fiscal-years.json; an alias of another year is refused.
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari settings guard: invalid alias' }
if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }

$logFile = Join-Path $StateDir ('guard-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
function Write-GuardLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}
function Limit([string]$Text, [int]$Max = 300) {
    if ($null -eq $Text) { return '' }
    $t = ($Text -replace '[\r\n]+', ' ')
    if ($t.Length -gt $Max) { return $t.Substring(0, $Max) }
    return $t
}
function Invoke-Node([string[]]$NodeArgs) {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $out = @(& $NodeExe @NodeArgs 2>&1 | ForEach-Object { [string]$_ })
    return @{ Code = $LASTEXITCODE; Last = [string]($out | Select-Object -Last 1) }
}

$inputFile = Join-Path $StateDir 'last-input.json'
$resultFile = Join-Path $StateDir 'last-check.json'
$tmpResult = $resultFile + '.tmp'
$configFile = Join-Path $StateDir 'guard-config.json'

$readError = $null
try {
    . (Join-Path $PSScriptRoot 'edari-read-lib.ps1')
    Add-Type -AssemblyName System.Web.Extensions
    $conn = Open-EdariConnection -Alias $Alias
    try {
        $rates = Invoke-EdariSelectJson -Connection $conn -Sql 'SELECT Seq, Curr, "Date", Equal FROM File17n' -TimeoutSeconds 30 -MaxRows 5000
        $users = Invoke-EdariSelectJson -Connection $conn -Sql 'SELECT Seq, Username, LDefs FROM FileUAut' -TimeoutSeconds 30 -MaxRows 200
    } finally {
        $conn.Close()
        $conn.Dispose()
    }
    $ser = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $ser.MaxJsonLength = [int]::MaxValue
    $payload = [ordered]@{ checkedAt = (Get-Date).ToUniversalTime().ToString('o'); rates = $rates; users = $users }
    [IO.File]::WriteAllText($inputFile, $ser.Serialize($payload), (New-Object System.Text.UTF8Encoding($false)))
} catch {
    $readError = Limit $_.Exception.Message 200
}

if ($readError) {
    Write-GuardLog ('READ-FAILED ' + $readError)
    $r = Invoke-Node @($worker, '--read-failure', $readError, '--out', $tmpResult)
} else {
    $nodeArgs = @($worker, '--input', $inputFile, '--out', $tmpResult)
    if (Test-Path -LiteralPath $configFile -PathType Leaf) { $nodeArgs += @('--config', $configFile) }
    $r = Invoke-Node $nodeArgs
}
if ($r.Code -ne 0 -or -not (Test-Path -LiteralPath $tmpResult -PathType Leaf)) {
    Write-GuardLog ('FAIL worker exit={0} {1}' -f $r.Code, (Limit $r.Last))
    throw 'edari settings guard: worker failed'
}
Move-Item -LiteralPath $tmpResult -Destination $resultFile -Force
$result = [IO.File]::ReadAllText($resultFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
$alerts = @($result.alerts)
$kinds = @($alerts | ForEach-Object { [string]$_.kind }) -join ','
Write-GuardLog ('CHECK ok={0} alerts={1} kinds={2} base={3} notify={4}' -f $result.ok, $alerts.Count, $kinds, $(if ($result.status) { $result.status.baseSypPerUsd } else { '' }), [bool]$Notify)

if ($Notify) {
    foreach ($a in $alerts) {
        try {
            & $notifyScript -Message ([string]$a.message) -EventType 'edari_settings_guard' -DedupeKey ([string]$a.dedupeKey) -DedupeMinutes ([int]$a.dedupeMinutes) *> $null
            Write-GuardLog ('ALERT sent kind={0} key={1}' -f $a.kind, $a.dedupeKey)
        } catch {
            Write-GuardLog ('ALERT send skipped kind={0}: {1}' -f $a.kind, (Limit $_.Exception.Message 200))
        }
    }
}
Write-Output ('EDARI-SETTINGS-GUARD ok={0} alerts={1} {2}' -f $result.ok, $alerts.Count, $kinds)
