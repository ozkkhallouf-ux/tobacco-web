# Edari (NexusDB 4.75) read-only access over the server's TCP port, via the Devart ODBC driver.
#
# Safety model (proven on OZK2026, phases J/K/L, 2026-12-02):
#  * Always through the NexusDB server (127.0.0.1:16000). Embedded mode is FORBIDDEN on live
#    files: it rewrites .nx1 files even for a SELECT.
#  * No DatabaseReadOnly option: that flag itself makes every table fail with
#    "Unable to open table". Read-only is enforced per command instead: one SELECT, nothing else.
#  * No credentials: the server alias is opened without a login. Nothing secret is read here.
#  * No transactions are ever started.
# The word list must stay identical to the JS guard (adapters/edari-odbc/sql-guard.js)
# (a unit test compares them).

Set-StrictMode -Version 2.0

# The driver itself (ODBC today) is chosen in one place: edari-connection.ps1.
. (Join-Path $PSScriptRoot 'edari-connection.ps1')

$EdariForbiddenWords = @(
  'insert', 'update', 'delete', 'merge', 'upsert', 'replace', 'create', 'alter', 'drop', 'truncate',
  'rename', 'restructure', 'pack', 'reindex', 'grant', 'revoke', 'exec', 'execute', 'call', 'into',
  'commit', 'rollback', 'savepoint', 'start', 'begin', 'transaction', 'lock', 'set', 'declare',
  'import', 'export', 'backup', 'restore', 'attach', 'detach', 'password'
)

function Remove-EdariSqlLiterals {
  param([Parameter(Mandatory)][string]$Sql)
  $sb = New-Object System.Text.StringBuilder
  $i = 0
  while ($i -lt $Sql.Length) {
    $ch = $Sql[$i]
    if ($ch -eq "'" -or $ch -eq '"' -or $ch -eq '[') {
      $close = if ($ch -eq '[') { ']' } else { $ch }
      $j = $i + 1
      while ($true) {
        if ($j -ge $Sql.Length) { throw "sql guard: unterminated quote" }
        if ($Sql[$j] -eq $close) {
          if ($close -ne ']' -and ($j + 1) -lt $Sql.Length -and $Sql[$j + 1] -eq $close) { $j += 2; continue }
          break
        }
        $j++
      }
      if ($ch -eq "'") { [void]$sb.Append(" '' ") } else { [void]$sb.Append(' _ident_ ') }
      $i = $j + 1
      continue
    }
    [void]$sb.Append($ch)
    $i++
  }
  return $sb.ToString()
}

function Assert-EdariReadOnlySelect {
  param([Parameter(Mandatory)][AllowEmptyString()][string]$Sql)
  if ([string]::IsNullOrWhiteSpace($Sql)) { throw "sql guard: empty" }
  if ($Sql.Length -gt 20000) { throw "sql guard: too long" }
  $body = Remove-EdariSqlLiterals -Sql $Sql
  if ($body -match '--|/\*|\*/|#') { throw "sql guard: comments are not allowed" }
  if ($body.Contains(';')) { throw "sql guard: multiple statements are not allowed" }
  if ($body -notmatch '^\s*select\b') { throw "sql guard: must start with SELECT" }
  foreach ($m in [regex]::Matches($body.ToLowerInvariant(), '[a-z_][a-z0-9_]*')) {
    if ($EdariForbiddenWords -contains $m.Value) { throw ("sql guard: forbidden word: " + $m.Value) }
  }
}

# Builds the only connection string this lib accepts: loopback server, numeric port, alias name.
# A file path (embedded mode) or any extra option is refused by construction.
function New-EdariConnectionString {
  param(
    [string]$Driver = 'Devart ODBC Driver for NexusDB',
    [string]$ServerHost = '127.0.0.1',
    [int]$Port = 16000,
    [Parameter(Mandatory)][string]$Alias,
    [switch]$CardsRead
  )
  if ($ServerHost -notin @('127.0.0.1', 'localhost')) { throw "edari read: server must be loopback" }
  if ($Port -lt 1 -or $Port -gt 65535) { throw "edari read: bad port" }
  if ($Alias -notmatch '^[A-Za-z0-9_]{1,64}$') { throw "edari read: alias must be a server alias name, not a path" }
  if ($Driver -notmatch '^[A-Za-z0-9 ._-]{1,80}$') { throw "edari read: bad driver name" }
  # Driver lab (OZK_EDARI_LAB=1 only): sandbox ports/aliases only; a no-op otherwise (edari-connection.ps1).
  Assert-EdariLabTarget -Port $Port -Alias $Alias
  if ((Get-EdariConnectionConfig).provider -eq 'odbc') { return "DRIVER={$Driver};Server=$ServerHost;Port=$Port;Database=$Alias" }
  return New-EdariConnString -ServerHost $ServerHost -Port $Port -Alias $Alias -CardsRead:$CardsRead
}

function Open-EdariConnection {
  param([Parameter(Mandatory)][string]$Alias, [int]$Port = 16000, [switch]$CardsRead)
  $cs = New-EdariConnectionString -Alias $Alias -Port $Port -CardsRead:$CardsRead
  return New-EdariDbConnection -ConnectionString $cs -TimeoutSeconds 15
}

# Driver lab ONLY (OZK_EDARI_LAB=1): embedded open of an isolated sandbox COPY under C:\OZK-MIG\...\sandbox...
# (the connection layer refuses any other path). Never used on live files: embedded mode rewrites .nx1 files.
function Open-EdariSandboxConnection {
  param([Parameter(Mandatory)][string]$DataPath)
  if (-not (Test-EdariLabMode)) { throw 'edari read: embedded mode is only allowed inside the driver lab (OZK_EDARI_LAB=1)' }
  $cs = New-EdariConnString -DataPath $DataPath
  return New-EdariDbConnection -ConnectionString $cs -TimeoutSeconds 15
}

# Runs one guarded SELECT and returns rows as ordered hashtables. Never opens a transaction.
function Invoke-EdariSelect {
  param(
    [Parameter(Mandatory)][System.Data.Common.DbConnection]$Connection,
    [Parameter(Mandatory)][string]$Sql,
    [int]$TimeoutSeconds = 60,
    [int]$MaxRows = 500000,
    # Positional ODBC parameters: one value per '?' in the SQL, in order.
    [object[]]$Parameters = @()
  )
  Assert-EdariReadOnlySelect -Sql $Sql
  $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $Sql), '\?')).Count
  if ($marks -ne $Parameters.Count) { throw "edari read: query has $marks parameter(s), got $($Parameters.Count)" }
  $cmd = $Connection.CreateCommand()
  try {
    $cmd.CommandText = Convert-EdariSqlParameters -Sql $Sql -Parameters $Parameters
    Set-EdariCommandTimeout -Command $cmd -Seconds $TimeoutSeconds
    foreach ($p in $Parameters) { Add-EdariDbParameter -Command $cmd -Value $p }
    $reader = $cmd.ExecuteReader([System.Data.CommandBehavior]::SequentialAccess)
    try {
      $rows = New-Object System.Collections.Generic.List[object]
      while ($reader.Read()) {
        if ($rows.Count -ge $MaxRows) { throw "edari read: more than $MaxRows rows" }
        $row = [ordered]@{}
        for ($c = 0; $c -lt $reader.FieldCount; $c++) {
          $v = $reader.GetValue($c)
          if ($v -is [System.DBNull]) { $v = $null }
          elseif ($v -is [uint16] -or $v -is [uint32] -or $v -is [byte] -or $v -is [sbyte]) { $v = [long]$v }
          elseif ($v -is [uint64]) { $v = [decimal]$v }
          $row[$reader.GetName($c)] = $v
        }
        $rows.Add($row)
      }
      return , $rows
    } finally { $reader.Close() }
  } finally { $cmd.Dispose() }
}

# Fast path for snapshots. Looping over every cell in PowerShell costs ~131 s for File15n on OZK2026;
# the same loop compiled in C# takes ~1 s with byte-identical JSON (phase M2, 2026-12-02).
# Values come back ready for JavaScriptSerializer:
#   DateTime -> 'yyyy-MM-ddTHH:mm:ss+hh:mm' with the machine offset for that date (Edari stores local time);
#   Edari's empty-date sentinel 1899-12-30 00:00:00 -> null; DBNull -> null; byte[] -> base64.
if (-not ('OzkEdariFastReader' -as [type])) {
  Add-Type -ReferencedAssemblies System.Data -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Data;
public static class OzkEdariFastReader {
  static readonly DateTime Sentinel = new DateTime(1899, 12, 30);
  public static object Convert(object v) {
    if (v == null || v is DBNull) return null;
    if (v is DateTime) {
      DateTime d = (DateTime)v;
      if (d == Sentinel) return null;
      TimeSpan off = TimeZoneInfo.Local.GetUtcOffset(d);
      string sign = off < TimeSpan.Zero ? "-" : "+";
      return d.ToString("yyyy-MM-ddTHH:mm:ss", System.Globalization.CultureInfo.InvariantCulture) + sign + off.Duration().ToString(@"hh\:mm");
    }
    if (v is byte[]) return System.Convert.ToBase64String((byte[])v);
    // The NexusDB ADO.NET provider returns unsigned integers (UInt16/UInt32) where Devart ODBC returns
    // signed ones: same numbers, normalised to Int64 so both drivers give the same .NET types.
    if (v is ushort) return (long)(ushort)v;
    if (v is uint) return (long)(uint)v;
    if (v is byte) return (long)(byte)v;
    if (v is sbyte) return (long)(sbyte)v;
    if (v is ulong) return (decimal)(ulong)v;
    return v;
  }
  public static List<Dictionary<string, object>> Read(IDataReader r, int maxRows) {
    var rows = new List<Dictionary<string, object>>();
    int n = r.FieldCount;
    var names = new string[n];
    for (int i = 0; i < n; i++) names[i] = r.GetName(i);
    while (r.Read()) {
      if (rows.Count >= maxRows) throw new InvalidOperationException("edari read: more than " + maxRows + " rows");
      var d = new Dictionary<string, object>(n);
      for (int i = 0; i < n; i++) d[names[i]] = Convert(r.GetValue(i));
      rows.Add(d);
    }
    return rows;
  }
}
'@
}

function Invoke-EdariSelectJson {
  param(
    [Parameter(Mandatory)][System.Data.Common.DbConnection]$Connection,
    [Parameter(Mandatory)][string]$Sql,
    [int]$TimeoutSeconds = 60,
    [int]$MaxRows = 500000,
    [object[]]$Parameters = @()
  )
  Assert-EdariReadOnlySelect -Sql $Sql
  $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $Sql), '\?')).Count
  if ($marks -ne $Parameters.Count) { throw "edari read: query has $marks parameter(s), got $($Parameters.Count)" }
  $cmd = $Connection.CreateCommand()
  try {
    $cmd.CommandText = Convert-EdariSqlParameters -Sql $Sql -Parameters $Parameters
    Set-EdariCommandTimeout -Command $cmd -Seconds $TimeoutSeconds
    foreach ($p in $Parameters) { Add-EdariDbParameter -Command $cmd -Value $p }
    $reader = $cmd.ExecuteReader([System.Data.CommandBehavior]::SequentialAccess)
    try { return , ([OzkEdariFastReader]::Read($reader, $MaxRows)) } finally { $reader.Close() }
  } finally { $cmd.Dispose() }
}
