# Edari driver lab: shared guards and helpers (ASCII only: Windows PowerShell 5.1). Dot-sourced by
# prepare-sandbox.ps1, Invoke-EdariLab.ps1 and lab-soak-worker.ps1.
#
# The lab qualifies a second database driver (the official NexusDB ADO.NET provider) against the current
# Devart ODBC driver on an ISOLATED copy of an Edari backup. It never touches:
#   * the live Edari server (127.0.0.1:16000) or its alias edari2026;
#   * production Supabase, the accounting workers, Telegram, printers, or the owner's driver config
#     C:\ProgramData\OZK-TOBACCO\edari-connection.json.
# The connection layer (tools/edari-read/edari-connection.ps1) enforces the target rules itself once
# OZK_EDARI_LAB=1 is set; the checks here refuse earlier, before any process is started.

Set-StrictMode -Version 2.0

$script:EdariLabRoot = $PSScriptRoot
$script:EdariLabRepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script:EdariLabAllowedOutRoot = 'C:\OZK-MIG\edari-lab\'
$script:EdariLabLivePort = 16000
$script:EdariLabExpectedHost = 'OZK2026'
# Secrets that must not exist in a lab process (refused) ...
$script:EdariLabSecretPattern = '(?i)(^|_)(SUPABASE|TELEGRAM|ACCOUNTING_WORKER)'
# ... and everything removed from child processes (refused names + other credentials of this machine).
$script:EdariLabScrubPattern = '(?i)((^|_)(SUPABASE|TELEGRAM|ACCOUNTING_WORKER)|^TOBACCO_SYNC_|^AMEEN_SQL_)'
# Child processes get ONLY these variables (plus OZK_EDARI_LAB*). A provider error once printed the whole
# environment of its process (2026-12-07: tokens and passwords of the calling shell): an allowlist keeps
# any credential of the parent session out of the lab children and their logs, whatever its name.
$script:EdariLabChildEnvAllow = '(?i)^(SystemRoot|SystemDrive|windir|ComSpec|PATH|PATHEXT|TEMP|TMP|USERNAME|USERDOMAIN|USERPROFILE|COMPUTERNAME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|ProgramData|ALLUSERSPROFILE|PUBLIC|ProgramFiles|ProgramFiles\(x86\)|ProgramW6432|CommonProgramFiles|CommonProgramFiles\(x86\)|CommonProgramW6432|OS|NUMBER_OF_PROCESSORS|PROCESSOR_ARCHITECTURE|PROCESSOR_ARCHITEW6432|PROCESSOR_IDENTIFIER|PROCESSOR_LEVEL|PROCESSOR_REVISION|PSModulePath|DriverData)$'
$script:EdariLabAliasPattern = '^ozk_sandbox_[a-z0-9_]{1,40}$'

function Get-EdariLabSecretEnvNames {
  return @(Get-ChildItem Env: | Where-Object { $_.Name -match $script:EdariLabSecretPattern } | ForEach-Object { $_.Name } | Sort-Object)
}

# Entry guard of every lab script: no production secrets in the process, the lab host only.
function Assert-EdariLabEnvironment {
  param([switch]$AllowOtherHost)
  $names = @(Get-EdariLabSecretEnvNames)
  if ($names.Count -gt 0) { throw ("edari lab: refused, production secrets are set in this process: " + ($names -join ', ') + ". Start the lab from a clean shell.") }
  if (-not $AllowOtherHost -and [string]$env:COMPUTERNAME -ne $script:EdariLabExpectedHost) {
    throw ("edari lab: refused on host '" + [string]$env:COMPUTERNAME + "' (lab host is " + $script:EdariLabExpectedHost + "; -AllowOtherHost for CI dry runs)")
  }
  $env:OZK_EDARI_LAB = '1'
}

function Test-EdariLabSandboxPath {
  param([Parameter(Mandatory)][string]$Path)
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
  if ($full -notmatch '^(?i)C:\\OZK-MIG\\') { return $false }
  if ($full -notmatch '(?i)\\sandbox') { return $false }
  if ($full -match '(?i)\\Edari429(\\|$)|\\idari|edari20\d\d') { return $false }
  return $true
}

function Test-EdariLabUnder {
  param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)][string]$Root)
  $full = [IO.Path]::GetFullPath($Path).TrimEnd('\') + '\'
  return $full.StartsWith($Root, [StringComparison]::OrdinalIgnoreCase)
}

function Get-EdariLabProp {
  param($Object, [Parameter(Mandatory)][string]$Name, $Default = $null)
  if ($null -eq $Object) { return $Default }
  $p = $Object.PSObject.Properties[$Name]
  if ($null -eq $p -or $null -eq $p.Value) { return $Default }
  return $p.Value
}

# Reads and validates tools/edari-lab/lab.config.example.json-shaped files (schema ozk.edari-lab.v1).
# Everything provider-specific for ADO.NET comes from here; nothing is guessed.
function Read-EdariLabConfig {
  param([Parameter(Mandatory)][string]$Path)
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { throw "edari lab: config not found: $Path" }
  $j = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ([string](Get-EdariLabProp $j 'schema') -ne 'ozk.edari-lab.v1') { throw 'edari lab: config schema must be ozk.edari-lab.v1' }
  $cfg = @{ path = [IO.Path]::GetFullPath($Path) }

  $t = Get-EdariLabProp $j 'target'
  if ($null -eq $t) { throw 'edari lab: target section missing' }
  $mode = [string](Get-EdariLabProp $t 'mode' 'server')
  if ($mode -notin @('server', 'embedded')) { throw "edari lab: target.mode must be server or embedded (got '$mode')" }
  $target = @{ mode = $mode; serverHost = '127.0.0.1'; port = 0; alias = $null; embeddedDataPath = $null }
  if ($mode -eq 'server') {
    $h = [string](Get-EdariLabProp $t 'serverHost' '127.0.0.1')
    if ($h -notin @('127.0.0.1', 'localhost')) { throw 'edari lab: target.serverHost must be loopback' }
    $port = [int](Get-EdariLabProp $t 'port' 0)
    if ($port -eq $script:EdariLabLivePort) { throw 'edari lab: target.port 16000 is the live Edari server: refused' }
    if ($port -lt 1024 -or $port -gt 65535) { throw "edari lab: target.port $port out of range 1024..65535" }
    $alias = [string](Get-EdariLabProp $t 'alias' '')
    if ($alias -match '(?i)^edari20\d\d$') { throw 'edari lab: target.alias edari2026 is the live alias: refused' }
    if ($alias -cnotmatch $script:EdariLabAliasPattern) { throw "edari lab: target.alias must match ozk_sandbox_* (got '$alias')" }
    $target.serverHost = $h; $target.port = $port; $target.alias = $alias
  } else {
    $dp = [string](Get-EdariLabProp $t 'embeddedDataPath' '')
    if (-not $dp -or -not (Test-EdariLabSandboxPath -Path $dp)) { throw "edari lab: target.embeddedDataPath must be a sandbox copy under C:\OZK-MIG (got '$dp')" }
    $target.embeddedDataPath = [IO.Path]::GetFullPath($dp).TrimEnd('\')
  }
  $cfg.target = $target

  $out = [string](Get-EdariLabProp $j 'outputDir' '')
  if (-not $out -or -not (Test-EdariLabUnder -Path $out -Root $script:EdariLabAllowedOutRoot)) { throw "edari lab: outputDir must be under $($script:EdariLabAllowedOutRoot) (got '$out')" }
  if ($out -match '(?i)edari20\d\d') { throw 'edari lab: outputDir must not name edari2026' }
  $cfg.outputDir = [IO.Path]::GetFullPath($out).TrimEnd('\')

  $src = Get-EdariLabProp $j 'source'
  $cfg.source = @{ backupPath = [string](Get-EdariLabProp $src 'backupPath' ''); manifestPath = [string](Get-EdariLabProp $src 'manifestPath' '') }

  $prov = Get-EdariLabProp $j 'providers'
  $od = Get-EdariLabProp $prov 'odbc'
  $driver = [string](Get-EdariLabProp $od 'driver' 'Devart ODBC Driver for NexusDB')
  if ($driver -notmatch '^[A-Za-z0-9 ._-]{1,80}$') { throw 'edari lab: providers.odbc.driver invalid' }
  $cfg.odbc = @{ driver = $driver }
  $ad = Get-EdariLabProp $prov 'adonet'
  $adonet = @{
    assemblyPath = [string](Get-EdariLabProp $ad 'assemblyPath' '')
    connectionType = [string](Get-EdariLabProp $ad 'connectionType' '')
    connectionTemplate = [string](Get-EdariLabProp $ad 'connectionTemplate' '')
    embeddedTemplate = [string](Get-EdariLabProp $ad 'embeddedTemplate' '')
    parameterPrefix = [string](Get-EdariLabProp $ad 'parameterPrefix' '')
    dateParameters = [string](Get-EdariLabProp $ad 'dateParameters' 'native')
    ready = $false; reason = $null
  }
  if (-not $adonet.dateParameters) { $adonet.dateParameters = 'native' }
  $why = @()
  if (-not $adonet.assemblyPath) { $why += 'assemblyPath not set' }
  elseif (-not (Test-Path -LiteralPath $adonet.assemblyPath -PathType Leaf)) { $why += 'assemblyPath file not found' }
  if ($adonet.connectionType -notmatch '^[A-Za-z_][A-Za-z0-9_.]{1,200}$') { $why += 'connectionType not set' }
  # The template the target needs: a sandbox server ({alias}) or an embedded sandbox copy ({path}).
  if ($cfg.target.mode -eq 'server') {
    if (-not $adonet.connectionTemplate -or $adonet.connectionTemplate -notmatch '\{alias\}') { $why += 'connectionTemplate must contain {alias}' }
  } else {
    if (-not $adonet.embeddedTemplate -or $adonet.embeddedTemplate -notmatch '\{path\}') { $why += 'embeddedTemplate must contain {path} (embedded target)' }
  }
  if ($adonet.connectionTemplate -and $adonet.connectionTemplate -notmatch '\{alias\}') { $why += 'connectionTemplate must contain {alias}' }
  if ($adonet.embeddedTemplate -and $adonet.embeddedTemplate -notmatch '\{path\}') { $why += 'embeddedTemplate must contain {path}' }
  if ($adonet.connectionTemplate -match '(?i)edari20\d\d|(?<![0-9])16000(?![0-9])') { throw 'edari lab: adonet connectionTemplate names the live server; use {server} {port} {alias}' }
  if ($adonet.embeddedTemplate -match '(?i)edari20\d\d|Edari429|(?<![0-9])16000(?![0-9])') { throw 'edari lab: adonet embeddedTemplate names a live server or folder; use {path}' }
  if (($adonet.connectionTemplate + ';' + $adonet.embeddedTemplate) -match '(?i)(password|pwd)\s*=') { throw 'edari lab: adonet templates must not carry a password' }
  if ($adonet.parameterPrefix -notin @('@', ':', '?')) { $why += 'parameterPrefix must be @, : or ?' }
  if ($adonet.dateParameters -notin @('native', 'text-cast')) { $why += 'dateParameters must be native or text-cast' }
  if ($why.Count -eq 0) { $adonet.ready = $true } else { $adonet.reason = ($why -join '; ') }
  $cfg.adonet = $adonet

  $par = Get-EdariLabProp $j 'parity'
  $queries = @(Get-EdariLabProp $par 'queries' @('items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'invoice_heads_raw', 'invoice_lines_changed', 'invoice_fingerprint', 'ledger_raw', 'lines_watermark'))
  foreach ($q in $queries) { if ([string]$q -notmatch '^[a-z_]{1,40}$') { throw "edari lab: bad parity query name '$q'" } }
  $eps = [double](Get-EdariLabProp $par 'numericEpsilon' 1e-9)
  if (-not ($eps -ge 0 -and $eps -lt 1)) { throw 'edari lab: parity.numericEpsilon must be in [0, 1)' }
  $cfg.parity = @{ queries = @($queries | ForEach-Object { [string]$_ }); keys = (Get-EdariLabProp $par 'keys' $null); numericEpsilon = $eps }

  $biz = Get-EdariLabProp $j 'business'
  $bdate = [string](Get-EdariLabProp $biz 'date' '')
  if ($bdate -notmatch '^\d{4}-\d{2}-\d{2}$') { throw 'edari lab: business.date (YYYY-MM-DD, a day inside the backup) is required' }
  $bf = @{ ameenStock = [string](Get-EdariLabProp $biz 'ameenStock' ''); ameenBalances = [string](Get-EdariLabProp $biz 'ameenBalances' ''); identity = [string](Get-EdariLabProp $biz 'identity' '') }
  $given = @($bf.Values | Where-Object { $_ }).Count
  if ($given -ne 0 -and $given -ne 3) { throw 'edari lab: business.ameenStock, ameenBalances and identity go together (or none)' }
  $cfg.business = @{ date = $bdate; producer = ($given -eq 3); ameenStock = $bf.ameenStock; ameenBalances = $bf.ameenBalances; identity = $bf.identity }
  # Print parity (optional): a PROVEN print mapping file from the device (the repo mapping keeps print = null).
  $pm = [string](Get-EdariLabProp $biz 'printMapping' '')
  $pr = [string](Get-EdariLabProp $biz 'retailSypRateFile' '')
  $pn = [string](Get-EdariLabProp $biz 'noBalanceParties' '')
  if (-not $pm -and ($pr -or $pn)) { throw 'edari lab: business.retailSypRateFile / noBalanceParties need business.printMapping' }
  foreach ($f in @($pm, $pr, $pn)) { if ($f -and -not (Test-Path -LiteralPath $f -PathType Leaf)) { throw "edari lab: business print file not found: $f" } }
  $cfg.business.printMapping = $pm; $cfg.business.retailSypRateFile = $pr; $cfg.business.noBalanceParties = $pn

  $w = Get-EdariLabProp $j 'write'
  $items = @(Get-EdariLabProp $w 'items' @())
  $witems = @()
  foreach ($it in $items) {
    $num = [string](Get-EdariLabProp $it 'num' '')
    $lvl = [int](Get-EdariLabProp $it 'level' 1)
    $delta = [double](Get-EdariLabProp $it 'delta' 0.01)
    if ($num -notmatch '^[0-9A-Za-z_-]{1,20}$') { throw "edari lab: write.items num '$num' invalid" }
    if ($lvl -lt 1 -or $lvl -gt 5) { throw "edari lab: write.items level $lvl invalid" }
    if (-not ($delta -gt 0 -and $delta -le 1)) { throw 'edari lab: write.items delta must be in (0, 1]' }
    $witems += , @{ num = $num; level = $lvl; delta = $delta }
  }
  if ($witems.Count -gt 10) { throw 'edari lab: write.items is limited to 10 lines' }
  $missing = [string](Get-EdariLabProp $w 'missingNum' 'LABMISSING0')
  if ($missing -notmatch '^[0-9A-Za-z_-]{1,20}$') { throw 'edari lab: write.missingNum invalid' }
  $cfg.write = @{ items = $witems; missingNum = $missing }

  $pf = Get-EdariLabProp $j 'performance'
  $cfg.performance = @{ repeats = [int](Get-EdariLabProp $pf 'repeats' 3); sampleMs = [int](Get-EdariLabProp $pf 'sampleMs' 250); maxSlowdown = [double](Get-EdariLabProp $pf 'maxSlowdown' 1.5); profile = [string](Get-EdariLabProp $pf 'profile' 'full') }
  if ($cfg.performance.repeats -lt 1 -or $cfg.performance.repeats -gt 50) { throw 'edari lab: performance.repeats must be 1..50' }
  if ($cfg.performance.sampleMs -lt 50 -or $cfg.performance.sampleMs -gt 5000) { throw 'edari lab: performance.sampleMs must be 50..5000' }

  $sk = Get-EdariLabProp $j 'soak'
  $cfg.soak = @{
    provider = [string](Get-EdariLabProp $sk 'provider' 'adonet')
    durationHours = [double](Get-EdariLabProp $sk 'durationHours' 24)
    intervalSeconds = [int](Get-EdariLabProp $sk 'intervalSeconds' 300)
    progressMinutes = [int](Get-EdariLabProp $sk 'progressMinutes' 15)
    queries = @(@(Get-EdariLabProp $sk 'queries' @('items_raw', 'accounts_raw', 'stock_by_store', 'lines_watermark')) | ForEach-Object { [string]$_ })
    reconnectProbes = [int](Get-EdariLabProp $sk 'reconnectProbes' 5)
    maxMemoryGrowthMB = [double](Get-EdariLabProp $sk 'maxMemoryGrowthMB' 64)
  }
  if ($cfg.soak.provider -notin @('odbc', 'adonet')) { throw 'edari lab: soak.provider must be odbc or adonet' }
  if (-not ($cfg.soak.durationHours -gt 0 -and $cfg.soak.durationHours -le 168)) { throw 'edari lab: soak.durationHours must be in (0, 168]' }
  if ($cfg.soak.intervalSeconds -lt 5 -or $cfg.soak.intervalSeconds -gt 3600) { throw 'edari lab: soak.intervalSeconds must be 5..3600' }
  if ($cfg.soak.progressMinutes -lt 1 -or $cfg.soak.progressMinutes -gt 120) { throw 'edari lab: soak.progressMinutes must be 1..120' }
  if ($cfg.soak.reconnectProbes -lt 0 -or $cfg.soak.reconnectProbes -gt 100) { throw 'edari lab: soak.reconnectProbes must be 0..100' }
  foreach ($q in $cfg.soak.queries) { if ($q -notmatch '^[a-z_]{1,40}$') { throw "edari lab: bad soak query name '$q'" } }

  $cfg.nodePath = [string](Get-EdariLabProp $j 'nodePath' 'node')
  return $cfg
}

# One provider config file per run, in the ozk.edari-connection.v1 shape the connection layer reads.
# The child processes get its path through OZK_EDARI_LAB_CONNECTION_CONFIG; the owner's file is untouched.
function New-EdariLabProviderConfigFile {
  param([Parameter(Mandatory)][hashtable]$Lab, [Parameter(Mandatory)][ValidateSet('odbc', 'adonet')][string]$Provider, [Parameter(Mandatory)][string]$Dir)
  if (-not (Test-EdariLabUnder -Path $Dir -Root $script:EdariLabAllowedOutRoot)) { throw 'edari lab: provider config must be written under the lab output dir' }
  New-Item -ItemType Directory -Path $Dir -Force | Out-Null
  $body = [ordered]@{ schema = 'ozk.edari-connection.v1'; provider = $Provider }
  if ($Provider -eq 'adonet') {
    if (-not $Lab.adonet.ready) { throw ("edari lab: adonet provider not configured: " + $Lab.adonet.reason) }
    $body.adonet = [ordered]@{ assemblyPath = $Lab.adonet.assemblyPath; connectionType = $Lab.adonet.connectionType; connectionTemplate = $Lab.adonet.connectionTemplate; embeddedTemplate = $Lab.adonet.embeddedTemplate; parameterPrefix = $Lab.adonet.parameterPrefix; dateParameters = $Lab.adonet.dateParameters }
  }
  $path = Join-Path $Dir ($Provider + '.edari-connection.json')
  [IO.File]::WriteAllText($path, (ConvertTo-Json -InputObject $body -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
  return $path
}

function Get-EdariLabListenerPid {
  param([Parameter(Mandatory)][int]$Port)
  try {
    $c = @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction Stop)
    if ($c.Count -gt 0) { return [int]$c[0].OwningProcess }
  } catch {}
  return $null
}

# Server mode: something must listen on the sandbox port, and it must NOT be the process that serves the
# live port 16000 (the live server would also answer for edari2026). Checked without opening any connection.
function Assert-EdariLabTargetIsolated {
  param([Parameter(Mandatory)][hashtable]$Lab)
  if ($Lab.target.mode -ne 'server') { return [ordered]@{ mode = 'embedded'; path = $Lab.target.embeddedDataPath } }
  $sandboxPid = Get-EdariLabListenerPid -Port $Lab.target.port
  if ($null -eq $sandboxPid) { throw ("edari lab: nothing listens on sandbox port " + $Lab.target.port + "; starting an isolated NexusDB server is a separate owner-approved step (see README)") }
  $livePid = Get-EdariLabListenerPid -Port $script:EdariLabLivePort
  if ($null -ne $livePid -and $livePid -eq $sandboxPid) { throw ("edari lab: port " + $Lab.target.port + " is served by the live Edari server process (pid $livePid): refused") }
  return [ordered]@{ mode = 'server'; port = $Lab.target.port; alias = $Lab.target.alias; sandboxPid = $sandboxPid; livePid = $livePid }
}

# Windows command-line quoting for ProcessStartInfo.Arguments.
function ConvertTo-EdariLabArg {
  param([AllowEmptyString()][string]$Value)
  if ($Value -match '^[A-Za-z0-9_\-.:\\/,=+@]+$') { return $Value }
  $sb = New-Object System.Text.StringBuilder
  [void]$sb.Append('"')
  $bs = 0
  foreach ($ch in $Value.ToCharArray()) {
    if ($ch -eq '\') { $bs++; continue }
    if ($ch -eq '"') { [void]$sb.Append('\' * ($bs * 2 + 1)); [void]$sb.Append('"'); $bs = 0; continue }
    if ($bs -gt 0) { [void]$sb.Append('\' * $bs); $bs = 0 }
    [void]$sb.Append($ch)
  }
  if ($bs -gt 0) { [void]$sb.Append('\' * ($bs * 2)) }
  [void]$sb.Append('"')
  return $sb.ToString()
}

# Runs one child process (powershell.exe -File ... or node ...) with:
#   * OZK_EDARI_LAB=1 and, for Edari access, OZK_EDARI_LAB_CONNECTION_CONFIG = the provider file of this run;
#   * every secret-looking variable removed (Supabase, Telegram, accounting worker, Ameen SQL, sync password);
#   * its working set and CPU sampled every -SampleMs until it exits (or -TimeoutSeconds, then it is killed).
function Invoke-EdariLabChild {
  param(
    [Parameter(Mandatory)][string]$FilePath,
    [string[]]$ArgumentList = @(),
    [string]$ProviderConfig,
    [int]$SampleMs = 250,
    [int]$TimeoutSeconds = 14400
  )
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $FilePath
  $psi.Arguments = (@($ArgumentList | ForEach-Object { ConvertTo-EdariLabArg ([string]$_) }) -join ' ')
  $psi.UseShellExecute = $false
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  $psi.WorkingDirectory = $script:EdariLabRepoRoot
  $psi.StandardOutputEncoding = [Text.Encoding]::UTF8
  $psi.StandardErrorEncoding = [Text.Encoding]::UTF8
  foreach ($name in @($psi.EnvironmentVariables.Keys)) {
    if ([string]$name -match $script:EdariLabScrubPattern -or [string]$name -notmatch $script:EdariLabChildEnvAllow) { $psi.EnvironmentVariables.Remove([string]$name) }
  }
  $psi.EnvironmentVariables['OZK_EDARI_LAB'] = '1'
  if ($ProviderConfig) { $psi.EnvironmentVariables['OZK_EDARI_LAB_CONNECTION_CONFIG'] = $ProviderConfig }
  elseif ($psi.EnvironmentVariables.ContainsKey('OZK_EDARI_LAB_CONNECTION_CONFIG')) { $psi.EnvironmentVariables.Remove('OZK_EDARI_LAB_CONNECTION_CONFIG') }

  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = [Diagnostics.Process]::Start($psi)
  $outTask = $p.StandardOutput.ReadToEndAsync()
  $errTask = $p.StandardError.ReadToEndAsync()
  $peak = 0L; $cpu = $null; $timedOut = $false
  $samples = New-Object System.Collections.Generic.List[object]
  while (-not $p.WaitForExit($SampleMs)) {
    try {
      $p.Refresh()
      $ws = [long]$p.WorkingSet64
      $pk = [long]$p.PeakWorkingSet64
      if ($pk -gt $peak) { $peak = $pk }
      if ($ws -gt $peak) { $peak = $ws }
      $cpu = $p.TotalProcessorTime.TotalMilliseconds
      $samples.Add([ordered]@{ ms = $sw.ElapsedMilliseconds; wsMB = [math]::Round($ws / 1MB, 1); cpuMs = [math]::Round($cpu) })
    } catch {}
    if ($sw.Elapsed.TotalSeconds -gt $TimeoutSeconds) {
      $timedOut = $true
      try { $p.Kill() } catch {}
      break
    }
  }
  $p.WaitForExit()
  try { $cpu = $p.TotalProcessorTime.TotalMilliseconds } catch {}
  $stdout = $outTask.Result
  $stderr = $errTask.Result
  $code = $p.ExitCode
  $p.Dispose()
  # Keep the result small: at most 400 samples (evenly thinned).
  $kept = @()
  if ($samples.Count -gt 0) {
    $step = [math]::Max(1, [math]::Ceiling($samples.Count / 400))
    for ($i = 0; $i -lt $samples.Count; $i += $step) { $kept += , $samples[$i] }
  }
  return [ordered]@{
    exitCode = $(if ($timedOut) { -1 } else { $code }); timedOut = $timedOut; wallMs = $sw.ElapsedMilliseconds
    peakWorkingSetMB = [math]::Round($peak / 1MB, 1); cpuMs = $(if ($null -ne $cpu) { [math]::Round($cpu) } else { $null })
    stdout = $stdout; stderr = $stderr; samples = $kept
  }
}

function Invoke-EdariLabPowerShell {
  param([Parameter(Mandatory)][string]$Script, [string[]]$ArgumentList = @(), [string]$ProviderConfig, [int]$SampleMs = 250, [int]$TimeoutSeconds = 14400)
  $exe = Join-Path $PSHOME 'powershell.exe'
  $all = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', $Script) + @($ArgumentList)
  return Invoke-EdariLabChild -FilePath $exe -ArgumentList $all -ProviderConfig $ProviderConfig -SampleMs $SampleMs -TimeoutSeconds $TimeoutSeconds
}

function Get-EdariLabLastLine {
  param([AllowEmptyString()][string]$Text)
  $lines = @(([string]$Text) -split "`r?`n" | Where-Object { $_.Trim() -ne '' })
  if ($lines.Count -eq 0) { return '' }
  return $lines[$lines.Count - 1].Trim()
}

# JSON array text -> its elements. PS 5.1 ConvertFrom-Json emits a JSON array as ONE pipeline object, so
# @(ConvertFrom-Json '[]') has Count 1 (an empty array inside); enumerating it gives the real elements.
function ConvertFrom-EdariLabJsonArray {
  param([AllowEmptyString()][string]$Text)
  $j = ConvertFrom-Json $Text
  return @($j | ForEach-Object { $_ })
}

function Write-EdariLabJson {
  param([Parameter(Mandatory)][string]$Path, [Parameter(Mandatory)]$Object)
  $dir = Split-Path -Parent $Path
  if ($dir) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  $tmp = $Path + '.tmp'
  [IO.File]::WriteAllText($tmp, (ConvertTo-Json -InputObject $Object -Depth 12), (New-Object System.Text.UTF8Encoding($false)))
  # PS 5.1 turns $null into '' for a string argument, and File.Replace('') throws 'path is not of a legal form':
  # [NullString]::Value passes a real null (no backup file).
  if (Test-Path -LiteralPath $Path) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) } else { [IO.File]::Move($tmp, $Path) }
}

# Backup manifest (schema ozk.edari-backup-manifest.v1): { "files": [ { "path": "File13n.nx1", "sha256": "...", "bytes": 123 } ] }
# Every file listed must match, and the backup folder must hold no file outside the list.
function Test-EdariLabBackupManifest {
  param([Parameter(Mandatory)][string]$BackupPath, [Parameter(Mandatory)][string]$ManifestPath)
  $problems = @()
  $m = [IO.File]::ReadAllText($ManifestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ([string](Get-EdariLabProp $m 'schema') -ne 'ozk.edari-backup-manifest.v1') { return [ordered]@{ ok = $false; problems = @('manifest schema must be ozk.edari-backup-manifest.v1'); files = @() } }
  $files = @(Get-EdariLabProp $m 'files' @())
  if ($files.Count -eq 0) { $problems += 'manifest lists no files' }
  # Relative names on both sides (8.3 short names or a trailing slash must not hide or invent a file).
  $root = (Get-Item -LiteralPath $BackupPath).FullName.TrimEnd('\')
  $listed = @{}
  $checked = @()
  foreach ($f in $files) {
    $rel = [string](Get-EdariLabProp $f 'path' '')
    $want = ([string](Get-EdariLabProp $f 'sha256' '')).ToUpperInvariant()
    if (-not $rel -or $rel -match '(^|[\\/])\.\.([\\/]|$)' -or [IO.Path]::IsPathRooted($rel)) { $problems += "bad manifest path '$rel'"; continue }
    if ($want -notmatch '^[0-9A-F]{64}$') { $problems += "bad sha256 for $rel"; continue }
    $listed[$rel.Replace('/', '\').ToLowerInvariant()] = $true
    $full = Join-Path $root $rel
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { $problems += "missing: $rel"; continue }
    $got = (Get-FileHash -LiteralPath $full -Algorithm SHA256).Hash.ToUpperInvariant()
    $bytes = (Get-Item -LiteralPath $full).Length
    $wantBytes = Get-EdariLabProp $f 'bytes' $null
    if ($got -ne $want) { $problems += "sha256 mismatch: $rel" }
    if ($null -ne $wantBytes -and [long]$wantBytes -ne [long]$bytes) { $problems += "size mismatch: $rel" }
    $checked += , [ordered]@{ path = $rel; bytes = $bytes; sha256 = $got }
  }
  foreach ($f in @(Get-ChildItem -LiteralPath $root -Recurse -File -Force)) {
    $relFound = $f.FullName.Substring($root.Length + 1)
    if (-not $listed.ContainsKey($relFound.ToLowerInvariant())) { $problems += ("not in manifest: " + $relFound) }
  }
  return [ordered]@{ ok = ($problems.Count -eq 0); problems = $problems; files = $checked }
}
