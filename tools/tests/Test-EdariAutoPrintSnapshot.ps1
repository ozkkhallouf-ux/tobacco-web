# Edari autoprint targeted snapshot (tools/edari-read/edari-autoprint-snapshot.ps1) under Windows PowerShell 5.1
# (ASCII only). No NexusDB, no driver, no network: the guarded reader is replaced by a fake that records every
# SELECT and its parameters. Proves:
#   * only the bills changed since the cursor (minus the 2-minute margin) are read, through guarded single SELECTs;
#   * the journal is read for the party accounts of those bills (whole account history), never for the
#     no-balance cash accounts, and not at all when every party is a no-balance account;
#   * no changed bill => empty files and no phase-2 query; a catch-up above the limit => the subquery form;
#   * the output files keep the names the worker reads, the manifest carries the plan and is written last.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

. (Join-Path $repoRoot 'tools\edari-read\edari-read-lib.ps1')
. (Join-Path $repoRoot 'tools\edari-read\edari-autoprint-snapshot.ps1')

$script:calls = New-Object System.Collections.Generic.List[object]
$script:fakeBills = @()
$script:fakeParties = @{}
$script:failOn = ''
function New-FakeRows([object[]]$Rows) {
  # ::new (not New-Object, which wraps in a PSObject): the same bare .NET List the compiled reader returns.
  $list = [System.Collections.Generic.List[System.Collections.Generic.Dictionary[string,object]]]::new()
  foreach ($r in $Rows) {
    $d = [System.Collections.Generic.Dictionary[string,object]]::new()
    # Pipeline values ($_) arrive wrapped in a PSObject; the compiled reader stores plain .NET values.
    foreach ($k in $r.Keys) { $v = $r[$k]; if ($null -ne $v) { $v = $v.psobject.BaseObject }; $d[$k] = $v }
    $list.Add($d)
  }
  return , $list
}
# Same signature as the real reader; the guard still runs on every statement.
function Invoke-EdariSelectJson {
  param([Parameter(Mandatory)][System.Data.Common.DbConnection]$Connection, [Parameter(Mandatory)][string]$Sql, [int]$TimeoutSeconds = 60, [int]$MaxRows = 500000, [object[]]$Parameters = @())
  Assert-EdariReadOnlySelect -Sql $Sql
  $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $Sql), '\?')).Count
  if ($marks -ne $Parameters.Count) { throw "fake: $marks marks, $($Parameters.Count) parameters" }
  $script:calls.Add([pscustomobject]@{ Sql = $Sql; Params = @($Parameters) })
  if ($script:failOn -and $Sql -match $script:failOn) { throw 'fake read failure' }
  if ($Sql -match 'MAX\(DtCreated\)') { return , (New-FakeRows @(@{ MaxCreated = '2026-12-10T18:06:01+02:00'; MaxModified = $null })) }
  if ($Sql -match 'DISTINCT BillSeq') { return , (New-FakeRows @($script:fakeBills | ForEach-Object { @{ BillSeq = $_ } })) }
  if ($Sql -match 'FROM File11n') { return , (New-FakeRows @($script:fakeParties.Values | Sort-Object -Unique | ForEach-Object { @{ Seq = [long]$_; Tot1 = 1; Tot2 = 0 } })) }
  return , (New-FakeRows @())
}

$tmp = Join-Path ([IO.Path]::GetTempPath()) ('edari-ap-snap-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$conn = New-Object System.Data.Odbc.OdbcConnection
$since = [datetime]'2026-12-10T16:05:00'
function Find-Call([string]$Pattern) { return @($script:calls | Where-Object { $_.Sql -match $Pattern }) }

try {
  # 1) Two new bills, one on a credit customer (700), one on a no-balance cash account (219).
  $script:calls.Clear(); $script:fakeBills = @(13808, 13809); $script:fakeParties = @{ a = 700; b = 219 }
  $dir = Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since -SkipLedgerAccounts @(219) -Alias 'edari2026' -Plan '{"read":true}'
  $m = [IO.File]::ReadAllText((Join-Path $dir 'manifest.json')) | ConvertFrom-Json
  Assert 'profile autoprint, plan kept verbatim' ($m.profile -eq 'autoprint' -and $m.plan -eq '{"read":true}' -and $m.fullPass -eq $false)
  Assert 'finishedAt written' ([bool]$m.finishedAt)
  $names = @($m.queries.PSObject.Properties.Name)
  $missing = @(@('lines_watermark', 'autoprint_changed_bills', 'invoice_heads_changed', 'invoice_lines_changed', 'items_raw', 'accounts_raw', 'ledger_raw', 'currency_rates') | Where-Object { $names -notcontains $_ })
  Assert 'worker file names kept' ($missing.Count -eq 0)
  foreach ($n in $names) { Assert "file $n exists" (Test-Path -LiteralPath (Join-Path $dir ($n + '.json'))) }
  $changed = @(Find-Call 'DISTINCT BillSeq')
  Assert 'changed bills: since minus 2 minutes, twice' ($changed.Count -eq 1 -and $changed[0].Params.Count -eq 2 -and $changed[0].Params[0] -eq $since.AddMinutes(-2) -and $changed[0].Params[1] -eq $since.AddMinutes(-2))
  $heads = @(Find-Call '^SELECT \* FROM File15n WHERE Seq IN \(\?, \?\)$')
  Assert 'heads: only the two bills' ($heads.Count -eq 1 -and ($heads[0].Params -join ',') -eq '13808,13809')
  $lines = @(Find-Call 'FROM file14n l WHERE l\.BillSeq IN \(\?, \?\)$')
  Assert 'lines: only the two bills' ($lines.Count -eq 1)
  Assert 'items: only items of those bills' (@(Find-Call '^SELECT \* FROM File13n WHERE Seq IN \(SELECT Mat FROM file14n WHERE BillSeq IN \(\?, \?\)\)$').Count -eq 1)
  Assert 'accounts: the parties of those bills' (@(Find-Call '^SELECT \* FROM File11n WHERE Seq IN \(SELECT Two FROM File15n WHERE Seq IN \(\?, \?\)\)$').Count -eq 1)
  $ledger = @(Find-Call 'FROM File12n')
  Assert 'ledger: whole journal of the credit customer only (no-balance 219 skipped)' ($ledger.Count -eq 1 -and $ledger[0].Sql -eq 'SELECT * FROM File12n WHERE Acc IN (?)' -and ($ledger[0].Params -join ',') -eq '700')
  Assert 'ledger: account parameter is an integer' ($ledger[0].Params[0] -is [int])
  Assert 'no full tables read' (@(Find-Call '^SELECT \* FROM (File12n|File13n|File11n)$').Count -eq 0)
  Assert 'manifest counts' ($m.changedBills -eq 2 -and $m.ledgerAccounts -eq 1)
  Assert 'currency_rates: one read of File17n, no parameters' (@(Find-Call '^SELECT Seq, Curr, "Date", Equal FROM File17n$').Count -eq 1 -and @(Find-Call 'File17n')[0].Params.Count -eq 0)

  # 2) Only no-balance parties: the journal is not read at all.
  $script:calls.Clear(); $script:fakeBills = @(5); $script:fakeParties = @{ a = 219 }
  $dir2 = Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since -SkipLedgerAccounts @(219, 222, 147, 86)
  Assert 'cash only: no File12n query' (@(Find-Call 'File12n').Count -eq 0)
  Assert 'cash only: empty ledger file' ([IO.File]::ReadAllText((Join-Path $dir2 'ledger_raw.json')).Trim() -eq '[]')

  # 3) Nothing changed: no phase-2 query, empty files.
  $script:calls.Clear(); $script:fakeBills = @(); $script:fakeParties = @{}
  $dir3 = Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since
  Assert 'idle: only watermark + changed bills' ($script:calls.Count -eq 2)
  Assert 'idle: no rates read' (@(Find-Call 'File17n').Count -eq 0)
  Assert 'idle: empty heads file' ([IO.File]::ReadAllText((Join-Path $dir3 'invoice_heads_changed.json')).Trim() -eq '[]')

  # 4) Full pass: all heads + fingerprints, no heads_changed.
  $script:calls.Clear(); $script:fakeBills = @(7); $script:fakeParties = @{ a = 700 }
  $dir4 = Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since -FullPass
  $m4 = [IO.File]::ReadAllText((Join-Path $dir4 'manifest.json')) | ConvertFrom-Json
  Assert 'full pass: heads_raw and fingerprint read' (@(Find-Call '^SELECT \* FROM File15n$').Count -eq 1 -and @(Find-Call 'GROUP BY BillSeq').Count -eq 1)
  Assert 'full pass: no heads_changed' (@($m4.queries.PSObject.Properties.Name) -notcontains 'invoice_heads_changed')

  # 5) Catch-up above the limit: same rows through the subquery, no long parameter list.
  $script:calls.Clear(); $script:fakeBills = @(1, 2, 3); $script:fakeParties = @{ a = 700 }
  [void](Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since -BillLimit 2)
  Assert 'catch-up: subquery with the two since parameters' (@(Find-Call 'WHERE Seq IN \(SELECT BillSeq FROM file14n WHERE DtCreated > \? OR DtModified > \?\)$').Count -eq 1)
  Assert 'catch-up: every statement has at most 2 parameters' (@($script:calls | Where-Object { $_.Params.Count -gt 2 }).Count -eq 0)

  # 6) A failing read leaves no folder behind (names and balances never stay on disk).
  $before = @(Get-ChildItem -LiteralPath $tmp -Directory).Count
  $script:fakeBills = @(1); $script:fakeParties = @{ a = 700 }
  $failed = $false
  try { [void](Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since ([datetime]'1900-01-01')) } catch { $failed = $true }
  Assert 'no cursor: refused' $failed
  $script:failOn = 'FROM File12n'
  $failed = $false
  try { [void](Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $tmp -Since $since) } catch { $failed = $true }
  $script:failOn = ''
  Assert 'read failure: thrown to the caller' $failed
  Assert 'failure: no new folder' (@(Get-ChildItem -LiteralPath $tmp -Directory).Count -eq $before)

  # 7) Static: ASCII, the watcher pre-reads over its own connection and always cleans up.
  $lib = [IO.File]::ReadAllText((Join-Path $repoRoot 'tools\edari-read\edari-autoprint-snapshot.ps1'))
  Assert 'library ASCII only' (-not ($lib -match '[^\x00-\x7F]'))
  $run = [IO.File]::ReadAllText((Join-Path $repoRoot 'tools\edari-read\run-edari-autoprint.ps1'))
  Assert 'watcher uses its open connection' ($run -match 'Save-EdariAutoPrintSnapshot -Connection \$script:conn')
  Assert 'watcher removes an unused snapshot' ($run -match 'Remove-Item -LiteralPath \$Dir -Recurse -Force' -and $run -match '(?s)finally \{[^}]*Remove-WatchSnapshot \$snapDir')
} finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
