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
  # autoprint   : the Edari autoprint worker's targeted read (edari-autoprint-snapshot.ps1): only the bills
  #               changed since -Since, their items, party accounts and the whole journal of those parties
  #               (balance proof). -FullPass adds all heads + fingerprints (deletion check). -Query is ignored.
  # cards       : item, account and warehouse cards of one company year for the year-linking page. The only
  #               profile that may open the company still being built; -Query cannot widen it.
  [ValidateSet('full', 'incremental', 'fingerprint', 'balances', 'ledger', 'by_number', 'voucher_by_number', 'freeze', 'autoprint', 'cards', 'closing')][string]$Profile = 'full',
  [string[]]$Query,
  # Lines created/modified after this local time (Edari stores local time). Default = everything (first full load).
  # A two-minute safety margin is subtracted, because a transaction may commit after its timestamp.
  [datetime]$Since = [datetime]'1900-01-01',
  [string]$OutRoot = (Join-Path $env:ProgramData 'OZK\edari-read\snapshots'),
  [int]$Port = 16000,
  # by_number only: the invoice number looked up (File15n.Num).
  [long]$Number = 0,
  # Driver lab ONLY (OZK_EDARI_LAB=1): embedded read of an isolated sandbox copy (Open-EdariSandboxConnection).
  [string]$SandboxDataPath,
  # autoprint only: full pass (all heads + fingerprints, detects deleted invoices).
  [switch]$FullPass,
  # autoprint only: comma-separated Edari Seq of the cash accounts printed without any balance line
  # (no-balance-parties.json); their journal is not read.
  [string]$SkipLedgerAccounts = ''
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-read-lib.ps1')
if ([bool]$Alias -eq [bool]$SandboxDataPath) { throw 'edari snapshot: give exactly one of -Alias or -SandboxDataPath' }

if ($Profile -eq 'autoprint') {
  . (Join-Path $PSScriptRoot 'edari-autoprint-snapshot.ps1')
  $conn = $(if ($SandboxDataPath) { Open-EdariSandboxConnection -DataPath $SandboxDataPath } else { Open-EdariConnection -Alias $Alias -Port $Port })
  try {
    $skip = @($SkipLedgerAccounts -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ } | ForEach-Object { [long]$_ })
    $dir = Save-EdariAutoPrintSnapshot -Connection $conn -OutRoot $OutRoot -Since $Since -FullPass:$FullPass -SkipLedgerAccounts $skip -Alias $(if ($Alias) { $Alias } else { 'sandbox-embedded' })
  } finally {
    $conn.Close()
    $conn.Dispose()
  }
  Write-Output $dir
  exit 0
}

$profiles = @{
  full        = @('lines_watermark', 'items_raw', 'item_groups_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'invoice_heads_raw', 'invoice_fingerprint', 'invoice_lines_changed', 'ledger_raw', 'currency_rates')
  incremental = @('lines_watermark', 'invoice_heads_changed', 'invoice_lines_changed')
  fingerprint = @('lines_watermark', 'invoice_heads_raw', 'invoice_fingerprint')
  balances    = @('items_raw', 'item_groups_raw', 'accounts_raw', 'masters_raw', 'stock_by_store')
  # Owner 2026-12-10: Ameen frozen at the cutover; the shadow compares Edari as of that date.
  # -Since = the freeze date (local midnight); stock_by_store_asof binds it as "Date" < ?.
  freeze      = @('items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'stock_by_store_asof', 'ledger_raw')
  ledger      = @('accounts_raw', 'ledger_raw')
  cards       = @('items_raw', 'item_groups_raw', 'accounts_raw', 'masters_raw', 'stock_by_store')
  # The older of the two linked years: its cards plus the ledger, for the last payment, invoice and movement.
  closing     = @('items_raw', 'item_groups_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'ledger_raw', 'invoice_heads_raw')
  by_number   = @('invoice_heads_by_number', 'invoice_lines_by_number', 'items_raw', 'accounts_raw', 'ledger_raw', 'currency_rates')
  voucher_by_number = @('voucher_lines_by_number', 'ledger_raw', 'accounts_raw')
}
$numberProfile = $Profile -in @('by_number', 'voucher_by_number')
# -File passes '-Query a,b,c' as one string: split on commas (callers such as the Edari autoprint worker).
$Query = @($Query | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Profile -eq 'cards' -and $Query.Count -gt 0) { throw 'edari snapshot: -Query is not allowed with the cards profile' }
if ($Query.Count -eq 0) { $Query = $profiles[$Profile] }
if ($Profile -eq 'incremental' -and $Since -le [datetime]'1900-01-02') { throw "incremental needs -Since (the previous watermark)" }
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

$conn = $(if ($SandboxDataPath) { Open-EdariSandboxConnection -DataPath $SandboxDataPath } else { Open-EdariConnection -Alias $Alias -Port $Port -CardsRead:($Profile -eq 'cards') })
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
  }
} finally {
  $conn.Close()
  $conn.Dispose()
}

$manifest.finishedAt = (Get-Date).ToUniversalTime().ToString('o')
[IO.File]::WriteAllText((Join-Path $outDir 'manifest.json'), (ConvertTo-Json -InputObject $manifest -Depth 5), $utf8)
Write-Output $outDir
