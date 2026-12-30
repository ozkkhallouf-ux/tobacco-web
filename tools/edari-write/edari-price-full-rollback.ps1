#Requires -Version 7.0
param(
  [Parameter(Mandatory)][string]$PlanDir,   # same folder given to edari-price-full-sync.ps1
  [string]$Alias = '',
  [string]$RunDir,                          # default <PlanDir>\run (must hold the Backup snapshot)
  [string]$Writer = (Join-Path $PSScriptRoot 'edari-price-write.ps1'),
  [switch]$Prepare,                         # build rollback-batch-NN.json files only (SELECT only, no writes)
  [switch]$IUnderstandThisWritesLive        # required to actually roll back on live Edari
)
# Rollback of edari-price-full-sync.ps1: restore SellPr1 / SellPr2 of the plan lines to their values in
# <RunDir>\snapshot-prices.json (taken by -Phase Backup). Per line: expectedOld = plan new, new = snapshot old
# (may be 0 => -AllowZero). Only lines whose live value currently equals the plan value are rolled back; lines still
# at the old value are skipped; any other live value => STOP (someone edited it after the update).
# Batches run in reverse order (L2 first). Full-file fallback: the verified copy in state.backupDir - restore only
# with Edari and the server stopped, by the owner.
# Exit codes: 0 ok / prepared, 4 STOP, 5 verify differs from the snapshot.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$script:FsCs = $null; $script:FsStatsUrl = $null
. (Join-Path $PSScriptRoot 'edari-full-sync-lib.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
$script:FsCs = FS-ConnString $Alias

$AllowedLevels = @(1, 2)
if (-not $RunDir) { $RunDir = Join-Path $PlanDir 'run' }
$RbDir = Join-Path $RunDir 'rollback'; New-Item -ItemType Directory -Force $RbDir | Out-Null
function Log([string]$m) { $line = "$((Get-Date).ToUniversalTime().ToString('o')) [ROLLBACK] $m"; Write-Host $line; Add-Content (Join-Path $RunDir 'run.log') $line -Encoding utf8 }
if (-not (Test-Path $Writer)) { throw "writer not found: $Writer" }
$plan = Get-Content (Join-Path $PlanDir 'final-plan.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$snapP = Join-Path $RunDir 'snapshot-prices.json'
if (-not (Test-Path $snapP)) { throw "no $snapP - backup snapshot missing" }
$state = Get-Content (Join-Path $RunDir 'state.json') -Raw -Encoding UTF8 | ConvertFrom-Json
if ($state.alias -ne $Alias) { throw "state.json is for alias '$($state.alias)', not '$Alias'" }
$old = Get-Content $snapP -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable
$snap = Get-Content (Join-Path $RunDir 'snapshot-file13n.json') -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable

# current live values (SELECT only)
$now = FS-DumpFile13n
$rb = @(); $skip = 0; $conflict = @()
$batches = @($plan.batches)
for ($i = $batches.Count - 1; $i -ge 0; $i--) {
  $lines = @(Get-Content (Join-Path $PlanDir $batches[$i].file) -Raw -Encoding UTF8 | ConvertFrom-Json)
  $out = @()
  foreach ($l in $lines) {
    if ($AllowedLevels -notcontains [int]$l.level) { $conflict += "$($l.num) level $($l.level) not allowed (1/2 only)"; continue }
    $k = [string]$l.num; $col = "SellPr$($l.level)"
    $o = [double]::Parse([string]$old[$k][$col], $script:Inv)
    $v = [double]::Parse($now.rows[$k][$col], $script:Inv)
    if (FS-Same $v $l.new) { $out += [ordered]@{ num = $k; level = [int]$l.level; expectedOld = [double]$l.new; new = $o } }
    elseif (FS-Same $v $o) { $skip++ }
    else { $conflict += "$k $col live=$v plan=$($l.new) snapshot=$o" }
  }
  if ($out.Count) { $f = Join-Path $RbDir ('rollback-' + $batches[$i].file); ConvertTo-Json -InputObject $out -Depth 3 | Out-File $f -Encoding utf8; $rb += [ordered]@{ file = $f; lines = $out.Count } }
}
FS-Save ([ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); batches = $rb; alreadyOld = $skip; conflicts = $conflict }) (Join-Path $RbDir 'rollback-plan.json')
Log "rollback plan: $(@($rb).Count) batches, $(($rb | ForEach-Object { $_.lines } | Measure-Object -Sum).Sum) lines, already old $skip, conflicts $($conflict.Count)"
if ($conflict.Count) { Log 'STOP: live values differ from both plan and snapshot - not rolling back automatically'; $conflict | ForEach-Object { Log "  $_" }; exit 4 }
if ($Prepare -or -not $IUnderstandThisWritesLive) { Log 'prepared only (no writes). To execute: add -IUnderstandThisWritesLive'; exit 0 }

foreach ($b in $rb) {
  $rep = $b.file -replace '\.json$', '-report.json'
  Log "writer: $($b.file) ($($b.lines) lines)"
  $code = Invoke-ChildScript $Writer @{ LiveAlias = $Alias; LivePlanFile = $b.file; LiveLevels = $AllowedLevels; MaxBatch = 200; AllowZero = $true; Apply = $true; ReportPath = $rep }
  $r = if (Test-Path $rep) { Get-Content $rep -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
  if ($code -ne 0 -or $null -eq $r -or $r.status -ne 'committed' -or -not $r.allVerified) { Log "STOP: writer failed on $($b.file) (exit $code)"; exit 4 }
}
$after = FS-DumpFile13n
$problems = FS-CompareDumps $snap $after @{}
FS-Save ([ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); differencesFromSnapshot = $problems; ok = ($problems.Count -eq 0) }) (Join-Path $RbDir 'rollback-verify.json')
Log "rollback verify vs backup snapshot: $($problems.Count) differences"
if ($problems.Count) { exit 5 }
