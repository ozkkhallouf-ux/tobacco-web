# Takes one read-only snapshot of Edari through the NexusDB server and writes it as JSON files.
# Nothing is sent anywhere: the snapshot is consumed later by the shadow/sync worker.
#
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026 -Since '2026-12-02 03:00'
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026 -Profile by_number -Number 1234 -OutRoot <dir>
#
# Every query file is tools\edari-read\queries\<name>.sql and must be a single SELECT
# (checked by Assert-EdariReadOnlySelect before it is sent). One connection, closed at the end.
# No transaction, no DatabaseReadOnly (see edari-read-lib.ps1 for why), no credentials.

[CmdletBinding()]
param(
  # Server alias (live or sandbox server). Exactly one of -Alias / -SandboxDataPath.
  [string]$Alias,
  # full        : first load and periodic full pass (everything; 7.4 min with the old PowerShell loop,
  #               File15n alone dropped from 131 s to ~1 s with the compiled reader - re-measure)
  # incremental : every minute; only invoices whose lines changed since -Since (~2.5 s measured, phase M2)
  # fingerprint : every 5-10 min; all headers + per-bill fingerprint, to detect deletions
  #               (153 s with the old loop, dominated by File15n - re-measure with the compiled reader)
  # balances    : accounts, items and stock per warehouse
  # ledger      : accounts + journal entries (File12n) for parties, receipts, cash movement and expenses
  # by_number   : one invoice number for the manual A4 tool (tools/manual-a4-print): every head with that
  #               number in any book + its lines, plus items and accounts (small reference tables), and the
  #               journal (ledger_raw, no parameter) so the original-currency invoice can prove the customer balance,
  #               + the user-set exchange rates (currency_rates = File17n, no parameter) for the SYP invoice.
  #               Each '?' in these queries is bound to -Number instead of -Since.
  # voucher_by_number: one journal entry number (File12n.Num) for the receipt/payment vouchers of the manual A4
  #               tool: the entry's lines + the journal (balance before/after) + accounts. '?' bound to -Number.
  # autoprint_scoped: the incremental queries, then ONLY the reference rows those invoices need, written under
  #               the usual names: accounts_raw = File11n rows of the invoice parties (head.Two), items_raw =
  #               File13n rows of the invoice items (line.Mat), ledger_raw = every File12n row of those parties
  #               (all their history: the balance proof needs the whole account). Templates in queries\scoped\
  #               ('IN (?)' expanded to one '?' per key, 200 keys per statement). Same rows the full tables
  #               would give for those accounts/items, without reading the other ~23k journal lines.
  [ValidateSet('full', 'incremental', 'fingerprint', 'balances', 'ledger', 'by_number', 'voucher_by_number', 'freeze', 'autoprint_scoped')][string]$Profile = 'full',
  [string[]]$Query,
  # Lines created/modified after this local time (Edari stores local time). Default = everything (first full load).
  # A two-minute safety margin is subtracted, because a transaction may commit after its timestamp.
  [datetime]$Since = [datetime]'1900-01-01',
  [string]$OutRoot = (Join-Path $env:ProgramData 'OZK\edari-read\snapshots'),
  [int]$Port = 16000,
  # by_number only: the invoice number looked up (File15n.Num).
  [long]$Number = 0,
  # Driver lab ONLY (OZK_EDARI_LAB=1): embedded read of an isolated sandbox copy (Open-EdariSandboxConnection).
  [string]$SandboxDataPath
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-read-lib.ps1')
if ([bool]$Alias -eq [bool]$SandboxDataPath) { throw 'edari snapshot: give exactly one of -Alias or -SandboxDataPath' }

$profiles = @{
  full        = @('lines_watermark', 'items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'invoice_heads_raw', 'invoice_fingerprint', 'invoice_lines_changed', 'ledger_raw')
  incremental = @('lines_watermark', 'invoice_heads_changed', 'invoice_lines_changed')
  fingerprint = @('lines_watermark', 'invoice_heads_raw', 'invoice_fingerprint')
  balances    = @('items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store')
  # Owner 2026-12-10: Ameen frozen at the cutover; the shadow compares Edari as of that date.
  # -Since = the freeze date (local midnight); stock_by_store_asof binds it as "Date" < ?.
  freeze      = @('items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'stock_by_store_asof', 'ledger_raw')
  ledger      = @('accounts_raw', 'ledger_raw')
  by_number   = @('invoice_heads_by_number', 'invoice_lines_by_number', 'items_raw', 'accounts_raw', 'ledger_raw', 'currency_rates')
  voucher_by_number = @('voucher_lines_by_number', 'ledger_raw', 'accounts_raw')
  autoprint_scoped  = @('lines_watermark', 'invoice_heads_changed', 'invoice_lines_changed')
}
# autoprint_scoped reference reads: output name -> template + where its keys come from.
# SELECT * on purpose, like accounts_raw/items_raw/ledger_raw: projecting Arabic text columns (Name1, Address)
# by name fails on NexusDB/Devart ("Source string data is too wide") and CAST corrupts them. Checked read-only
# on OZK2026 2026-12-10: no column of these tables matches /pass/i.
$scopedRefs = [ordered]@{
  accounts_raw = @{ file = 'accounts_by_seq'; from = 'invoice_heads_changed'; field = 'Two' }
  items_raw    = @{ file = 'items_by_seq'; from = 'invoice_lines_changed'; field = 'Mat' }
  ledger_raw   = @{ file = 'ledger_by_acc'; from = 'invoice_heads_changed'; field = 'Two' }
}
$scopedChunk = 200
$numberProfile = $Profile -in @('by_number', 'voucher_by_number')
# -File passes '-Query a,b,c' as one string: split on commas (callers such as the Edari autoprint worker).
$Query = @($Query | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Query.Count -eq 0) { $Query = $profiles[$Profile] }
if ($Profile -in @('incremental', 'autoprint_scoped') -and $Since -le [datetime]'1900-01-02') { throw "$Profile needs -Since (the previous watermark)" }
$scoped = $Profile -eq 'autoprint_scoped'
if ($scoped) {
  # The reference reads need their source queries; a custom -Query list cannot drop them.
  foreach ($need in @('invoice_heads_changed', 'invoice_lines_changed')) { if ($Query -notcontains $need) { throw "autoprint_scoped needs query $need" } }
  foreach ($out in $scopedRefs.Keys) { if ($Query -contains $out) { throw "autoprint_scoped reads $out itself (scoped); do not pass it in -Query" } }
}
if ($Profile -eq 'freeze' -and ($Since -le [datetime]'1900-01-02' -or $Since.TimeOfDay -ne [TimeSpan]::Zero)) { throw "freeze needs -Since = the freeze date at local midnight" }
if ($numberProfile -and ($Number -lt 1 -or $Number -gt 999999999)) { throw "by_number needs -Number between 1 and 999999999" }

# Edari stores local wall-clock time without a zone. Each value is written with the UTC offset this
# machine had at that moment (DST-aware), so consumers never read it as UTC by mistake.
# Whole seconds only: the server rejects fractional seconds in parameters, and the watermark round-trips.
$queryDir = Join-Path $PSScriptRoot 'queries'
$sqlByName = [ordered]@{}
foreach ($name in $Query) {
  if ($name -notmatch '^[a-z_]{1,40}$') { throw "bad query name: $name" }
  $file = Join-Path $queryDir ($name + '.sql')
  if (-not (Test-Path -LiteralPath $file)) { throw "query file missing: $file" }
  $sql = [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8).Trim()
  Assert-EdariReadOnlySelect -Sql $sql
  $sqlByName[$name] = $sql
}
$scopedSql = [ordered]@{}
if ($scoped) {
  foreach ($out in $scopedRefs.Keys) {
    $file = Join-Path (Join-Path $queryDir 'scoped') ($scopedRefs[$out].file + '.sql')
    if (-not (Test-Path -LiteralPath $file)) { throw "query file missing: $file" }
    $sql = [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8).Trim()
    Assert-EdariReadOnlySelect -Sql $sql
    # Exactly one placeholder, written 'IN (?)': the only thing the expansion below rewrites.
    $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $sql), '\?')).Count
    if ($marks -ne 1 -or ([regex]::Matches($sql, 'IN \(\?\)')).Count -ne 1) { throw "scoped query $($scopedRefs[$out].file) must hold exactly one 'IN (?)'" }
    $scopedSql[$out] = $sql
  }
}

# Distinct positive integer keys of one field (head.Two / line.Mat). Null or 0 = no account/item: skipped.
# Anything that is not a whole number stops the snapshot (never guess a key).
function Get-EdariScopedKeys {
  param([object[]]$Rows, [string]$Field)
  $set = New-Object 'System.Collections.Generic.SortedSet[int]'
  foreach ($r in $Rows) {
    $v = $r[$Field]
    if ($null -eq $v) { continue }
    $s = ([string]$v).Trim()
    if ($s -notmatch '^-?\d{1,10}$') { throw "autoprint_scoped: $Field is not a whole number" }
    $n = [long]$s
    if ($n -le 0) { continue }
    if ($n -gt [int]::MaxValue) { throw "autoprint_scoped: $Field out of range" }
    [void]$set.Add([int]$n)
  }
  return , ([int[]]@($set))
}

# One template, many keys: 'IN (?)' becomes 'IN (?,?,...)', $scopedChunk keys per statement.
# The expanded text is checked again by Invoke-EdariSelectJson (single SELECT, '?' count = keys).
function Invoke-EdariScopedSelect {
  param([System.Data.Common.DbConnection]$Connection, [string]$Template, [int[]]$Keys, [int]$Chunk)
  $all = New-Object 'System.Collections.Generic.List[System.Collections.Generic.Dictionary[string,object]]'
  for ($i = 0; $i -lt $Keys.Count; $i += $Chunk) {
    $part = @($Keys[$i..([Math]::Min($i + $Chunk, $Keys.Count) - 1)])
    $sql = $Template.Replace('IN (?)', 'IN (' + ((@('?') * $part.Count) -join ',') + ')')
    $rows = Invoke-EdariSelectJson -Connection $Connection -Sql $sql -Parameters ([object[]]$part)
    $all.AddRange($rows)
  }
  return , $all
}

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
# Two lookups in the same second (search then preview) must never share a folder.
if ($numberProfile) { $stamp = $stamp + '-n' + $Number + '-' + $PID }
$outDir = Join-Path $OutRoot $stamp
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Web.Extensions
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$serializer.MaxJsonLength = [int]::MaxValue
if ($Since.Kind -eq [DateTimeKind]::Utc) { $Since = $Since.ToLocalTime() }
$Since = $Since.AddTicks(-($Since.Ticks % [TimeSpan]::TicksPerSecond))
# freeze: the exact cut date (no 2-minute overlap; "Date" < ? must not drop the last day before the freeze).
$sinceSafe = if ($Since -le [datetime]'1900-01-02' -or $Profile -eq 'freeze') { $Since } else { $Since.AddMinutes(-2) }
$manifest = [ordered]@{ schema = 'ozk.edari-snapshot.v1'; profile = $Profile; alias = $(if ($Alias) { $Alias } else { 'sandbox-embedded' }); utcOffsetNow = [TimeZoneInfo]::Local.GetUtcOffset((Get-Date)).ToString(); since = $Since.ToString('yyyy-MM-ddTHH:mm:ss'); startedAt = (Get-Date).ToUniversalTime().ToString('o'); queries = [ordered]@{} }
if ($numberProfile) { $manifest.number = $Number }
if ($scoped) { $manifest.scoped = $true }
$rowsByName = @{}

$conn = $(if ($SandboxDataPath) { Open-EdariSandboxConnection -DataPath $SandboxDataPath } else { Open-EdariConnection -Alias $Alias -Port $Port })
try {
  foreach ($name in $sqlByName.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $sqlByName[$name]), '\?')).Count
    $bind = if ($numberProfile) { [int]$Number } else { $sinceSafe }
    $params = @(for ($i = 0; $i -lt $marks; $i++) { $bind })
    # Compiled reader (edari-read-lib.ps1): values already converted for JSON, no per-cell PowerShell loop.
    $rows = Invoke-EdariSelectJson -Connection $conn -Sql $sqlByName[$name] -Parameters $params
    $json = $serializer.Serialize($rows)
    $path = Join-Path $outDir ($name + '.json')
    [IO.File]::WriteAllText($path, $json, $utf8)
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    $manifest.queries[$name] = [ordered]@{ rows = $rows.Count; ms = $sw.ElapsedMilliseconds; sha256 = $hash }
    if ($scoped) { $rowsByName[$name] = $rows }
  }
  # Same connection, after the invoice rows: read only what those invoices reference.
  foreach ($out in $scopedSql.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $ref = $scopedRefs[$out]
    $keys = Get-EdariScopedKeys -Rows @($rowsByName[$ref.from]) -Field $ref.field
    $rows = if ($keys.Count -gt 0) { Invoke-EdariScopedSelect -Connection $conn -Template $scopedSql[$out] -Keys $keys -Chunk $scopedChunk } else { @() }
    $json = $serializer.Serialize(@($rows))
    $path = Join-Path $outDir ($out + '.json')
    [IO.File]::WriteAllText($path, $json, $utf8)
    $hash = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash
    $manifest.queries[$out] = [ordered]@{ rows = @($rows).Count; ms = $sw.ElapsedMilliseconds; sha256 = $hash; scoped = $true; keys = $keys.Count }
  }
} finally {
  $conn.Close()
  $conn.Dispose()
}

$manifest.finishedAt = (Get-Date).ToUniversalTime().ToString('o')
[IO.File]::WriteAllText((Join-Path $outDir 'manifest.json'), (ConvertTo-Json -InputObject $manifest -Depth 5), $utf8)
Write-Output $outDir
