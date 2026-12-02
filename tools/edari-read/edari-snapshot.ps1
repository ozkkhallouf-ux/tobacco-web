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
  [string[]]$Query = @('lines_watermark', 'items_raw', 'accounts_raw', 'masters_raw', 'stock_by_store', 'invoice_heads_raw', 'invoice_fingerprint', 'invoice_lines_changed'),
  # Lines created/modified after this local time (Edari stores local time). Default = everything (first full load).
  # A two-minute safety margin is subtracted, because a transaction may commit after its timestamp.
  [datetime]$Since = [datetime]'1900-01-01',
  [string]$OutRoot = (Join-Path $env:ProgramData 'OZK\edari-read\snapshots'),
  [int]$Port = 16000
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-read-lib.ps1')

function ConvertTo-EdariJsonValue($v) {
  if ($v -is [datetime]) { return $v.ToString('yyyy-MM-ddTHH:mm:ss.fff') }
  if ($v -is [byte[]]) { return [Convert]::ToBase64String($v) }
  return $v
}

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
$sinceSafe = if ($Since -le [datetime]'1900-01-02') { $Since } else { $Since.AddMinutes(-2) }
$manifest = [ordered]@{ schema = 'ozk.edari-snapshot.v1'; alias = $Alias; since = $Since.ToString('yyyy-MM-ddTHH:mm:ss'); startedAt = (Get-Date).ToUniversalTime().ToString('o'); queries = [ordered]@{} }

$conn = Open-EdariConnection -Alias $Alias -Port $Port
try {
  foreach ($name in $sqlByName.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $marks = ([regex]::Matches((Remove-EdariSqlLiterals -Sql $sqlByName[$name]), '\?')).Count
    $params = @(for ($i = 0; $i -lt $marks; $i++) { $sinceSafe })
    $rows = Invoke-EdariSelect -Connection $conn -Sql $sqlByName[$name] -Parameters $params
    # ConvertTo-Json in PowerShell 5.1 is very slow on large tables (133 s for File15n on OZK2026);
    # JavaScriptSerializer over plain dictionaries does the same in seconds.
    $list = New-Object 'System.Collections.Generic.List[object]'
    foreach ($r in $rows) {
      $d = New-Object 'System.Collections.Generic.Dictionary[string,object]'
      foreach ($k in $r.Keys) { $d[$k] = ConvertTo-EdariJsonValue $r[$k] }
      $list.Add($d)
    }
    $json = $serializer.Serialize($list)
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
