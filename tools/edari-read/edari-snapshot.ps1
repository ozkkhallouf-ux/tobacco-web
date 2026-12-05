# Takes one read-only snapshot of Edari through the NexusDB server and writes it as JSON files.
# Nothing is sent anywhere: the snapshot is consumed later by the shadow/sync worker.
#
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026 -Since '2026-12-02 03:00'
#
# Every query file is tools\edari-read\queries\<name>.sql and must be a single SELECT
# (checked by Assert-EdariReadOnlySelect before it is sent). One connection, closed at the end.
# No transaction, no DatabaseReadOnly (see edari-read-lib.ps1 for why), no credentials.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Alias,
  # full        : first load and periodic full pass (everything; 7.4 min with the old PowerShell loop,
  #               File15n alone dropped from 131 s to ~1 s with the compiled reader - re-measure)
  # incremental : every minute; only invoices whose lines changed since -Since (~2.5 s measured, phase M2)
  # fingerprint : every 5-10 min; all headers + per-bill fingerprint, to detect deletions
  #               (153 s with the old loop, dominated by File15n - re-measure with the compiled reader)
  # balances    : accounts, items and stock per warehouse
  # ledger      : accounts + journal entries (File12n) for parties, receipts, cash movement and expenses
  [ValidateSet('full', 'incremental', 'fingerprint', 'balances', 'ledger')][string]$Profile = 'full',
  [string[]]$Query,
  # Lines created/modified after this local time (Edari stores local time). Default = everything (first full load).
  # A two-minute safety margin is subtracted, because a transaction may commit after its timestamp.
  [datetime]$Since = [datetime]'1900-01-01',
  [string]$OutRoot = (Join-Path $env:ProgramData 'OZK\edari-read\snapshots'),
  [int]$Port = 16000
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-read-lib.ps1')

$profiles = @{
  full        = @('lines_watermark', 'items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'invoice_heads_raw', 'invoice_fingerprint', 'invoice_lines_changed', 'ledger_raw')
  incremental = @('lines_watermark', 'invoice_heads_changed', 'invoice_lines_changed')
  fingerprint = @('lines_watermark', 'invoice_heads_raw', 'invoice_fingerprint')
  balances    = @('items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store')
  ledger      = @('accounts_raw', 'ledger_raw')
}
# -File passes '-Query a,b,c' as one string: split on commas (callers such as the Edari autoprint worker).
$Query = @($Query | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Query.Count -eq 0) { $Query = $profiles[$Profile] }
if ($Profile -eq 'incremental' -and $Since -le [datetime]'1900-01-02') { throw "incremental needs -Since (the previous watermark)" }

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
$outDir = Join-Path $OutRoot $stamp
New-Item -ItemType Directory -Path $outDir -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Web.Extensions
$serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
$serializer.MaxJsonLength = [int]::MaxValue
if ($Since.Kind -eq [DateTimeKind]::Utc) { $Since = $Since.ToLocalTime() }
$Since = $Since.AddTicks(-($Since.Ticks % [TimeSpan]::TicksPerSecond))
$sinceSafe = if ($Since -le [datetime]'1900-01-02') { $Since } else { $Since.AddMinutes(-2) }
$manifest = [ordered]@{ schema = 'ozk.edari-snapshot.v1'; profile = $Profile; alias = $Alias; utcOffsetNow = [TimeZoneInfo]::Local.GetUtcOffset((Get-Date)).ToString(); since = $Since.ToString('yyyy-MM-ddTHH:mm:ss'); startedAt = (Get-Date).ToUniversalTime().ToString('o'); queries = [ordered]@{} }

$conn = Open-EdariConnection -Alias $Alias -Port $Port
try {
  foreach ($name in $sqlByName.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $sqlByName[$name]), '\?')).Count
    $params = @(for ($i = 0; $i -lt $marks; $i++) { $sinceSafe })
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
