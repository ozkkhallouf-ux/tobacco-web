# Takes one read-only snapshot of Edari through the NexusDB server and writes it as JSON files.
# Nothing is sent anywhere: the snapshot is consumed later by the shadow/sync worker.
#
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026
#   .\tools\edari-read\edari-snapshot.ps1 -Alias edari2026 -Query items,stock
#
# Every query file is tools\edari-read\queries\<name>.sql and must be a single SELECT
# (checked by Assert-EdariReadOnlySelect before it is sent). One connection, closed at the end.
# No transaction, no DatabaseReadOnly (see edari-read-lib.ps1 for why), no credentials.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$Alias,
  [string[]]$Query = @('items', 'prices', 'stock', 'balances', 'invoices_changed', 'invoice_lines'),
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
$manifest = [ordered]@{ schema = 'ozk.edari-snapshot.v1'; alias = $Alias; startedAt = (Get-Date).ToUniversalTime().ToString('o'); queries = [ordered]@{} }

$conn = Open-EdariConnection -Alias $Alias -Port $Port
try {
  foreach ($name in $sqlByName.Keys) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    $rows = Invoke-EdariSelect -Connection $conn -Sql $sqlByName[$name]
    $plain = foreach ($r in $rows) {
      $o = [ordered]@{}
      foreach ($k in $r.Keys) { $o[$k] = ConvertTo-EdariJsonValue $r[$k] }
      [pscustomobject]$o
    }
    $json = if ($rows.Count -eq 0) { '[]' } else { ConvertTo-Json -InputObject @($plain) -Depth 4 -Compress }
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
