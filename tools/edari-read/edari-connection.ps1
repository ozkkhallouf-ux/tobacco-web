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
#                 "parameterPrefix": "@" } }
# "adonet" stays refused until assemblyPath exists and connectionType is set: nothing is guessed.
# The safety rules of the callers are unchanged: loopback server only, alias names only, no
# embedded mode on live files, read-only SELECT guard in edari-read-lib.ps1.

Set-StrictMode -Version 2.0

$script:EdariConnectionConfigPath = 'C:\ProgramData\OZK-TOBACCO\edari-connection.json'
$script:EdariConnectionConfig = $null

function Get-EdariConnectionConfig {
  param([string]$Path = $script:EdariConnectionConfigPath)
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
      $prefix = [string]$a.parameterPrefix
      if (-not $asm -or -not (Test-Path -LiteralPath $asm -PathType Leaf)) { throw 'edari connection: adonet assemblyPath missing' }
      if ($type -notmatch '^[A-Za-z_][A-Za-z0-9_.]{1,200}$') { throw 'edari connection: adonet connectionType invalid' }
      if (-not $tpl -or $tpl -notmatch '\{alias\}') { throw 'edari connection: adonet connectionTemplate must contain {alias}' }
      if ($prefix -notin @('@', ':', '?')) { throw 'edari connection: adonet parameterPrefix must be @, : or ?' }
      $cfg.adonet = @{ assemblyPath = $asm; connectionType = $type; connectionTemplate = $tpl; parameterPrefix = $prefix }
    }
  }
  $script:EdariConnectionConfig = $cfg
  return $cfg
}

# Live server alias (loopback only) or a sandbox. -DataPath = embedded mode, allowed ONLY for
# sandbox copies (callers enforce the C:\OZK-MIG\...\sandbox rule before calling).
function New-EdariConnString {
  param(
    [string]$ServerHost = '127.0.0.1',
    [int]$Port = 16000,
    [string]$Alias,
    [string]$DataPath
  )
  $cfg = Get-EdariConnectionConfig
  if ($DataPath) {
    if ($Alias) { throw 'edari connection: use either -Alias or -DataPath' }
    if ($cfg.provider -ne 'odbc') { throw 'edari connection: embedded sandbox mode is only supported by the odbc provider' }
    return "DRIVER={$($cfg.odbcDriver)};Database=$DataPath"
  }
  if ($ServerHost -notin @('127.0.0.1', 'localhost')) { throw 'edari connection: server must be loopback' }
  if ($Port -lt 1 -or $Port -gt 65535) { throw 'edari connection: bad port' }
  if ($Alias -notmatch '^[A-Za-z0-9_-]{1,64}$') { throw 'edari connection: alias must be a server alias name, not a path' }
  if ($cfg.provider -eq 'odbc') { return "DRIVER={$($cfg.odbcDriver)};Server=$ServerHost;Port=$Port;Database=$Alias" }
  return $cfg.adonet.connectionTemplate.Replace('{server}', $ServerHost).Replace('{port}', [string]$Port).Replace('{alias}', $Alias)
}

function New-EdariDbConnection {
  param([Parameter(Mandatory)][string]$ConnectionString, [int]$TimeoutSeconds = 15, [switch]$NoOpen)
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'odbc') {
    $c = New-Object System.Data.Odbc.OdbcConnection($ConnectionString)
    $c.ConnectionTimeout = $TimeoutSeconds
  } else {
    $t = $cfg.adonet.connectionType -as [type]
    if (-not $t) {
      [void][Reflection.Assembly]::LoadFrom($cfg.adonet.assemblyPath)
      $t = $cfg.adonet.connectionType -as [type]
    }
    if (-not $t) { throw 'edari connection: adonet connection type not found in the assembly' }
    $c = [Activator]::CreateInstance($t)
    if (-not ($c -is [System.Data.Common.DbConnection])) { throw 'edari connection: adonet type is not a DbConnection' }
    $c.ConnectionString = $ConnectionString
  }
  if (-not $NoOpen) { $c.Open() }
  return $c
}

# Positional '?' parameters. ODBC binds by position; an ADO.NET provider that needs named
# parameters gets '?' rewritten by Convert-EdariSqlParameters before execution.
function Add-EdariDbParameter {
  param([Parameter(Mandatory)][System.Data.Common.DbCommand]$Command, [AllowNull()]$Value)
  $p = $Command.CreateParameter()
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'odbc') { $p.ParameterName = '?' } else { $p.ParameterName = 'p' + $Command.Parameters.Count }
  if ($null -eq $Value) { $p.Value = [DBNull]::Value } else { $p.Value = $Value }
  [void]$Command.Parameters.Add($p)
}

# ODBC: SQL unchanged. ADO.NET with named parameters: the n-th '?' outside string literals becomes
# <prefix>p<n>. Literal-aware so a '?' inside quotes is never touched.
function Convert-EdariSqlParameters {
  param([Parameter(Mandatory)][string]$Sql)
  $cfg = Get-EdariConnectionConfig
  if ($cfg.provider -eq 'odbc' -or $cfg.adonet.parameterPrefix -eq '?') { return $Sql }
  $prefix = $cfg.adonet.parameterPrefix
  $sb = New-Object System.Text.StringBuilder
  $n = 0; $inQuote = $false
  foreach ($ch in $Sql.ToCharArray()) {
    if ($ch -eq "'") { $inQuote = -not $inQuote; [void]$sb.Append($ch); continue }
    if ($ch -eq '?' -and -not $inQuote) { [void]$sb.Append($prefix + 'p' + $n); $n++; continue }
    [void]$sb.Append($ch)
  }
  return $sb.ToString()
}
