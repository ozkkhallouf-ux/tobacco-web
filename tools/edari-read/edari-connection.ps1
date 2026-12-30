# Edari connection layer: the ONE place that knows which database driver talks to the NexusDB server.
# (ASCII only: Windows PowerShell 5.1.) Dot-source it; edari-read-lib.ps1 already does.
#
# Why: every Edari reader/writer (snapshot, price writer, full sync) used System.Data.Odbc with the
# Devart driver directly. To be able to move to another licensed driver (for example the official
# NexusDB ADO.NET provider) without touching each tool, the tools now ask this file for:
#   New-EdariConnString   -> connection string for the live server alias or a sandbox
#   New-EdariDbConnection -> an opened System.Data.Common.DbConnection
#   Add-EdariDbParameter  -> one positional parameter value ('?' in the SQL, in order)
#
# Provider selection (default = odbc, exactly the behaviour before this file existed):
#   C:\ProgramData\OZK-TOBACCO\edari-connection.json   (optional, written only by the owner)
#   { "schema": "ozk.edari-connection.v1", "provider": "odbc" | "adonet",
#     "adonet": { "assemblyPath": "...\\X.dll", "connectionType": "Namespace.TypeName",
#                 "connectionTemplate": "... {server} {port} {alias} ...",
#                 "embeddedTemplate": "... {path} ...",            (optional: sandbox copies only)
#                 "parameterPrefix": ":",
#                 "dateParameters": "native" | "text-cast" } }     (optional, default native)
# "adonet" stays refused until assemblyPath exists and connectionType is set: nothing is guessed.
# Proven on the sandbox with the official NexusDB ADO.NET provider build 334 (2026-12-07): '@p0' is not
# resolved (':' or '?' work), DateTime parameters fail unless sent as text inside CAST(... AS TIMESTAMP)
# ("text-cast"), and a failed load/open may print the whole process environment in its message, so every
# provider error is cut and scrubbed (Protect-EdariErrorText) before it can reach a log.
# The safety rules of the callers are unchanged: loopback server only, alias names only, no
# embedded mode on live files, read-only SELECT guard in edari-read-lib.ps1.

Set-StrictMode -Version 2.0

$script:EdariConnectionConfigPath = 'C:\ProgramData\OZK-TOBACCO\edari-connection.json'
$script:EdariConnectionConfig = $null

# ---- driver lab isolation (tools/edari-lab) ------------------------------------------------------
# OZK_EDARI_LAB=1 is set ONLY by the lab runner (tools/edari-lab/Invoke-EdariLab.ps1) for itself and its
# child processes. Under it every connection string built here is limited to an isolated sandbox:
#   * never port 16000 (the live Edari server) and never the live alias edari2026;
#   * server aliases must match ^ozk_sandbox_[a-z0-9_]{1,40}$ ;
#   * embedded data paths must be sandbox copies under C:\OZK-MIG\...\sandbox... ;
#   * OZK_EDARI_LAB_CONNECTION_CONFIG (or Use-EdariConnectionConfig -ConfigPath) selects the provider
#     config of this run, so the owner's C:\ProgramData file is never read nor changed by the lab.
# Without OZK_EDARI_LAB the behaviour is exactly the one before this block (the guard returns at once).
function Test-EdariLabMode { return ([string]$env:OZK_EDARI_LAB -eq '1') }

function Assert-EdariLabTarget {
  param([int]$Port = 0, [string]$Alias, [string]$DataPath, [string]$ConnectionString)
  if (-not (Test-EdariLabMode)) { return }
  if ($DataPath) {
    $full = [IO.Path]::GetFullPath($DataPath).TrimEnd('\')
    if ($full -notmatch '^(?i)C:\\OZK-MIG\\' -or $full -notmatch '(?i)\\sandbox') { throw "edari lab: data path must be a sandbox copy under C:\OZK-MIG (got $full)" }
    if ($full -match '(?i)\\Edari429(\\|$)|\\idari|edari20\d\d') { throw 'edari lab: live Edari folders (and any path naming a live company year) are refused' }
  }
  if ($Port -eq 16000) { throw 'edari lab: port 16000 (live Edari server) is refused' }
  if ($Alias) {
    if ($Alias -match '(?i)^edari20\d\d$') { throw "edari lab: live alias $Alias is refused" }
    if ($Alias -cnotmatch '^ozk_sandbox_[a-z0-9_]{1,40}$') { throw "edari lab: alias must match ozk_sandbox_* (got '$Alias')" }
  }
  if ($ConnectionString) {
    if ($ConnectionString -match '(?i)edari20\d\d') { throw 'edari lab: connection string names the live alias' }
    if ($ConnectionString -match '(?<![0-9])16000(?![0-9])') { throw 'edari lab: connection string names port 16000' }
  }
}

if ((Test-EdariLabMode) -and $env:OZK_EDARI_LAB_CONNECTION_CONFIG) {
  $script:EdariConnectionConfigPath = [string]$env:OZK_EDARI_LAB_CONNECTION_CONFIG
}

# Lab only: choose the provider config file for this process (odbc or adonet per run).
function Use-EdariConnectionConfig {
  param([Parameter(Mandatory)][string]$ConfigPath)
  if (-not (Test-EdariLabMode)) { throw 'edari connection: -ConfigPath override is only allowed under OZK_EDARI_LAB=1' }
  if (-not (Test-Path -LiteralPath $ConfigPath -PathType Leaf)) { throw "edari connection: lab config not found: $ConfigPath" }
  $script:EdariConnectionConfigPath = $ConfigPath
  $script:EdariConnectionConfig = $null
  return (Get-EdariConnectionConfig)
}

function Get-EdariConnectionConfig {
  param([string]$Path = $script:EdariConnectionConfigPath)
  if ((Test-EdariLabMode) -and $Path -eq 'C:\ProgramData\OZK-TOBACCO\edari-connection.json') { throw 'edari lab: the owner connection config is never used by the lab; set OZK_EDARI_LAB_CONNECTION_CONFIG' }
  if ($null -ne $script:EdariConnectionConfig -and $script:EdariConnectionConfig.path -eq $Path) { return $script:EdariConnectionConfig }
  $cfg = @{ path = $Path; provider = 'odbc'; odbcDriver = 'Devart ODBC Driver for NexusDB'; adonet = $null }
  if ($Path -and (Test-Path -LiteralPath $Path -PathType Leaf)) {
    $j = [IO.File]::ReadAllText($Path) | ConvertFrom-Json
    if ([string]$j.schema -ne 'ozk.edari-connection.v1') { throw 'edari connection: unknown config schema' }
    $p = [string]$j.provider
    if ($p -notin @('odbc', 'adonet')) { throw "edari connection: unknown provider '$p'" }
    $cfg.provider = $p
    if ($p -eq 'adonet') {
      $a = $j.adonet
      if ($null -eq $a) { throw 'edari connection: adonet section missing' }
      $asm = [string]$a.assemblyPath
      $type = [string]$a.connectionType
      $tpl = [string]$a.connectionTemplate
      $etpl = $(if ($a.PSObject.Properties['embeddedTemplate']) { [string]$a.embeddedTemplate } else { '' })
      $prefix = [string]$a.parameterPrefix
      $dates = $(if ($a.PSObject.Properties['dateParameters'] -and $a.dateParameters) { [string]$a.dateParameters } else { 'native' })
      if (-not $asm -or -not (Test-Path -LiteralPath $asm -PathType Leaf)) { throw 'edari connection: adonet assemblyPath missing' }
      if ($type -notmatch '^[A-Za-z_][A-Za-z0-9_.]{1,200}$') { throw 'edari connection: adonet connectionType invalid' }
      if (-not $tpl -and -not $etpl) { throw 'edari connection: adonet needs connectionTemplate ({alias}) or embeddedTemplate ({path})' }
      if ($tpl -and $tpl -notmatch '\{alias\}') { throw 'edari connection: adonet connectionTemplate must contain {alias}' }
      if ($etpl -and $etpl -notmatch '\{path\}') { throw 'edari connection: adonet embeddedTemplate must contain {path}' }
      if ($prefix -notin @('@', ':', '?')) { throw 'edari connection: adonet parameterPrefix must be @, : or ?' }
      if ($dates -notin @('native', 'text-cast')) { throw 'edari connection: adonet dateParameters must be native or text-cast' }
      $cfg.adonet = @{ assemblyPath = $asm; connectionType = $type; connectionTemplate = $tpl; embeddedTemplate = $etpl; parameterPrefix = $prefix; dateParameters = $dates }
    }
  }
  $script:EdariConnectionConfig = $cfg
  return $cfg
}

# Company years and their status are read in one place.
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')

# Live company aliases on the live server port 16000. A training company (owner 2026-12-07: staff train on a
# separate copy, e.g. alias edari_train) must never be read or written by these tools, so nothing typed during
# training reaches the site, Telegram, Supabase, printing or the archive. Any alias or data path naming "train"
# is refused everywhere, and on port 16000 only the active year and closed years (reprint) are accepted. Adding a
# company or activating one is a reviewed change of that file.
$script:EdariYears = @(Get-EdariFiscalYears)
$script:EdariLiveAliases = @($script:EdariYears | Where-Object { $_.status -in @('active', 'closed') } | ForEach-Object { $_.alias })
# Company still being built: readable ONLY by a caller that asks for its cards (-CardsRead: the 'cards' snapshot
# profile = items, item groups, accounts, warehouses; for the owner's year-linking page). Every other tool, and
# every write, still refuses it.
$script:EdariFoundingAliases = @($script:EdariYears | Where-Object { $_.status -eq 'founding' } | ForEach-Object { $_.alias })

function Assert-EdariNotTraining {
  param([int]$Port = 0, [string]$Alias, [string]$DataPath, [switch]$CardsRead)
  if ($Alias -match '(?i)train' -or $DataPath -match '(?i)train') {
    throw 'edari connection: training company refused (training data never reaches the site, Telegram or Supabase)'
  }
  if ($CardsRead -and $Alias -in $script:EdariFoundingAliases) { return }
  if ($Port -eq 16000 -and $Alias -and $Alias -notin $script:EdariLiveAliases) {
    throw "edari connection: alias '$Alias' is not a live company alias on port 16000 (allowed: $($script:EdariLiveAliases -join ', '))"
  }
}

# Price writes: only the active company year (edari-fiscal-year.ps1): the same item id and
# code can be another item in another year, so a plan built for one year must never reach another one.
function Assert-EdariActiveYear {
  param([Parameter(Mandatory)][string]$Alias)
  $active = Get-EdariActiveAlias
  if (-not $active -or $Alias -ne $active) { throw "edari write: '$Alias' is not the active company year ('$active')" }
}

# Live server alias (loopback only) or a sandbox. -DataPath = embedded mode, allowed ONLY for
# sandbox copies (callers enforce the C:\OZK-MIG\...\sandbox rule before calling).
function New-EdariConnString {
  param(
    [string]$ServerHost = '127.0.0.1',
    [int]$Port = 16000,
    [string]$Alias,
    [string]$DataPath,
    [switch]$CardsRead
  )
  $cfg = Get-EdariConnectionConfig
  if ($DataPath) {
    Assert-EdariLabTarget -DataPath $DataPath
    Assert-EdariNotTraining -DataPath $DataPath
    if ($Alias) { throw 'edari connection: use either -Alias or -DataPath' }
    if ($cfg.provider -eq 'odbc') { return "DRIVER={$($cfg.odbcDriver)};Database=$DataPath" }
    if (-not $cfg.adonet.embeddedTemplate) { throw 'edari connection: adonet embeddedTemplate ({path}) is not configured' }
    if ($DataPath -match '[;"]') { throw 'edari connection: data path must not contain ; or quotes' }
    return $cfg.adonet.embeddedTemplate.Replace('{path}', $DataPath)
  }
  if ($ServerHost -notin @('127.0.0.1', 'localhost')) { throw 'edari connection: server must be loopback' }
  if ($Port -lt 1 -or $Port -gt 65535) { throw 'edari connection: bad port' }
  if ($Alias -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'edari connection: alias must be a server alias name, not a path' }
  Assert-EdariLabTarget -Port $Port -Alias $Alias
  Assert-EdariNotTraining -Port $Port -Alias $Alias -CardsRead:$CardsRead
  if ($cfg.provider -eq 'odbc') { return "DRIVER={$($cfg.odbcDriver)};Server=$ServerHost;Port=$Port;Database=$Alias" }
  if (-not $cfg.adonet.connectionTemplate) { throw 'edari connection: adonet connectionTemplate ({alias}) is not configured' }
  return $cfg.adonet.connectionTemplate.Replace('{server}', $ServerHost).Replace('{port}', [string]$Port).Replace('{alias}', $Alias)
}

# Provider messages can carry far more than the error: the NexusDB ADO.NET provider was seen printing the
# whole process environment (tokens, passwords) when a native library was missing. Every provider error
# text passes here before it is rethrown: values of credential-like environment variables are masked,
# NAME=value pairs of such names too, and the text is cut to its first lines.
function Protect-EdariErrorText {
  param([AllowNull()][AllowEmptyString()][string]$Text, [int]$MaxChars = 400)
  if (-not $Text) { return '' }
  $t = [string]$Text
  $secretName = '(?i)(TOKEN|SECRET|PASSWORD|PASSWD|PWD|_KEY|KEY_|APIKEY|API_KEY|CREDENTIAL|CONNECTION_STRING|CONNSTR|AUTH|SUPABASE|TELEGRAM|AMEEN|TOBACCO_SYNC|SLACK|GITHUB|ANTHROPIC|OPENAI)'
  foreach ($e in @(Get-ChildItem Env: -ErrorAction SilentlyContinue)) {
    $v = [string]$e.Value
    if ($v.Length -ge 6 -and [string]$e.Name -match $secretName) { $t = $t.Replace($v, '***') }
  }
  $t = [regex]::Replace($t, '(?im)\b([A-Z0-9_]*' + '(TOKEN|SECRET|PASSWORD|PASSWD|PWD|KEY|CREDENTIAL|AUTH)[A-Z0-9_]*)\s*=\s*[^;\r\n]*', '$1=***')
  $lines = @($t -split "`r?`n" | Where-Object { $_.Trim() -ne '' } | Select-Object -First 3)
  $t = ($lines -join ' | ')
  if ($t.Length -gt $MaxChars) { $t = $t.Substring(0, $MaxChars) + ' ...(cut)' }
  return $t
}

# Command timeouts are given in seconds everywhere in the tools. The official NexusDB ADO.NET provider
# (build 334, proven on the sandbox 2026-12-07) reads CommandTimeout as SECONDS for 1..30 but as
# MILLISECONDS from 31 up (0 = no limit): a 60 became 60 ms and every long scan of file14n died after
# ~19,684 rows with $3C65 "could not be completed in the allotted time". The ADO.NET value is therefore
# always passed in milliseconds (>= 1000, never in the ambiguous 1..30 band); ODBC keeps seconds.
function Set-EdariCommandTimeout {
  param([Parameter(Mandatory)][System.Data.Common.DbCommand]$Command, [Parameter(Mandatory)][int]$Seconds)
  if ($Seconds -lt 0 -or $Seconds -gt 86400) { throw "edari connection: command timeout out of range (0..86400 s): $Seconds" }
  if ($Command -is [System.Data.Odbc.OdbcCommand]) { $Command.CommandTimeout = $Seconds; return }
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'adonet') { $Command.CommandTimeout = $Seconds * 1000 } else { $Command.CommandTimeout = $Seconds }
}

# The provider's native transport (AdoServerConnectorV4_64.dll) is found by Windows through the DLL search order,
# not through assemblyPath: without its folder on PATH every open fails with "AdoServerConnectorV4_64.dll not found"
# (seen live on OZK2026 2026-12-30). The two DLLs live side by side; their folder is put first on the PATH of THIS
# process only. System32 and the machine PATH stay untouched, so the Edari server never sees the DLL.
function Add-EdariProviderSearchPath {
  param([Parameter(Mandatory)][string]$AssemblyPath)
  $dir = [IO.Path]::GetDirectoryName([IO.Path]::GetFullPath($AssemblyPath))
  $first = @(([string]$env:PATH) -split ';')[0].TrimEnd('\')
  if ($first -ne $dir) { $env:PATH = $dir + ';' + [string]$env:PATH }
}

function New-EdariDbConnection {
  param([Parameter(Mandatory)][string]$ConnectionString, [int]$TimeoutSeconds = 15, [switch]$NoOpen)
  $cfg = Get-EdariConnectionConfig
  Assert-EdariLabTarget -ConnectionString $ConnectionString
  if ($cfg.provider -eq 'odbc') {
    $c = New-Object System.Data.Odbc.OdbcConnection($ConnectionString)
    $c.ConnectionTimeout = $TimeoutSeconds
  } else {
    Add-EdariProviderSearchPath -AssemblyPath $cfg.adonet.assemblyPath
    $t = $cfg.adonet.connectionType -as [type]
    if (-not $t) {
      try { [void][Reflection.Assembly]::LoadFrom($cfg.adonet.assemblyPath) }
      catch { throw ('edari connection: adonet assembly did not load: ' + (Protect-EdariErrorText $_.Exception.Message)) }
      $t = $cfg.adonet.connectionType -as [type]
    }
    if (-not $t) { throw 'edari connection: adonet connection type not found in the assembly' }
    try { $c = [Activator]::CreateInstance($t) }
    catch { throw ('edari connection: adonet connection could not be created: ' + (Protect-EdariErrorText $_.Exception.Message)) }
    if (-not ($c -is [System.Data.Common.DbConnection])) { throw 'edari connection: adonet type is not a DbConnection' }
    $c.ConnectionString = $ConnectionString
  }
  if (-not $NoOpen) {
    try { $c.Open() }
    catch {
      $msg = Protect-EdariErrorText $_.Exception.Message
      try { $c.Dispose() } catch {}
      throw ('edari connection: open failed: ' + $msg)
    }
  }
  return $c
}

# Positional '?' parameters. ODBC binds by position; an ADO.NET provider that needs named
# parameters gets '?' rewritten by Convert-EdariSqlParameters before execution.
function Add-EdariDbParameter {
  param([Parameter(Mandatory)][System.Data.Common.DbCommand]$Command, [AllowNull()]$Value)
  $p = $Command.CreateParameter()
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'odbc') { $p.ParameterName = '?' } else { $p.ParameterName = 'p' + $Command.Parameters.Count }
  if ($null -eq $Value) { $p.Value = [DBNull]::Value }
  elseif ($Value -is [datetime] -and $cfg.provider -eq 'adonet' -and $cfg.adonet.dateParameters -eq 'text-cast') {
    # Paired with CAST(<mark> AS TIMESTAMP) written by Convert-EdariSqlParameters -Parameters.
    $p.Value = ([datetime]$Value).ToString('yyyy-MM-dd HH:mm:ss', [Globalization.CultureInfo]::InvariantCulture)
  }
  else { $p.Value = $Value }
  [void]$Command.Parameters.Add($p)
}

# ODBC: SQL unchanged. ADO.NET with named parameters: the n-th '?' outside string literals becomes
# <prefix>p<n>. Literal-aware so a '?' inside quotes is never touched. With dateParameters=text-cast,
# a mark whose value (-Parameters, same order) is a DateTime becomes CAST(<mark> AS TIMESTAMP) and
# Add-EdariDbParameter sends that value as 'yyyy-MM-dd HH:mm:ss' text.
function Convert-EdariSqlParameters {
  param([Parameter(Mandatory)][string]$Sql, [object[]]$Parameters = @())
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'odbc') { return $Sql }
  $castDates = ($cfg.adonet.dateParameters -eq 'text-cast')
  if ($cfg.adonet.parameterPrefix -eq '?' -and -not $castDates) { return $Sql }
  $prefix = $cfg.adonet.parameterPrefix
  $sb = New-Object System.Text.StringBuilder
  $n = 0; $inQuote = $false
  foreach ($ch in $Sql.ToCharArray()) {
    if ($ch -eq "'") { $inQuote = -not $inQuote; [void]$sb.Append($ch); continue }
    if ($ch -eq '?' -and -not $inQuote) {
      $mark = $(if ($prefix -eq '?') { '?' } else { $prefix + 'p' + $n })
      if ($castDates -and $n -lt $Parameters.Count -and $Parameters[$n] -is [datetime]) { $mark = 'CAST(' + $mark + ' AS TIMESTAMP)' }
      [void]$sb.Append($mark); $n++; continue
    }
    [void]$sb.Append($ch)
  }
  return $sb.ToString()
}
