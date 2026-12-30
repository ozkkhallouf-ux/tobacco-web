# Writes approved prices into Edari item cards (File13n.SellPr<level>), keyed by the item NUMBER
# (File13n.Num), never by name. One transaction for the whole batch; any conflict or error rolls
# everything back.
#
# STAGE 1: ISOLATED COPIES (embedded sandbox folder under C:\OZK-MIG, or a separate test server).
# STAGE 2 (owner-approved 2026-12-02 12:01Z, ONE item only): -LiveAlias/-LiveTestNum/-LiveTestMode run
# a single-card probe through the live NexusDB server (127.0.0.1:16000), wholesale level only:
#   rollback-probe : UPDATE to price+delta inside a transaction, read back, ALWAYS roll back, verify
#                    on a new connection that the card is unchanged. Never commits, even with -Apply.
#   same-price     : UPDATE the card to its CURRENT price (value unchanged), read back, commit only
#                    with -Apply, verify on a new connection. No other mode exists for live; a real
#                    price change needs a further owner approval and a code change.
#   -LivePlanFile  : (prepared 2026-12-02, owner approval needed per run) a plan through the live server:
#                    EVERY line must carry expectedOld (conflict => whole batch rolled back), levels
#                    limited by -LiveLevels (default 1 = wholesale), at most -MaxBatch lines, commits
#                    only with -Apply. Same transaction/read-back/new-connection verify as the sandbox.
#   live read      : -LiveAlias + -ReadNums/-ReadNumsFile only: SELECT of the price cards, nothing else.
#   change         : (owner-approved 2026-12-02 12:22Z for item 33001: 8.5 -> 8.51 and back) sets the
#                    card to -LiveNewPrice ONLY if it currently holds -LiveExpectedOld; commits only
#                    with -Apply; |new - old| <= 0.05. Restoring = the same mode with the values swapped.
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
  # Live single-item probe (see header). All three are required together.
  [string]$LiveAlias,
  [string]$LiveTestNum,
  [ValidateSet('rollback-probe', 'same-price', 'change')][string]$LiveTestMode,
  [string]$LivePlanFile,
  [string[]]$LiveLevels = @("1"),
  [double]$LiveNewPrice = -1,
  [double]$LiveExpectedOld = -1,
  [double]$ProbeDelta = 0.01,
  [string]$PlanFile,
  # Read mode: print the current price cards of these item numbers and exit (SELECT only).
  [string[]]$ReadNums,
  # Same as -ReadNums, from a JSON array file (item numbers like 0004 keep their leading zeros).
  [string]$ReadNumsFile,
  [switch]$Apply,
  # Rollback only: allows new = 0 (restoring a card that had no price). Requires expectedOld on every line.
  [switch]$AllowZero,
  [int]$MaxBatch = 200,
  [string]$ReportPath,
  # For a separate powershell.exe process only (the Node worker passes it): print, flush, then end the process
  # with [Environment]::Exit. Live test 2026-12-10: about one run in six printed its full result and then never
  # exited (driver unload at shutdown), which hung the worker cycle. Never pass it when dot-sourcing or calling
  # this script with & from another script: it would end the caller's process too.
  [switch]$ExitProcess
)

Set-StrictMode -Version 2.0
# The driver is chosen in one place (edari-connection.ps1; ODBC by default).
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'edari-read\edari-connection.ps1')
$ErrorActionPreference = 'Stop'

# ---- target guard: sandbox copies only ---------------------------------------------------------
$livePlan = [bool]$LivePlanFile
$liveLevelInts = @()
if ($livePlan) {
  if (-not $LiveAlias) { throw "edari live plan: -LiveAlias required" }
  if ($LiveTestNum -or $LiveTestMode -or $SandboxDataPath -or $SandboxServerPort -or $PlanFile -or $ReadNums -or $ReadNumsFile) { throw "edari live plan: -LivePlanFile cannot be combined with probe/sandbox/plan/read options" }
  if ($LiveAlias -notmatch '^[A-Za-z0-9_]{1,60}$') { throw "edari live plan: bad alias '$LiveAlias'" }
  # powershell.exe -File passes "1,2" as one literal string (Node worker): split and parse explicitly.
  $parsedLevels = @()
  foreach ($part in @($LiveLevels | ForEach-Object { ([string]$_) -split ',' })) {
    $t = $part.Trim()
    if ($t -eq '') { continue }
    if ($t -notmatch '^\d+$') { throw "edari live plan: bad level '$t'" }
    $parsedLevels += [int]$t
  }
  if ($parsedLevels.Count -eq 0) { throw "edari live plan: no -LiveLevels" }
  $liveLevelInts = $parsedLevels
  foreach ($lv in $liveLevelInts) { if ($lv -ne 1 -and $lv -ne 2) { throw "edari live plan: level $lv not allowed (1 wholesale, 2 half-wholesale = site retail; 3-5 never written)" } }
  if ($MaxBatch -gt 200) { throw "edari live plan: -MaxBatch above 200 refused" }
  $PlanFile = $LivePlanFile
  Assert-EdariActiveYear -Alias $LiveAlias
  $full = "tcp://127.0.0.1:16000/$LiveAlias (live plan)"
  $connString = New-EdariConnString -Port 16000 -Alias $LiveAlias
}
# Live read (SELECT only): -LiveAlias with -ReadNums/-ReadNumsFile and nothing else. Used by the automatic
# price worker to read the cards before and after each write.
$liveRead = [bool]($LiveAlias -and ($ReadNums -or $ReadNumsFile) -and -not ($LiveTestNum -or $LiveTestMode -or $livePlan))
$live = [bool]($LiveTestNum -or $LiveTestMode -or ($LiveAlias -and -not $livePlan -and -not $liveRead))
if ($livePlan) {
  # handled above
} elseif ($liveRead) {
  if ($SandboxDataPath -or $SandboxServerPort -or $PlanFile -or $AllowZero -or $Apply) { throw "edari live read: read-only mode refuses sandbox/plan/AllowZero/Apply options" }
  if ($LiveAlias -notmatch '^[A-Za-z0-9_]{1,60}$') { throw "edari live read: bad alias '$LiveAlias'" }
  $full = "tcp://127.0.0.1:16000/$LiveAlias (live read)"
  $connString = New-EdariConnString -Port 16000 -Alias $LiveAlias
} elseif ($live) {
  if (-not ($LiveAlias -and $LiveTestNum -and $LiveTestMode)) { throw "edari live probe: -LiveAlias, -LiveTestNum and -LiveTestMode are required together" }
  if ($SandboxDataPath -or $SandboxServerPort -or $PlanFile -or $AllowZero) { throw "edari live probe: sandbox/plan/AllowZero options are not allowed with a live probe" }
  if ($LiveAlias -notmatch '^[A-Za-z0-9_]{1,60}$') { throw "edari live probe: bad alias '$LiveAlias'" }
  if ($LiveTestNum -notmatch '^[0-9A-Za-z_-]{1,20}$') { throw "edari live probe: bad item number '$LiveTestNum'" }
  if (-not ($ProbeDelta -gt 0 -and $ProbeDelta -le 1)) { throw "edari live probe: -ProbeDelta must be in (0, 1]" }
  if ($LiveTestMode -eq 'change') {
    if (-not ($LiveNewPrice -gt 0 -and $LiveExpectedOld -gt 0)) { throw "edari live change: -LiveNewPrice and -LiveExpectedOld (both > 0) are required" }
    if ([math]::Abs($LiveNewPrice - $LiveExpectedOld) -gt 0.05) { throw "edari live change: |new - old| must be <= 0.05" }
  } elseif ($LiveNewPrice -ne -1 -or $LiveExpectedOld -ne -1) { throw "edari live probe: -LiveNewPrice/-LiveExpectedOld are only for -LiveTestMode change" }
  if ($ReadNums -or $ReadNumsFile) { if (@($ReadNums).Count -ne 1 -or [string]$ReadNums[0] -ne $LiveTestNum -or $ReadNumsFile) { throw "edari live probe: read is limited to -ReadNums $LiveTestNum" } }
  Assert-EdariActiveYear -Alias $LiveAlias
  $full = "tcp://127.0.0.1:16000/$LiveAlias (live probe $LiveTestMode, item $LiveTestNum)"
  $connString = New-EdariConnString -Port 16000 -Alias $LiveAlias
} elseif ($SandboxServerPort) {
  if ($SandboxDataPath) { throw "edari write: use either -SandboxDataPath or -SandboxServerPort, not both" }
  if ($SandboxServerPort -eq 16000 -or $SandboxServerPort -lt 1024 -or $SandboxServerPort -gt 65535) { throw "edari write: port $SandboxServerPort refused (16000 is the live Edari server)" }
  if ($SandboxAlias -notmatch '^ozk_sandbox_[a-z0-9_]{1,40}$') { throw "edari write: alias must match ozk_sandbox_* (got '$SandboxAlias')" }
  $full = "tcp://127.0.0.1:$SandboxServerPort/$SandboxAlias"
  $connString = New-EdariConnString -Port $SandboxServerPort -Alias $SandboxAlias
} else {
  if (-not $SandboxDataPath) { throw "edari write: -SandboxDataPath or -SandboxServerPort required" }
  $full = [IO.Path]::GetFullPath($SandboxDataPath).TrimEnd('\')
  if ($full -notmatch '^C:\\OZK-MIG\\' -or $full -notmatch '\\sandbox') { throw "edari write: target must be a sandbox copy under C:\OZK-MIG (got $full)" }
  if ($full -match '(?i)\\Edari429(\\|$)|\\idari') { throw "edari write: live Edari folders are refused" }
  if (-not (Test-Path -LiteralPath (Join-Path $full 'File13n.nx1'))) { throw "edari write: File13n.nx1 not found in $full" }
  $connString = New-EdariConnString -DataPath $full
}

function Open-Sandbox {
  return New-EdariDbConnection -ConnectionString $connString -TimeoutSeconds 15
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
      $cmd.CommandText = Convert-EdariSqlParameters -Sql 'SELECT Seq, Num, UFactor2, DefUnit, SellCurr, SellPr1, SellPr2, SellPr3, SellPr4, SellPr5 FROM File13n WHERE Num = ?'
      Add-EdariDbParameter -Command $cmd -Value $n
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
  $cardsJson = ConvertTo-Json -InputObject @($cards) -Depth 3 -Compress
  if ($ExitProcess) { [Console]::Out.WriteLine($cardsJson); [Console]::Out.Flush(); [Environment]::Exit(0) }
  Write-Output $cardsJson
  return
}
if ($live) {
  # Live probe: the plan is built here, never read from a file. Level 1 (wholesale) only.
  $plan = @([pscustomobject]@{ num = $LiveTestNum; level = 1; expectedOld = $null; new = $null })
} elseif (-not $PlanFile) { throw "edari write: -PlanFile or -ReadNums required" }

# ---- plan validation ---------------------------------------------------------------------------
# Windows PowerShell 5.1 emits a JSON array as ONE pipeline object; @() around the pipeline would wrap it
# into a 1-element array (phase N: every plan was refused as "bad item number '0004 0005 0002'"). Assign, then unroll.
if (-not $live) {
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
  if ($livePlan) {
    if ($null -eq $p.expectedOld) { throw "edari live plan: expectedOld required on every line ($num)" }
    if (@($liveLevelInts) -notcontains [int]$lvl) { throw "edari live plan: level $lvl not in -LiveLevels ($num)" }
  }
  $k = "$num|$lvl"
  if ($seen.ContainsKey($k)) { throw "edari write: duplicate $k" }
  $seen[$k] = $true
}
}

# Only these statement shapes are ever sent. The column comes from a fixed map, never from input.
$columns = @{ 1 = 'SellPr1'; 2 = 'SellPr2'; 3 = 'SellPr3'; 4 = 'SellPr4'; 5 = 'SellPr5' }
function Get-SelectSql([int]$lvl) { "SELECT Seq, $($columns[$lvl]) AS Pr FROM File13n WHERE Num = ?" }
function Get-UpdateSql([int]$lvl) { "UPDATE File13n SET $($columns[$lvl]) = ? WHERE Num = ?" }
function Same([double]$a, [double]$b) { [math]::Abs($a - $b) -lt 0.00005 }

function Read-Price($conn, $tx, [string]$num, [int]$lvl) {
  $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
  $cmd.CommandText = Convert-EdariSqlParameters -Sql (Get-SelectSql $lvl)
  Add-EdariDbParameter -Command $cmd -Value $num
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
    $num = [string]$p.num; $lvl = [int]$p.level
    $before = Read-Price $conn $tx $num $lvl
    if ($live) {
      # The probe value comes from the card itself, inside the same transaction.
      if ($LiveTestMode -eq 'change' -and -not (Same $before.pr $LiveExpectedOld)) { throw "edari live change: CONFLICT on $num (card $($before.pr), expected $LiveExpectedOld); nothing written" }
      $new = $(if ($LiveTestMode -eq 'rollback-probe') { [math]::Round($before.pr + $ProbeDelta, 4) } elseif ($LiveTestMode -eq 'change') { $LiveNewPrice } else { [double]$before.pr })
      $line = [ordered]@{ num = $num; level = $lvl; seq = $before.seq; old = $before.pr; new = $new; written = $false; mode = $LiveTestMode }
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
      $cmd.CommandText = Convert-EdariSqlParameters -Sql (Get-UpdateSql $lvl)
      Add-EdariDbParameter -Command $cmd -Value $new
      Add-EdariDbParameter -Command $cmd -Value $num
      $n = $cmd.ExecuteNonQuery(); $cmd.Dispose()
      if ($n -ne 1) { throw "edari live probe: update of $num affected $n rows" }
      $after = Read-Price $conn $tx $num $lvl
      if (-not (Same $after.pr $new)) { throw "edari live probe: in-transaction read-back mismatch ($($after.pr) != $new)" }
      $line.inTxReadBack = $after.pr
      $line.written = ($LiveTestMode -ne 'rollback-probe')
      $report.lines += , $line
      continue
    }
    $new = [double]$p.new
    if ($null -ne $p.expectedOld -and -not (Same $before.pr ([double]$p.expectedOld))) {
      throw "edari write: CONFLICT on $num level $lvl (card $($before.pr), site expected $($p.expectedOld))"
    }
    $line = [ordered]@{ num = $num; level = $lvl; seq = $before.seq; old = $before.pr; new = $new; written = $false }
    if (-not (Same $before.pr $new)) {
      $cmd = $conn.CreateCommand(); $cmd.Transaction = $tx
      $cmd.CommandText = Convert-EdariSqlParameters -Sql (Get-UpdateSql $lvl)
      Add-EdariDbParameter -Command $cmd -Value $new
      Add-EdariDbParameter -Command $cmd -Value $num
      $n = $cmd.ExecuteNonQuery(); $cmd.Dispose()
      if ($n -ne 1) { throw "edari write: update of $num affected $n rows" }
      $after = Read-Price $conn $tx $num $lvl
      if (-not (Same $after.pr $new)) { throw "edari write: read-back mismatch on $num ($($after.pr) != $new)" }
      $line.written = $true
      $report.rollbackPlan += , [ordered]@{ num = $num; level = $lvl; expectedOld = $new; new = $before.pr }
    }
    $report.lines += , $line
  }
  if ($live -and $LiveTestMode -eq 'rollback-probe') { $tx.Rollback(); $report.status = 'probe_rolled_back' }
  elseif ($Apply) { $tx.Commit(); $report.status = 'committed' } else { $tx.Rollback(); $report.status = 'dry_run_rolled_back' }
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
    # same-price commits the value the card already had, so in every live case the card must equal its old value.
    $expect = if ($report.status -eq 'committed' -and $l.written) { $l.new } else { $l.old }
    $l.verifiedValue = $now
    $l.verified = (Same $now $expect)
  }
} finally { $verify.Close(); $verify.Dispose() }
$report.ms = $sw.ElapsedMilliseconds
$report.allVerified = (@($report.lines | Where-Object { -not $_.verified }).Count -eq 0)
$json = $report | ConvertTo-Json -Depth 6
if ($ReportPath) { [IO.File]::WriteAllText($ReportPath, $json, (New-Object System.Text.UTF8Encoding($false))) }
$exitCode = if ($report.status -eq 'failed_rolled_back' -or -not $report.allVerified) { 2 } else { 0 }
if ($ExitProcess) { [Console]::Out.WriteLine($json); [Console]::Out.Flush(); [Environment]::Exit($exitCode) }
Write-Output $json
if ($exitCode -ne 0) { exit $exitCode }
