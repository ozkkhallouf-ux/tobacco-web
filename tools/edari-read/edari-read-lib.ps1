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
    [Parameter(Mandatory)][string]$Alias
  )
  if ($ServerHost -notin @('127.0.0.1', 'localhost')) { throw "edari read: server must be loopback" }
  if ($Port -lt 1 -or $Port -gt 65535) { throw "edari read: bad port" }
  if ($Alias -notmatch '^[A-Za-z0-9_]{1,64}$') { throw "edari read: alias must be a server alias name, not a path" }
  if ($Driver -notmatch '^[A-Za-z0-9 ._-]{1,80}$') { throw "edari read: bad driver name" }
  return "DRIVER={$Driver};Server=$ServerHost;Port=$Port;Database=$Alias"
}

function Open-EdariConnection {
  param([Parameter(Mandatory)][string]$Alias, [int]$Port = 16000)
  $cs = New-EdariConnectionString -Alias $Alias -Port $Port
  $conn = New-Object System.Data.Odbc.OdbcConnection($cs)
  $conn.ConnectionTimeout = 15
  $conn.Open()
  return $conn
}

# Runs one guarded SELECT and returns rows as ordered hashtables. Never opens a transaction.
function Invoke-EdariSelect {
  param(
    [Parameter(Mandatory)][System.Data.Odbc.OdbcConnection]$Connection,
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
    $cmd.CommandText = $Sql
    $cmd.CommandTimeout = $TimeoutSeconds
    foreach ($p in $Parameters) { [void]$cmd.Parameters.AddWithValue('?', $p) }
    $reader = $cmd.ExecuteReader([System.Data.CommandBehavior]::SequentialAccess)
    try {
      $rows = New-Object System.Collections.Generic.List[object]
      while ($reader.Read()) {
        if ($rows.Count -ge $MaxRows) { throw "edari read: more than $MaxRows rows" }
        $row = [ordered]@{}
        for ($c = 0; $c -lt $reader.FieldCount; $c++) {
          $v = $reader.GetValue($c)
          if ($v -is [System.DBNull]) { $v = $null }
          $row[$reader.GetName($c)] = $v
        }
        $rows.Add($row)
      }
      return , $rows
    } finally { $reader.Close() }
  } finally { $cmd.Dispose() }
}
