# Edari driver lab: soak worker (ASCII only: Windows PowerShell 5.1). Started by Invoke-EdariLab.ps1 -Suite soak
# with OZK_EDARI_LAB=1 and the provider config of the run; refuses to run any other way.
#
# One long-lived process (so leaks in the driver show up as memory growth) that, every -IntervalSeconds:
#   * runs the read queries on a persistent connection (re-opened after a failure);
#   * opens, queries and closes -ReconnectProbes fresh connections (reconnect test);
#   * samples its own working set, private bytes and managed heap.
# Every -ProgressMinutes it writes soak-progress.json and soak-state.json; -Resume continues from the state
# file with the remaining duration. At the end it writes soak-final.json with pass/fail:
#   pass = no failure at all AND memory growth (median of the last 5 cycles - median of cycles 2..6) <= limit.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$StateDir,
  # Sandbox server (-Alias/-Port) or embedded sandbox copy (-SandboxDataPath): exactly one.
  [string]$Alias,
  [int]$Port = 0,
  [string]$SandboxDataPath,
  [Parameter(Mandatory)][ValidateSet('odbc', 'adonet')][string]$Provider,
  [double]$DurationHours = 24,
  [int]$IntervalSeconds = 300,
  [int]$ProgressMinutes = 15,
  [string]$Queries = 'items_raw,accounts_raw,stock_by_store,lines_watermark',
  [int]$ReconnectProbes = 5,
  [double]$MaxMemoryGrowthMB = 64,
  [switch]$Resume
)

$ErrorActionPreference = 'Stop'
if ([string]$env:OZK_EDARI_LAB -ne '1' -or -not $env:OZK_EDARI_LAB_CONNECTION_CONFIG) { throw 'edari lab soak: run it through Invoke-EdariLab.ps1 -Suite soak' }
. (Join-Path $PSScriptRoot 'edari-lab-lib.ps1')
if (@(Get-EdariLabSecretEnvNames).Count -gt 0) { throw 'edari lab soak: production secrets present in the environment' }
if (-not (Test-EdariLabUnder -Path $StateDir -Root $script:EdariLabAllowedOutRoot)) { throw 'edari lab soak: -StateDir must be under the lab output dir' }
# The read lib brings the connection layer, whose lab guard refuses port 16000 and non-sandbox aliases.
. (Join-Path $script:EdariLabRepoRoot 'tools\edari-read\edari-read-lib.ps1')
if ([bool]$Alias -eq [bool]$SandboxDataPath) { throw 'edari lab soak: give exactly one of -Alias/-Port or -SandboxDataPath' }
if ($SandboxDataPath) { Assert-EdariLabTarget -DataPath $SandboxDataPath } else { Assert-EdariLabTarget -Port $Port -Alias $Alias }
function Open-SoakConnection {
  if ($SandboxDataPath) { return Open-EdariSandboxConnection -DataPath $SandboxDataPath }
  return Open-EdariConnection -Alias $Alias -Port $Port
}

$names = @($Queries -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
$sqlByName = [ordered]@{}
foreach ($n in $names) {
  if ($n -notmatch '^[a-z_]{1,40}$') { throw "edari lab soak: bad query name $n" }
  $sql = [IO.File]::ReadAllText((Join-Path $script:EdariLabRepoRoot ('tools\edari-read\queries\' + $n + '.sql')), [Text.Encoding]::UTF8).Trim()
  Assert-EdariReadOnlySelect -Sql $sql
  $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $sql), '\?')).Count
  if ($marks -gt 0) { throw "edari lab soak: query $n takes parameters; use parameter-free queries" }
  $sqlByName[$n] = $sql
}
$probeSql = 'SELECT COUNT(*) AS N FROM File13n'
Assert-EdariReadOnlySelect -Sql $probeSql

New-Item -ItemType Directory -Path $StateDir -Force | Out-Null
$stateFile = Join-Path $StateDir 'soak-state.json'
$progressFile = Join-Path $StateDir 'soak-progress.json'
$finalFile = Join-Path $StateDir 'soak-final.json'

$lat = @{}
foreach ($n in $names) { $lat[$n] = New-Object System.Collections.Generic.List[double] }
$reconnectMs = New-Object System.Collections.Generic.List[double]
$memory = New-Object System.Collections.Generic.List[object]
$errors = New-Object System.Collections.Generic.List[object]
$state = [ordered]@{ schema = 'ozk.edari-lab-soak-state.v1'; provider = $Provider; startedAt = (Get-Date).ToUniversalTime().ToString('o'); sessions = 0; elapsedSeconds = 0.0; cycles = 0; failures = 0; reconnectFailures = 0 }

if ($Resume -and (Test-Path -LiteralPath $stateFile)) {
  $old = [IO.File]::ReadAllText($stateFile, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ([string]$old.provider -ne $Provider) { throw 'edari lab soak: the state file belongs to another provider' }
  if ($old.done) { throw 'edari lab soak: this soak already finished' }
  foreach ($k in @('startedAt', 'sessions', 'elapsedSeconds', 'cycles', 'failures', 'reconnectFailures')) { $state[$k] = $old.$k }
  foreach ($p in $old.latencies.PSObject.Properties) {
    if (-not $lat.ContainsKey($p.Name)) { $lat[$p.Name] = New-Object System.Collections.Generic.List[double] }
    foreach ($v in @($p.Value)) { $lat[$p.Name].Add([double]$v) }
  }
  foreach ($v in @($old.reconnectMs)) { if ($null -ne $v) { $reconnectMs.Add([double]$v) } }
  foreach ($m in @($old.memory)) { if ($null -ne $m) { $memory.Add($m) } }
  foreach ($e in @($old.errors)) { if ($null -ne $e) { $errors.Add($e) } }
} elseif ($Resume) { throw 'edari lab soak: nothing to resume (no state file)' }
$state.sessions = [int]$state.sessions + 1

function Get-Pct {
  param($Values, [double]$P)
  $v = @($Values | Sort-Object)
  if ($v.Count -eq 0) { return $null }
  $i = [math]::Min($v.Count - 1, [math]::Max(0, [math]::Ceiling($P / 100 * $v.Count) - 1))
  return [math]::Round([double]$v[$i], 1)
}

function Get-Median {
  param($Values)
  return Get-Pct -Values $Values -P 50
}

function Get-SoakSummary {
  $q = [ordered]@{}
  foreach ($k in $lat.Keys) { $q[$k] = [ordered]@{ n = $lat[$k].Count; p50 = (Get-Pct $lat[$k] 50); p95 = (Get-Pct $lat[$k] 95); p99 = (Get-Pct $lat[$k] 99); max = (Get-Pct $lat[$k] 100) } }
  $ws = @($memory | ForEach-Object { [double]$_.wsMB })
  $growth = $null
  if ($ws.Count -ge 10) {
    $base = Get-Median @($ws[1..5])
    $last = Get-Median @($ws[($ws.Count - 5)..($ws.Count - 1)])
    $growth = [math]::Round($last - $base, 1)
  }
  return [ordered]@{
    schema = 'ozk.edari-lab-soak.v1'; provider = $Provider; alias = $(if ($Alias) { $Alias } else { 'sandbox-embedded' }); port = $Port
    startedAt = $state.startedAt; updatedAt = (Get-Date).ToUniversalTime().ToString('o'); sessions = $state.sessions
    elapsedHours = [math]::Round($state.elapsedSeconds / 3600, 3); targetHours = $DurationHours
    cycles = $state.cycles; failures = $state.failures; reconnectFailures = $state.reconnectFailures
    latencyMs = $q
    reconnectMs = [ordered]@{ n = $reconnectMs.Count; p50 = (Get-Pct $reconnectMs 50); p95 = (Get-Pct $reconnectMs 95); p99 = (Get-Pct $reconnectMs 99) }
    memory = [ordered]@{ samples = $ws.Count; firstMB = $(if ($ws.Count) { $ws[0] } else { $null }); lastMB = $(if ($ws.Count) { $ws[$ws.Count - 1] } else { $null }); maxMB = $(if ($ws.Count) { ($ws | Measure-Object -Maximum).Maximum } else { $null }); growthMB = $growth; limitMB = $MaxMemoryGrowthMB }
    lastErrors = @($errors | Select-Object -Last 20)
  }
}

function Save-SoakState {
  param([switch]$Done)
  $s = [ordered]@{}
  foreach ($k in $state.Keys) { $s[$k] = $state[$k] }
  $l = [ordered]@{}
  foreach ($k in $lat.Keys) { $l[$k] = $lat[$k].ToArray() }
  $s.latencies = $l
  $s.reconnectMs = $reconnectMs.ToArray()
  $s.memory = $memory.ToArray()
  $s.errors = @($errors | Select-Object -Last 100)
  $s.done = [bool]$Done
  Write-EdariLabJson -Path $stateFile -Object $s
  Write-EdariLabJson -Path $progressFile -Object (Get-SoakSummary)
}

function Add-SoakError {
  param([string]$Where, [string]$Message)
  $errors.Add([ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); where = $Where; message = $Message })
  if ($errors.Count -gt 200) { $errors.RemoveAt(0) }
}

$total = $DurationHours * 3600
$session = [Diagnostics.Stopwatch]::StartNew()
$baseElapsed = [double]$state.elapsedSeconds
$lastProgress = [Diagnostics.Stopwatch]::StartNew()
$conn = $null
$me = [Diagnostics.Process]::GetCurrentProcess()
try {
  while (($baseElapsed + $session.Elapsed.TotalSeconds) -lt $total) {
    $cycle = [Diagnostics.Stopwatch]::StartNew()
    foreach ($n in $sqlByName.Keys) {
      $sw = [Diagnostics.Stopwatch]::StartNew()
      try {
        if ($null -eq $conn) { $conn = Open-SoakConnection }
        $rows = Invoke-EdariSelectJson -Connection $conn -Sql $sqlByName[$n]
        $lat[$n].Add([double]$sw.ElapsedMilliseconds)
        $rows = $null
      } catch {
        $state.failures = [int]$state.failures + 1
        Add-SoakError -Where $n -Message (Protect-EdariErrorText $_.Exception.Message)
        if ($null -ne $conn) { try { $conn.Close(); $conn.Dispose() } catch {} }
        $conn = $null
      }
    }
    # Embedded: one engine instance per copy at a time, so the persistent session is closed before the probes.
    if ($SandboxDataPath -and $null -ne $conn) { try { $conn.Close(); $conn.Dispose() } catch {}; $conn = $null }
    for ($i = 0; $i -lt $ReconnectProbes; $i++) {
      $sw = [Diagnostics.Stopwatch]::StartNew()
      $c = $null
      try {
        $c = Open-SoakConnection
        $null = Invoke-EdariSelectJson -Connection $c -Sql $probeSql
        $reconnectMs.Add([double]$sw.ElapsedMilliseconds)
      } catch {
        $state.reconnectFailures = [int]$state.reconnectFailures + 1
        $state.failures = [int]$state.failures + 1
        Add-SoakError -Where 'reconnect' -Message (Protect-EdariErrorText $_.Exception.Message)
      } finally {
        if ($null -ne $c) { try { $c.Close(); $c.Dispose() } catch {} }
      }
    }
    $me.Refresh()
    $memory.Add([ordered]@{ cycle = [int]$state.cycles + 1; at = (Get-Date).ToUniversalTime().ToString('o'); wsMB = [math]::Round($me.WorkingSet64 / 1MB, 1); privateMB = [math]::Round($me.PrivateMemorySize64 / 1MB, 1); managedMB = [math]::Round([GC]::GetTotalMemory($false) / 1MB, 1); cpuMs = [math]::Round($me.TotalProcessorTime.TotalMilliseconds) })
    $state.cycles = [int]$state.cycles + 1
    $state.elapsedSeconds = $baseElapsed + $session.Elapsed.TotalSeconds
    if ($lastProgress.Elapsed.TotalMinutes -ge $ProgressMinutes) { Save-SoakState; $lastProgress.Restart() }
    $wait = [int]($IntervalSeconds * 1000 - $cycle.ElapsedMilliseconds)
    $left = [int](($total - ($baseElapsed + $session.Elapsed.TotalSeconds)) * 1000)
    if ($wait -gt $left) { $wait = $left }
    if ($wait -gt 0) { Start-Sleep -Milliseconds $wait }
  }
} finally {
  if ($null -ne $conn) { try { $conn.Close(); $conn.Dispose() } catch {} }
  $state.elapsedSeconds = $baseElapsed + $session.Elapsed.TotalSeconds
  Save-SoakState -Done:(($state.elapsedSeconds) -ge $total)
}

$final = Get-SoakSummary
$final.pass = ([int]$final.failures -eq 0 -and $null -ne $final.memory.growthMB -and [double]$final.memory.growthMB -le $MaxMemoryGrowthMB)
if ($null -eq $final.memory.growthMB) { $final.note = 'fewer than 10 cycles: memory growth not measurable, not a pass' }
Write-EdariLabJson -Path $finalFile -Object $final
Write-Output $finalFile
if (-not $final.pass) { exit 2 }
exit 0
