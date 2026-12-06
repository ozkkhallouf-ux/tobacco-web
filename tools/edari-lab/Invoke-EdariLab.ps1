# Edari driver lab runner (ASCII only: Windows PowerShell 5.1).
# Qualifies the official NexusDB ADO.NET provider (B) against the current Devart ODBC driver (A) on an
# ISOLATED sandbox copy of an Edari backup. Never the live server (127.0.0.1:16000, alias edari2026),
# never Supabase, the accounting workers, Telegram or printers. See tools\edari-lab\README.md.
#
#   .\tools\edari-lab\Invoke-EdariLab.ps1 -ConfigPath C:\OZK-MIG\edari-lab\lab.config.json -DryRun
#   .\tools\edari-lab\Invoke-EdariLab.ps1 -ConfigPath ... -Suite parity,switch,write,performance
#   .\tools\edari-lab\Invoke-EdariLab.ps1 -ConfigPath ... -Suite soak                       # 24 h by default
#   .\tools\edari-lab\Invoke-EdariLab.ps1 -ConfigPath ... -Suite soak -RunId <run> -Resume  # continue a soak
#
# Suites (each writes JSON under <outputDir>\<run>\<suite>\):
#   parity      same read queries through A and B -> raw row-by-row keyed diff + business-level diff
#               (business includes the sync fingerprints and, with business.printMapping, A4/80mm print output)
#   write       price write/transaction behaviour on the sandbox (dry run rollback, conflict, mid-batch error,
#               commit with read-back, restore) through tools\edari-write\edari-price-write.ps1, A vs B
#   performance timing per query and per snapshot, rows/sec, working set and CPU of the reader process
#   soak        long loop of reads + reconnects (tools\edari-lab\lab-soak-worker.ps1), resumable
#   switch      the real tools\edari-read\edari-snapshot.ps1 twice, only the provider config changes ->
#               identical business outputs
# Exit code: 0 every selected suite passed, 2 otherwise (details in lab-run.json), 1 refused/error.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$ConfigPath,
  [string[]]$Suite = @('parity', 'switch', 'write', 'performance'),
  [string]$RunId,
  [switch]$Resume,
  [double]$SoakHours = 0,
  [switch]$AllowOtherHost,
  [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-lab-lib.ps1')

# ---- isolation guards (before anything else) --------------------------------------------------
Assert-EdariLabEnvironment -AllowOtherHost:$AllowOtherHost
$lab = Read-EdariLabConfig -Path $ConfigPath

$Suite = @($Suite | ForEach-Object { ([string]$_) -split ',' } | ForEach-Object { $_.Trim().ToLowerInvariant() } | Where-Object { $_ })
if ($Suite -contains 'all') { $Suite = @('parity', 'switch', 'write', 'performance', 'soak') }
foreach ($s in $Suite) { if ($s -notin @('parity', 'switch', 'write', 'performance', 'soak')) { throw "edari lab: unknown suite '$s'" } }
if ($Resume -and -not $RunId) { throw 'edari lab: -Resume needs -RunId' }
if ($RunId -and $RunId -notmatch '^run-[0-9TZ]{16}$') { throw "edari lab: bad -RunId '$RunId'" }
if ($SoakHours -gt 0) {
  if ($SoakHours -gt 168) { throw 'edari lab: -SoakHours above 168 refused' }
  $lab.soak.durationHours = $SoakHours
}

# The connection layer's own lab guard must refuse the live server before any child process runs.
. (Join-Path $script:EdariLabRepoRoot 'tools\edari-read\edari-connection.ps1')
$selfTest = @()
foreach ($case in @(@{ Port = 16000; Alias = 'ozk_sandbox_x' }, @{ Port = 16100; Alias = 'edari2026' }, @{ Port = 16100; Alias = 'Edari2026' }, @{ Port = 16100; Alias = 'other_alias' })) {
  $refused = $false
  try { Assert-EdariLabTarget -Port $case.Port -Alias $case.Alias } catch { $refused = $true }
  if (-not $refused) { throw ("edari lab: connection-layer guard did not refuse port " + $case.Port + " alias " + $case.Alias) }
  $selfTest += , ("refused " + $case.Port + '/' + $case.Alias)
}
if ($lab.target.mode -eq 'server') { Assert-EdariLabTarget -Port $lab.target.port -Alias $lab.target.alias }
else { Assert-EdariLabTarget -DataPath $lab.target.embeddedDataPath }

$providers = @('odbc')
if ($lab.adonet.ready) { $providers += 'adonet' }

$plan = [ordered]@{
  schema = 'ozk.edari-lab-plan.v1'
  config = $lab.path
  target = $lab.target
  suites = $Suite
  providers = $providers
  adonetReady = $lab.adonet.ready
  adonetMissing = $lab.adonet.reason
  guardSelfTest = $selfTest
}
if ($DryRun) {
  # Nothing is opened, started or written.
  Write-Output (ConvertTo-Json -InputObject $plan -Depth 6)
  return
}

$isolation = Assert-EdariLabTargetIsolated -Lab $lab
if (-not $RunId) { $RunId = 'run-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ') }
$runDir = Join-Path $lab.outputDir $RunId
if ($Resume -and -not (Test-Path -LiteralPath $runDir)) { throw "edari lab: run $RunId not found" }
New-Item -ItemType Directory -Path $runDir -Force | Out-Null

$provCfg = @{}
foreach ($p in $providers) { $provCfg[$p] = New-EdariLabProviderConfigFile -Lab $lab -Provider $p -Dir (Join-Path $runDir 'providers') }

$nodeExe = (Get-Command $lab.nodePath -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$snapshotScript = Join-Path $script:EdariLabRepoRoot 'tools\edari-read\edari-snapshot.ps1'
$writeScript = Join-Path $script:EdariLabRepoRoot 'tools\edari-write\edari-price-write.ps1'
$soakScript = Join-Path $PSScriptRoot 'lab-soak-worker.ps1'
$compareScript = Join-Path $PSScriptRoot 'compare-results.mjs'
$businessScript = Join-Path $script:EdariLabRepoRoot 'accounting-provider\workers\edari-lab-business.js'

function Write-LabChildLog {
  param([string]$Dir, [string]$Name, $Result)
  New-Item -ItemType Directory -Path $Dir -Force | Out-Null
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  [IO.File]::WriteAllText((Join-Path $Dir ($Name + '.stdout.txt')), [string]$Result.stdout, $utf8)
  [IO.File]::WriteAllText((Join-Path $Dir ($Name + '.stderr.txt')), [string]$Result.stderr, $utf8)
}

function Invoke-LabNode {
  param([string[]]$ArgumentList, [string]$LogDir, [string]$Name)
  $r = Invoke-EdariLabChild -FilePath $nodeExe -ArgumentList $ArgumentList -SampleMs 500 -TimeoutSeconds 3600
  Write-LabChildLog -Dir $LogDir -Name $Name -Result $r
  return $r
}

# The real snapshot tool, unchanged; only OZK_EDARI_LAB_CONNECTION_CONFIG differs between providers.
function Get-LabSnapshotArgs {
  param([string]$OutRoot, [string]$Profile = 'full', [string[]]$Queries = @())
  $a = @('-Alias', $lab.target.alias, '-Port', [string]$lab.target.port, '-Profile', $Profile, '-OutRoot', $OutRoot)
  if ($Queries.Count -gt 0) { $a += @('-Query', ($Queries -join ',')) }
  return , $a
}

function Invoke-LabSnapshot {
  param([string]$Provider, [string[]]$ArgumentList, [string]$OutRoot, [string]$LogDir, [string]$Name, [int]$SampleMs = 250)
  New-Item -ItemType Directory -Path $OutRoot -Force | Out-Null
  $r = Invoke-EdariLabPowerShell -Script $snapshotScript -ArgumentList $ArgumentList -ProviderConfig $provCfg[$Provider] -SampleMs $SampleMs
  Write-LabChildLog -Dir $LogDir -Name $Name -Result $r
  $dir = Get-EdariLabLastLine $r.stdout
  $ok = ($r.exitCode -eq 0 -and $dir -and (Test-EdariLabUnder -Path $dir -Root ([IO.Path]::GetFullPath($OutRoot).TrimEnd('\') + '\')) -and (Test-Path -LiteralPath (Join-Path $dir 'manifest.json')))
  $manifest = $null
  if ($ok) { $manifest = [IO.File]::ReadAllText((Join-Path $dir 'manifest.json'), [Text.Encoding]::UTF8) | ConvertFrom-Json }
  return [ordered]@{ ok = $ok; dir = $(if ($ok) { $dir } else { $null }); manifest = $manifest; child = $r }
}

function Get-LabQueryStats {
  param($Manifest)
  $q = [ordered]@{}
  if ($null -eq $Manifest) { return $q }
  foreach ($p in $Manifest.queries.PSObject.Properties) { $q[$p.Name] = [ordered]@{ rows = [long]$p.Value.rows; ms = [long]$p.Value.ms } }
  return $q
}

function Invoke-LabBusiness {
  param([string]$SnapshotDir, [string]$Out, [string]$NowIso, [string]$LogDir, [string]$Name)
  $a = @($businessScript, '--snapshot', $SnapshotDir, '--date', $lab.business.date, '--out', $Out, '--now', $NowIso)
  if ($lab.business.producer) { $a += @('--ameen-stock', $lab.business.ameenStock, '--ameen-balances', $lab.business.ameenBalances, '--identity', $lab.business.identity) }
  if ($lab.business.printMapping) {
    $a += @('--print-mapping', $lab.business.printMapping)
    if ($lab.business.retailSypRateFile) { $a += @('--retail-syp-rate-file', $lab.business.retailSypRateFile) }
    if ($lab.business.noBalanceParties) { $a += @('--no-balance-parties', $lab.business.noBalanceParties) }
  }
  $r = Invoke-LabNode -ArgumentList $a -LogDir $LogDir -Name $Name
  return ($r.exitCode -eq 0 -and (Test-Path -LiteralPath $Out))
}

function Invoke-LabCompare {
  param([string]$Kind, [string]$A, [string]$B, [string]$Out, [string[]]$Extra = @(), [string]$LogDir)
  $r = Invoke-LabNode -ArgumentList (@($compareScript, $Kind, '--a', $A, '--b', $B, '--out', $Out) + $Extra) -LogDir $LogDir -Name ('compare-' + $Kind)
  if ($r.exitCode -eq 1 -or -not (Test-Path -LiteralPath $Out)) { return [ordered]@{ ok = $false; error = (Get-EdariLabLastLine $r.stderr) } }
  $res = [IO.File]::ReadAllText($Out, [Text.Encoding]::UTF8) | ConvertFrom-Json
  $ok = [bool]$res.ok
  # business: an identical failure on both sides is a diagnosis, never a pass (passed = equal AND all succeeded).
  if (@($res.PSObject.Properties.Name) -contains 'passed') { $ok = [bool]$res.passed }
  return [ordered]@{ ok = $ok; file = $Out; result = $res }
}

function Get-LabLaterIso {
  param($ManifestA, $ManifestB)
  $a = [string]$ManifestA.finishedAt; $b = [string]$ManifestB.finishedAt
  if ([string]::CompareOrdinal($a, $b) -ge 0) { return $a } else { return $b }
}

function Get-LabKeysArgs {
  param([string]$Dir)
  $extra = @('--epsilon', ([string]$lab.parity.numericEpsilon))
  if ($null -ne $lab.parity.keys) {
    $kf = Join-Path $Dir 'keys.json'
    Write-EdariLabJson -Path $kf -Object $lab.parity.keys
    $extra += @('--keys', $kf)
  }
  return , $extra
}

# ---- suite: parity ---------------------------------------------------------------------------------
function Invoke-SuiteParity {
  $dir = Join-Path $runDir 'parity'
  if ($lab.target.mode -ne 'server') { return [ordered]@{ status = 'blocked'; reason = 'parity needs a sandbox server (edari-snapshot.ps1 reads through a server alias only)' } }
  if (-not $lab.adonet.ready) { return [ordered]@{ status = 'blocked'; reason = ('adonet not configured: ' + $lab.adonet.reason) } }
  $snaps = [ordered]@{}
  foreach ($p in @('odbc', 'adonet')) {
    $out = Join-Path $dir ('snapshots-' + $p)
    $snaps[$p] = Invoke-LabSnapshot -Provider $p -ArgumentList (Get-LabSnapshotArgs -OutRoot $out -Queries $lab.parity.queries) -OutRoot $out -LogDir $dir -Name ('snapshot-' + $p)
    if (-not $snaps[$p].ok) { return [ordered]@{ status = 'failed'; reason = "snapshot through $p failed (see $dir\snapshot-$p.stderr.txt)" } }
  }
  $raw = Invoke-LabCompare -Kind 'raw' -A $snaps.odbc.dir -B $snaps.adonet.dir -Out (Join-Path $dir 'raw-parity.json') -Extra (Get-LabKeysArgs -Dir $dir) -LogDir $dir
  $now = Get-LabLaterIso $snaps.odbc.manifest $snaps.adonet.manifest
  $bA = Join-Path $dir 'business-odbc.json'; $bB = Join-Path $dir 'business-adonet.json'
  $okA = Invoke-LabBusiness -SnapshotDir $snaps.odbc.dir -Out $bA -NowIso $now -LogDir $dir -Name 'business-odbc'
  $okB = Invoke-LabBusiness -SnapshotDir $snaps.adonet.dir -Out $bB -NowIso $now -LogDir $dir -Name 'business-adonet'
  $biz = [ordered]@{ ok = $false; error = 'business view failed' }
  if ($okA -and $okB) { $biz = Invoke-LabCompare -Kind 'business' -A $bA -B $bB -Out (Join-Path $dir 'business-parity.json') -LogDir $dir }
  $counts = $null
  if ($raw.Contains('result')) { $counts = $raw.result.counts }
  return [ordered]@{
    status = $(if ($raw.ok -and $biz.ok) { 'passed' } else { 'failed' })
    rawOk = $raw.ok; businessOk = $biz.ok
    businessFailedBoth = $(if ($biz.Contains('result')) { $biz.result.failedBoth } else { $null })
    counts = $counts
    files = @((Join-Path $dir 'raw-parity.json'), (Join-Path $dir 'business-parity.json'))
  }
}

# ---- suite: switch ----------------------------------------------------------------------------------
function Invoke-SuiteSwitch {
  $dir = Join-Path $runDir 'switch'
  if ($lab.target.mode -ne 'server') { return [ordered]@{ status = 'blocked'; reason = 'switch needs a sandbox server' } }
  if (-not $lab.adonet.ready) { return [ordered]@{ status = 'blocked'; reason = ('adonet not configured: ' + $lab.adonet.reason) } }
  $out = Join-Path $dir 'snapshots'
  $argsByProvider = [ordered]@{}
  $snaps = [ordered]@{}
  foreach ($p in @('odbc', 'adonet')) {
    # The very same command line for both runs; the provider comes only from the lab config file.
    $argsByProvider[$p] = Get-LabSnapshotArgs -OutRoot $out -Profile 'full'
    $snaps[$p] = Invoke-LabSnapshot -Provider $p -ArgumentList $argsByProvider[$p] -OutRoot $out -LogDir $dir -Name ('snapshot-' + $p)
    if (-not $snaps[$p].ok) { return [ordered]@{ status = 'failed'; reason = "snapshot through $p failed (see $dir\snapshot-$p.stderr.txt)" } }
    Start-Sleep -Seconds 2
  }
  $sameArgs = (($argsByProvider.odbc -join "`n") -eq ($argsByProvider.adonet -join "`n"))
  $distinct = ($snaps.odbc.dir -ne $snaps.adonet.dir)
  $now = Get-LabLaterIso $snaps.odbc.manifest $snaps.adonet.manifest
  $bA = Join-Path $dir 'business-odbc.json'; $bB = Join-Path $dir 'business-adonet.json'
  $okA = Invoke-LabBusiness -SnapshotDir $snaps.odbc.dir -Out $bA -NowIso $now -LogDir $dir -Name 'business-odbc'
  $okB = Invoke-LabBusiness -SnapshotDir $snaps.adonet.dir -Out $bB -NowIso $now -LogDir $dir -Name 'business-adonet'
  $biz = [ordered]@{ ok = $false }
  if ($okA -and $okB) { $biz = Invoke-LabCompare -Kind 'business' -A $bA -B $bB -Out (Join-Path $dir 'business-parity.json') -LogDir $dir }
  $raw = Invoke-LabCompare -Kind 'raw' -A $snaps.odbc.dir -B $snaps.adonet.dir -Out (Join-Path $dir 'raw-parity.json') -Extra (Get-LabKeysArgs -Dir $dir) -LogDir $dir
  return [ordered]@{
    status = $(if ($sameArgs -and $distinct -and $biz.ok) { 'passed' } else { 'failed' })
    sameCommandLine = $sameArgs; distinctSnapshots = $distinct; businessOk = $biz.ok; rawOk = $raw.ok
    providerConfigs = [ordered]@{ odbc = $provCfg.odbc; adonet = $provCfg.adonet }
  }
}

# ---- suite: write -----------------------------------------------------------------------------------
function Get-LabWriteTargetArgs {
  if ($lab.target.mode -eq 'server') { return , @('-SandboxServerPort', [string]$lab.target.port, '-SandboxAlias', $lab.target.alias) }
  return , @('-SandboxDataPath', $lab.target.embeddedDataPath)
}

function Read-LabCards {
  param([string]$Provider, [string[]]$Nums, [string]$Dir, [string]$Name)
  $f = Join-Path $Dir ($Name + '.nums.json')
  Write-EdariLabJson -Path $f -Object @($Nums)
  $r = Invoke-EdariLabPowerShell -Script $writeScript -ArgumentList ((Get-LabWriteTargetArgs) + @('-ReadNumsFile', $f)) -ProviderConfig $provCfg[$Provider]
  Write-LabChildLog -Dir $Dir -Name $Name -Result $r
  if ($r.exitCode -ne 0) { throw "edari lab: card read through $Provider failed (see $Dir\$Name.stderr.txt)" }
  return @(ConvertFrom-EdariLabJsonArray (Get-EdariLabLastLine $r.stdout))
}

function Get-LabValues {
  param($Cards, $Items)
  $v = [ordered]@{}
  foreach ($it in $Items) {
    $card = @($Cards | Where-Object { [string]$_.Num -eq $it.num })
    $v[($it.num + '|' + $it.level)] = $(if ($card.Count -eq 1) { [double]$card[0].('SellPr' + $it.level) } else { $null })
  }
  return $v
}

function Test-LabSameValues {
  param($A, $B)
  foreach ($k in $A.Keys) {
    if ($null -eq $A[$k] -or $null -eq $B[$k]) { if ($A[$k] -ne $B[$k]) { return $false } else { continue } }
    if ([math]::Abs([double]$A[$k] - [double]$B[$k]) -ge 0.00005) { return $false }
  }
  return $true
}

function Invoke-LabWriteStep {
  param([string]$Provider, [string]$Step, $Plan, [switch]$Apply, [switch]$AllowZero, [string]$Dir)
  $planFile = Join-Path $Dir ($Provider + '-' + $Step + '.plan.json')
  $reportFile = Join-Path $Dir ($Provider + '-' + $Step + '.report.json')
  Write-EdariLabJson -Path $planFile -Object @($Plan)
  $a = (Get-LabWriteTargetArgs) + @('-PlanFile', $planFile, '-ReportPath', $reportFile)
  if ($Apply) { $a += '-Apply' }
  if ($AllowZero) { $a += '-AllowZero' }
  $r = Invoke-EdariLabPowerShell -Script $writeScript -ArgumentList $a -ProviderConfig $provCfg[$Provider]
  Write-LabChildLog -Dir $Dir -Name ($Provider + '-' + $Step) -Result $r
  $rep = $null
  if (Test-Path -LiteralPath $reportFile) { $rep = [IO.File]::ReadAllText($reportFile, [Text.Encoding]::UTF8) | ConvertFrom-Json }
  $err = $(if ($rep -and $rep.PSObject.Properties['error']) { [string]$rep.error } else { '' })
  $class = $null
  if ($err -match 'CONFLICT') { $class = 'CONFLICT' } elseif ($err -match 'matched 0 cards') { $class = 'NOT_FOUND' } elseif ($err) { $class = 'OTHER' } elseif (-not $rep) { $class = 'NO_REPORT' }
  return [ordered]@{
    step = $Step; exitCode = $r.exitCode; status = $(if ($rep) { [string]$rep.status } else { $null })
    errorClass = $class; error = $err; allVerified = $(if ($rep) { [bool]$rep.allVerified } else { $null }); wallMs = $r.wallMs
  }
}

function Invoke-LabWriteProvider {
  param([string]$Provider, [string]$Dir, $Baseline)
  $items = $lab.write.items
  $nums = @($items | ForEach-Object { $_.num } | Select-Object -Unique)
  $steps = @()
  $round = { param($x) [math]::Round([double]$x, 4) }
  $valid = @($items | ForEach-Object { [ordered]@{ num = $_.num; level = $_.level; expectedOld = $Baseline[($_.num + '|' + $_.level)]; new = (& $round ($Baseline[($_.num + '|' + $_.level)] + $_.delta)) } })
  $changed = [ordered]@{}
  foreach ($l in $valid) { $changed[($l.num + '|' + $l.level)] = [double]$l.new }
  $read = { param($name) Get-LabValues -Cards (Read-LabCards -Provider $Provider -Nums $nums -Dir $Dir -Name ($Provider + '-' + $name + '-read')) -Items $items }

  # 1) dry run: written, read back inside the transaction, then ROLLED BACK; cards unchanged.
  $s = Invoke-LabWriteStep -Provider $Provider -Step 'dry_run' -Plan $valid -Dir $Dir
  $s.valuesAfter = & $read 'dry_run'
  $s.expectedHeld = ($s.exitCode -eq 0 -and $s.status -eq 'dry_run_rolled_back' -and $s.allVerified -and (Test-LabSameValues $s.valuesAfter $Baseline))
  $steps += , $s

  # 2) expected-old conflict: the first line claims a wrong old price -> whole batch refused, nothing written.
  $conf = @($valid | ForEach-Object { [ordered]@{ num = $_.num; level = $_.level; expectedOld = $_.expectedOld; new = $_.new } })
  $conf[0].expectedOld = (& $round ([double]$conf[0].expectedOld + 1))
  $s = Invoke-LabWriteStep -Provider $Provider -Step 'conflict' -Plan $conf -Apply -Dir $Dir
  $s.valuesAfter = & $read 'conflict'
  $s.expectedHeld = ($s.exitCode -eq 2 -and $s.status -eq 'failed_rolled_back' -and $s.errorClass -eq 'CONFLICT' -and (Test-LabSameValues $s.valuesAfter $Baseline))
  $steps += , $s

  # 3) forced error mid-batch: valid lines first, then an item that does not exist -> the whole batch rolls back.
  $bad = @($valid) + @([ordered]@{ num = $lab.write.missingNum; level = 1; new = 1 })
  $s = Invoke-LabWriteStep -Provider $Provider -Step 'mid_batch_error' -Plan $bad -Apply -Dir $Dir
  $s.valuesAfter = & $read 'mid_batch_error'
  $s.expectedHeld = ($s.exitCode -eq 2 -and $s.status -eq 'failed_rolled_back' -and $s.errorClass -eq 'NOT_FOUND' -and (Test-LabSameValues $s.valuesAfter $Baseline))
  $steps += , $s

  # 4) commit with read-back and verification on a new connection.
  $s = Invoke-LabWriteStep -Provider $Provider -Step 'commit' -Plan $valid -Apply -Dir $Dir
  $s.valuesAfter = & $read 'commit'
  $s.expectedHeld = ($s.exitCode -eq 0 -and $s.status -eq 'committed' -and $s.allVerified -and (Test-LabSameValues $s.valuesAfter $changed))
  $steps += , $s

  # 5) restore the sandbox to the baseline (expected-old guarded as well).
  $restore = @($valid | ForEach-Object { [ordered]@{ num = $_.num; level = $_.level; expectedOld = $_.new; new = $_.expectedOld } })
  $zero = @($restore | Where-Object { [double]$_.new -eq 0 }).Count -gt 0
  $s = Invoke-LabWriteStep -Provider $Provider -Step 'restore' -Plan $restore -Apply -AllowZero:$zero -Dir $Dir
  $s.valuesAfter = & $read 'restore'
  $s.expectedHeld = ($s.exitCode -eq 0 -and $s.status -eq 'committed' -and (Test-LabSameValues $s.valuesAfter $Baseline))
  $steps += , $s

  $res = [ordered]@{ schema = 'ozk.edari-lab.write-outcomes.v1'; provider = $Provider; baseline = $Baseline; steps = $steps }
  Write-EdariLabJson -Path (Join-Path $Dir ('write-' + $Provider + '.json')) -Object $res
  return $res
}

function Invoke-SuiteWrite {
  $dir = Join-Path $runDir 'write'
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  if ($lab.write.items.Count -eq 0) { return [ordered]@{ status = 'blocked'; reason = 'write.items is empty: the owner picks 1..10 item numbers of the sandbox copy' } }
  $active = @('odbc')
  if ($lab.adonet.ready -and $lab.target.mode -eq 'server') { $active += 'adonet' }
  $nums = @($lab.write.items | ForEach-Object { $_.num } | Select-Object -Unique)
  $baseline = Get-LabValues -Cards (Read-LabCards -Provider 'odbc' -Nums $nums -Dir $dir -Name 'baseline-read') -Items $lab.write.items
  foreach ($k in $baseline.Keys) { if ($null -eq $baseline[$k]) { return [ordered]@{ status = 'blocked'; reason = "item $k is not exactly one card in the sandbox" } } }
  $missing = @(Read-LabCards -Provider 'odbc' -Nums @($lab.write.missingNum) -Dir $dir -Name 'missing-read')
  if ($missing.Count -ne 0) { return [ordered]@{ status = 'blocked'; reason = "write.missingNum $($lab.write.missingNum) exists in the sandbox; pick a number that does not" } }
  $out = [ordered]@{}
  foreach ($p in $active) {
    # Each provider starts from the same baseline; a sandbox left changed stops the suite.
    $now = Get-LabValues -Cards (Read-LabCards -Provider 'odbc' -Nums $nums -Dir $dir -Name ('pre-' + $p + '-read')) -Items $lab.write.items
    if (-not (Test-LabSameValues $now $baseline)) { return [ordered]@{ status = 'failed'; reason = "sandbox not at baseline before the $p run" } }
    $out[$p] = Invoke-LabWriteProvider -Provider $p -Dir $dir -Baseline $baseline
  }
  $held = [ordered]@{}
  foreach ($p in $active) { $held[$p] = (@($out[$p].steps | Where-Object { -not $_.expectedHeld }).Count -eq 0) }
  if ($active.Count -lt 2) {
    $why = $(if ($lab.target.mode -ne 'server') { 'embedded target: ADO.NET needs a sandbox server' } else { 'adonet not configured: ' + $lab.adonet.reason })
    return [ordered]@{ status = 'baseline_only'; reason = $why; expectedHeld = $held }
  }
  $cmp = Invoke-LabCompare -Kind 'write' -A (Join-Path $dir 'write-odbc.json') -B (Join-Path $dir 'write-adonet.json') -Out (Join-Path $dir 'write-parity.json') -LogDir $dir
  return [ordered]@{ status = $(if ($cmp.ok) { 'passed' } else { 'failed' }); expectedHeld = $held; identical = $(if ($cmp.Contains('result')) { $cmp.result.identical } else { $false }) }
}

# ---- suite: performance -------------------------------------------------------------------------------
function Invoke-SuitePerformance {
  $dir = Join-Path $runDir 'performance'
  if ($lab.target.mode -ne 'server') { return [ordered]@{ status = 'blocked'; reason = 'performance needs a sandbox server' } }
  $active = @('odbc')
  if ($lab.adonet.ready) { $active += 'adonet' }
  $runs = @{}
  foreach ($p in $active) { $runs[$p] = @() }
  for ($i = 1; $i -le $lab.performance.repeats; $i++) {
    # Interleaved (A, B, A, B ...) so machine load drifts hit both providers alike.
    foreach ($p in $active) {
      $out = Join-Path $dir ('snapshots-' + $p)
      $snap = Invoke-LabSnapshot -Provider $p -ArgumentList (Get-LabSnapshotArgs -OutRoot $out -Profile $lab.performance.profile) -OutRoot $out -LogDir $dir -Name ("snapshot-$p-$i") -SampleMs $lab.performance.sampleMs
      $runs[$p] += , [ordered]@{
        repeat = $i; exitCode = $snap.child.exitCode; wallMs = $snap.child.wallMs; peakWorkingSetMB = $snap.child.peakWorkingSetMB
        cpuMs = $snap.child.cpuMs; queries = (Get-LabQueryStats $snap.manifest); samples = $snap.child.samples
      }
      # Disk space: keep only the manifest of each timing run.
      if ($snap.ok) { Get-ChildItem -LiteralPath $snap.dir -Filter '*.json' | Where-Object { $_.Name -ne 'manifest.json' } | Remove-Item -Force }
    }
  }
  foreach ($p in $active) { Write-EdariLabJson -Path (Join-Path $dir ('perf-' + $p + '.json')) -Object ([ordered]@{ schema = 'ozk.edari-lab.perf-runs.v1'; provider = $p; profile = $lab.performance.profile; runs = $runs[$p] }) }
  if ($active.Count -lt 2) { return [ordered]@{ status = 'baseline_only'; reason = ('adonet not configured: ' + $lab.adonet.reason) } }
  $cmp = Invoke-LabCompare -Kind 'perf' -A (Join-Path $dir 'perf-odbc.json') -B (Join-Path $dir 'perf-adonet.json') -Out (Join-Path $dir 'perf-compare.json') -Extra @('--max-slowdown', [string]$lab.performance.maxSlowdown) -LogDir $dir
  return [ordered]@{ status = $(if ($cmp.ok) { 'passed' } else { 'failed' }); wallRatio = $(if ($cmp.Contains('result')) { $cmp.result.wallRatio } else { $null }); file = (Join-Path $dir 'perf-compare.json') }
}

# ---- suite: soak --------------------------------------------------------------------------------------
function Invoke-SuiteSoak {
  $dir = Join-Path $runDir 'soak'
  if ($lab.target.mode -ne 'server') { return [ordered]@{ status = 'blocked'; reason = 'soak needs a sandbox server' } }
  $p = $lab.soak.provider
  if (-not $provCfg.ContainsKey($p)) { return [ordered]@{ status = 'blocked'; reason = ('soak.provider ' + $p + ' not configured: ' + $lab.adonet.reason) } }
  New-Item -ItemType Directory -Path $dir -Force | Out-Null
  $a = @('-StateDir', $dir, '-Alias', $lab.target.alias, '-Port', [string]$lab.target.port, '-Provider', $p,
    '-DurationHours', ([string]$lab.soak.durationHours), '-IntervalSeconds', [string]$lab.soak.intervalSeconds,
    '-ProgressMinutes', [string]$lab.soak.progressMinutes, '-Queries', ($lab.soak.queries -join ','),
    '-ReconnectProbes', [string]$lab.soak.reconnectProbes, '-MaxMemoryGrowthMB', ([string]$lab.soak.maxMemoryGrowthMB))
  if ($Resume) { $a += '-Resume' }
  $timeout = [int]([math]::Ceiling($lab.soak.durationHours * 3600) + 7200)
  $r = Invoke-EdariLabPowerShell -Script $soakScript -ArgumentList $a -ProviderConfig $provCfg[$p] -SampleMs 5000 -TimeoutSeconds $timeout
  Write-LabChildLog -Dir $dir -Name 'soak-worker' -Result $r
  $final = Join-Path $dir 'soak-final.json'
  if (-not (Test-Path -LiteralPath $final)) { return [ordered]@{ status = 'failed'; reason = "soak did not finish (exit $($r.exitCode)); resume with -RunId $RunId -Resume"; progress = (Join-Path $dir 'soak-progress.json') } }
  $f = [IO.File]::ReadAllText($final, [Text.Encoding]::UTF8) | ConvertFrom-Json
  return [ordered]@{ status = $(if ($f.pass) { 'passed' } else { 'failed' }); provider = $p; failures = $f.failures; memoryGrowthMB = $f.memory.growthMB; file = $final }
}

# ---- run ----------------------------------------------------------------------------------------------
$summary = [ordered]@{
  schema = 'ozk.edari-lab-run.v1'; runId = $RunId; host = [string]$env:COMPUTERNAME; config = $lab.path
  configSha256 = (Get-FileHash -LiteralPath $lab.path -Algorithm SHA256).Hash
  startedAt = (Get-Date).ToUniversalTime().ToString('o'); isolation = $isolation; guardSelfTest = $selfTest
  providers = $providers; adonetMissing = $lab.adonet.reason; suites = [ordered]@{}
}
$runFile = Join-Path $runDir 'lab-run.json'
Write-EdariLabJson -Path $runFile -Object $summary
foreach ($s in $Suite) {
  Write-Host "edari lab: suite $s ..."
  $sw = [Diagnostics.Stopwatch]::StartNew()
  try {
    $res = switch ($s) {
      'parity' { Invoke-SuiteParity }
      'switch' { Invoke-SuiteSwitch }
      'write' { Invoke-SuiteWrite }
      'performance' { Invoke-SuitePerformance }
      'soak' { Invoke-SuiteSoak }
    }
  } catch {
    $res = [ordered]@{ status = 'error'; reason = $_.Exception.Message }
  }
  $res.ms = $sw.ElapsedMilliseconds
  $summary.suites[$s] = $res
  Write-Host ("edari lab: suite $s -> " + $res.status)
  Write-EdariLabJson -Path $runFile -Object $summary
}
$summary.finishedAt = (Get-Date).ToUniversalTime().ToString('o')
$summary.allPassed = (@($summary.suites.Values | Where-Object { $_.status -ne 'passed' }).Count -eq 0)
Write-EdariLabJson -Path $runFile -Object $summary
Write-Output $runFile
if (-not $summary.allPassed) { exit 2 }
exit 0
