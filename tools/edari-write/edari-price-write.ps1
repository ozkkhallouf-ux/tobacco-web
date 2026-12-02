# Writes approved prices into Edari item cards (File13n.SellPr<level>), keyed by the item NUMBER
# (File13n.Num), never by name. One transaction for the whole batch; any conflict or error rolls
# everything back.
#
# STAGE 1 (this file): ISOLATED COPIES ONLY. The script refuses any target that is not a sandbox
# folder under C:\OZK-MIG, and it has no server/TCP mode at all. Writing to live Edari needs a
# separate, owner-approved change (and the Devart licence), not a flag.
#
#   .\edari-price-write.ps1 -SandboxDataPath C:\OZK-MIG\edari-connect-study\sandbox-write-X\edari2026 -PlanFile plan.json          # dry run: writes, verifies, ROLLS BACK
#   .\edari-price-write.ps1 -SandboxDataPath ... -PlanFile plan.json -Apply                                                          # commits, then re-reads on a new connection
#
# plan.json: [{ "num": "963001", "level": 1, "expectedOld": 0.2, "new": 0.25 }, ...]
#   expectedOld = the value the site last saw. If the card holds anything else, nothing is written
#   (same conflict guard as the Ameen writer).

[CmdletBinding()]
param(
  # Embedded mode on a sandbox copy folder ...
  [string]$SandboxDataPath,
  # ... or a SEPARATE test NexusDB server (never the live one on 16000) serving a sandbox alias.
  [int]$SandboxServerPort,
  [string]$SandboxAlias,
  [string]$PlanFile,
  # Read mode: print the current price cards of these item numbers and exit (SELECT only).
  [string[]]$ReadNums,
  # Same as -ReadNums, from a JSON array file (item numbers like 0004 keep their leading zeros).
  [string]$ReadNumsFile,
  [switch]$Apply,
  # Rollback only: allows new = 0 (restoring a card that had no price). Requires expectedOld on every line.
  [switch]$AllowZero,
  [int]$MaxBatch = 200,
  [string]$ReportPath
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

# ---- target guard: sandbox copies only ---------------------------------------------------------
if ($SandboxServerPort) {
  if ($SandboxDataPath) { throw "edari write: use either -SandboxDataPath or -SandboxServerPort, not both" }
  if ($SandboxServerPort -eq 16000 -or $SandboxServerPort -lt 1024 -or $SandboxServerPort -gt 65535) { throw "edari write: port $SandboxServerPort refused (16000 is the live Edari server)" }
  if ($SandboxAlias -notmatch '^ozk_sandbox_[a-z0-9_]{1,40}$') { throw "edari write: alias must match ozk_sandbox_* (got '$SandboxAlias')" }
  $full = "tcp://127.0.0.1:$SandboxServerPort/$SandboxAlias"
  $connString = "DRIVER={Devart ODBC Driver for NexusDB};Server=127.0.0.1;Port=$SandboxServerPort;Database=$SandboxAlias"
} else {
  if (-not $SandboxDataPath) { throw "edari write: -SandboxDataPath or -SandboxServerPort required" }
  $full = [IO.Path]::GetFullPath($SandboxDataPath).TrimEnd('\')
  if ($full -notmatch '^C:\\OZK-MIG\\' -or $full -notmatch '\\sandbox') { throw "edari write: target must be a sandbox copy under C:\OZK-MIG (got $full)" }
  if ($full -match '(?i)\\Edari429(\\|$)|\\idari') { throw "edari write: live Edari folders are refused" }
  if (-not (Test-Path -LiteralPath (Join-Path $full 'File13n.nx1'))) { throw "edari write: File13n.nx1 not found in $full" }
  $connString = "DRIVER={Devart ODBC Driver for NexusDB};Database=$full"
}

function Open-Sandbox {
  $c = New-Object System.Data.Odbc.OdbcConnection($connString)
  $c.ConnectionTimeout = 15
  $c.Open()
  return $c
}

if ($ReadNumsFile) { $parsedNums = Get-Content -LiteralPath $ReadNumsFile -Raw -Encoding UTF8 | ConvertFrom-Json; $ReadNums = @($parsedNums | ForEach-Object { [string]$_ }) }
if ($ReadNums) {
  $conn = Open-Sandbox
  try {
    $cards = @()
    foreach ($n in $ReadNums) {
      if ($n -notmatch '^[0-9A-Za-z_-]{1,20}$') { throw "edari read: bad item number '$n'" }
      $cmd = $conn.CreateCommand()
      # Explicit numeric columns: SELECT * fails on the Arabic unit names ("Source string data is too wide ... [Field: Unt1]").
      $cmd.CommandText = 'SELECT Seq, Num, UFactor2, DefUnit, SellCurr, SellPr1, SellPr2, SellPr3, SellPr4, SellPr5 FROM File13n WHERE Num = ?'
      [void]$cmd.Parameters.AddWithValue('?', $n)
      $r = $cmd.ExecuteReader()
      try {
        while ($r.Read()) {
          $row = [ordered]@{}
          foreach ($f in 'Seq','Num','UFactor2','DefUnit','SellCurr','SellPr1','SellPr2','SellPr3','SellPr4','SellPr5') {
            $i = $r.GetOrdinal($f); $row[$f] = $(if ($r.IsDBNull($i)) { $null } else { $r.GetValue($i) })
          }
          $cards += , $row
        }
      } finally { $r.Close(); $cmd.Dispose() }
    }
  } finally { $conn.Close(); $conn.Dispose() }
  Write-Output (ConvertTo-Json -InputObject @($cards) -Depth 3 -Compress)
  return
}
if (-not $PlanFile) { throw "edari write: -PlanFile or -ReadNums required" }

# ---- plan validation ---------------------------------------------------------------------------
# Windows PowerShell 5.1 emits a JSON array as ONE pipeline object; @() around the pipeline would wrap it
# into a 1-element array (phase N: every plan was refused as "bad item number '0004 0005 0002'"). Assign, then unroll.
$parsed = Get-Content -LiteralPath $PlanFile -Raw -Encoding UTF8 | ConvertFrom-Json
$plan = @($parsed)
if ($plan.Count -eq 0) { throw "edari write: empty plan" }
if ($plan.Count -gt $MaxBatch) { throw "edari write: batch of $($plan.Count) exceeds $MaxBatch (refused as a whole)" }
$seen = @{}
foreach ($p in $plan) {
  $num = [string]$p.num
  if ($num -notmatch '^[0-9A-Za-z_-]{1,20}$') { throw "edari write: bad item number '$num'" }
  $lvl = [int]$p.level
  if ($lvl -lt 1 -or $lvl -gt 5) { throw "edari write: level must be 1..5 ($num)" }
  $new = [double]$p.new
  if ([double]::IsNaN($new) -or [double]::IsInfinity($new) -or $new -lt 0 -or ($new -eq 0 -and -not $AllowZero)) { throw "edari write: new price must be > 0 ($num) (0 only with -AllowZero)" }
  if ($AllowZero -and $null -eq $p.expectedOld) { throw "edari write: -AllowZero requires expectedOld on every line ($num)" }
  $k = "$num|$lvl"
  if ($seen.ContainsKey($k)) { throw "edari write: duplicate $k" }
  $seen[$k] = $true
}

# Only these statement shapes are ever sent. The column comes from a fixed map, never from input.
$columns = @{ 1 = 'SellPr1'; 2 = 'SellPr2'; 3 = 'SellPr3'; 4 = 'SellPr4'; 5 = 'SellPr5' }
function Get-SelectSql([int]$lvl) { "SELECT Seq, $($columns[$lvl]) AS Pr FROM File13n WHERE Num = ?" }
function Get-UpdateSql([int]$lvl) { "UPDATE File13n SET $($columns[$lvl]) = ? WHERE Num = ?" }
function Same([double]$a, [double]$b) { [math]::Abs($a - $b) -lt 0.00005 }

function Read-Price($conn, $tx, [string]$num, [int]$lvl) {
  $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
  $cmd.CommandText = Get-SelectSql $lvl
  [void]$cmd.Parameters.AddWithValue('?', $num)
  $r = $cmd.ExecuteReader()
  try {
    $rows = @()
    while ($r.Read()) { $rows += , @{ seq = $r.GetValue(0); pr = $(if ($r.IsDBNull(1)) { 0.0 } else { [double]$r.GetValue(1) }) } }
  } finally { $r.Close(); $cmd.Dispose() }
  if ($rows.Count -ne 1) { throw "edari write: item $num matched $($rows.Count) cards (must be exactly 1)" }
  return $rows[0]
}

$report = [ordered]@{ target = $full; apply = [bool]$Apply; startedAt = (Get-Date).ToUniversalTime().ToString('o'); status = $null; lines = @(); rollbackPlan = @() }
$sw = [Diagnostics.Stopwatch]::StartNew()
$conn = Open-Sandbox
$tx = $null
try {
  $tx = $conn.BeginTransaction()
  foreach ($p in $plan) {
    $num = [string]$p.num; $lvl = [int]$p.level; $new = [double]$p.new
    $before = Read-Price $conn $tx $num $lvl
    if ($null -ne $p.expectedOld -and -not (Same $before.pr ([double]$p.expectedOld))) {
      throw "edari write: CONFLICT on $num level $lvl (card $($before.pr), site expected $($p.expectedOld))"
    }
    $line = [ordered]@{ num = $num; level = $lvl; seq = $before.seq; old = $before.pr; new = $new; written = $false }
    if (-not (Same $before.pr $new)) {
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
      $cmd.CommandText = Get-UpdateSql $lvl
      [void]$cmd.Parameters.AddWithValue('?', $new)
      [void]$cmd.Parameters.AddWithValue('?', $num)
      $n = $cmd.ExecuteNonQuery(); $cmd.Dispose()
      if ($n -ne 1) { throw "edari write: update of $num affected $n rows" }
      $after = Read-Price $conn $tx $num $lvl
      if (-not (Same $after.pr $new)) { throw "edari write: read-back mismatch on $num ($($after.pr) != $new)" }
      $line.written = $true
      $report.rollbackPlan += , [ordered]@{ num = $num; level = $lvl; expectedOld = $new; new = $before.pr }
    }
    $report.lines += , $line
  }
  if ($Apply) { $tx.Commit(); $report.status = 'committed' } else { $tx.Rollback(); $report.status = 'dry_run_rolled_back' }
  $tx = $null
} catch {
  if ($tx) { try { $tx.Rollback() } catch {} }
  $report.status = 'failed_rolled_back'
  $report.error = $_.Exception.Message
} finally {
  $conn.Close(); $conn.Dispose()
}

# Independent verification on a fresh connection.
$verify = Open-Sandbox
try {
  foreach ($l in $report.lines) {
    $now = (Read-Price $verify $null $l.num $l.level).pr
    $expect = if ($report.status -eq 'committed' -and $l.written) { $l.new } else { $l.old }
    $l.verifiedValue = $now
    $l.verified = (Same $now $expect)
  }
} finally { $verify.Close(); $verify.Dispose() }
$report.ms = $sw.ElapsedMilliseconds
$report.allVerified = (@($report.lines | Where-Object { -not $_.verified }).Count -eq 0)
$json = $report | ConvertTo-Json -Depth 6
if ($ReportPath) { [IO.File]::WriteAllText($ReportPath, $json, (New-Object System.Text.UTF8Encoding($false))) }
Write-Output $json
if ($report.status -eq 'failed_rolled_back' -or -not $report.allVerified) { exit 2 }
