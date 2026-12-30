# Shared helpers for edari-price-full-sync.ps1 / edari-price-full-rollback.ps1.
# READ-ONLY: every database call here is a SELECT. The only writer is edari-price-write.ps1,
# called through Invoke-ChildScript by the two runbooks.
#
# Dot-source after setting $script:FsCs (ODBC connection string) and $script:FsStatsUrl.

# The driver is chosen in one place (edari-connection.ps1; ODBC by default).
. (Join-Path (Split-Path -Parent $PSScriptRoot) 'edari-read\edari-connection.ps1')

$script:Inv = [Globalization.CultureInfo]::InvariantCulture

function FS-ConnString([string]$Alias, [string]$Server = '127.0.0.1', [int]$Port = 16000) {
  if ($Alias -notmatch '^[0-9A-Za-z_-]{1,40}$') { throw "bad alias '$Alias'" }
  Assert-EdariActiveYear -Alias $Alias
  # This manual tool matches by item code only. Codes are reused in later company years: use the price worker there.
  if ($Alias -ne 'edari2026') { throw 'edari full sync: supported for edari2026 only' }
  New-EdariConnString -ServerHost $Server -Port $Port -Alias $Alias
}

function FS-Same([double]$a, [double]$b) { [math]::Abs($a - $b) -lt 0.00005 }

# Runs a child .ps1 and returns its exit code.
# REGRESSION GUARD (phase T, 2026-12-02): a .ps1 invoked with & sets $LASTEXITCODE only when it
# calls `exit N`. edari-price-write.ps1 and the validator do NOT call exit on success, so under
# Set-StrictMode reading $LASTEXITCODE in a fresh session throws
#   "The variable '$LASTEXITCODE' cannot be retrieved because it has not been set."
# and in a session where a previous child exited non-zero it returns that STALE code.
# Always reset before the call and read the global afterwards. Never read $LASTEXITCODE directly
# after `& $script` anywhere else in these runbooks.
function Invoke-ChildScript([string]$Path, [hashtable]$Params) {
  $global:LASTEXITCODE = 0
  & $Path @Params | Out-Null
  [int]$global:LASTEXITCODE
}

function FS-Open {
  New-EdariDbConnection -ConnectionString $script:FsCs -TimeoutSeconds 15
}

# Every File13n row, every column (strings CAST to NVARCHAR, blobs base64), keyed by Num.
# Fresh connection each call.
function FS-DumpFile13n {
  $c = FS-Open
  try {
    $cols = $c.GetSchema('Columns', @($null, $null, 'File13n')) | Sort-Object { [int]$_.ORDINAL_POSITION } | ForEach-Object { [pscustomobject]@{ n = $_.COLUMN_NAME; t = $_.TYPE_NAME } }
    $sel = ($cols | ForEach-Object { if ($_.t -match 'CHAR|STRING|TEXT|MEMO') { "CAST(`"$($_.n)`" AS NVARCHAR(1024)) AS `"$($_.n)`"" } else { "`"$($_.n)`"" } }) -join ', '
    $cmd = $c.CreateCommand(); Set-EdariCommandTimeout -Command $cmd -Seconds 120; $cmd.CommandText = "SELECT $sel FROM File13n ORDER BY Seq"
    $r = $cmd.ExecuteReader(); $rows = [ordered]@{}
    while ($r.Read()) {
      $o = [ordered]@{}
      for ($i = 0; $i -lt $r.FieldCount; $i++) {
        $v = if ($r.IsDBNull($i)) { '<null>' } else { $r.GetValue($i) }
        if ($v -is [byte[]]) { $v = 'b64:' + [Convert]::ToBase64String($v) }
        elseif ($v -is [datetime]) { $v = $v.ToString('o') }
        else { $v = [string]::Format($script:Inv, '{0}', [object[]]@($v)) }
        $o[$r.GetName($i)] = $v
      }
      $k = ([string]$o['Num']).Trim(); if ($rows.Contains($k)) { throw "duplicate Num $k" }; $rows[$k] = $o
    }
    $r.Close()
    [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); cols = @($cols | ForEach-Object n); rows = $rows }
  } finally { $c.Close() }
}

function FS-RowHash($row) {
  $sb = [Text.StringBuilder]::new()
  foreach ($k in $row.Keys) { [void]$sb.Append($k).Append('=').Append($row[$k]).Append('|') }
  [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($sb.ToString()))).Replace('-', '')
}

# Compare two dumps. $allowed = hashtable "num|SellPrN" -> expected new value.
# Returns the list of problems: any change outside $allowed, or an allowed cell not equal to its value.
function FS-CompareDumps($a, $b, $allowed) {
  $p = [Collections.Generic.List[string]]::new()
  foreach ($k in $a.rows.Keys) { if (-not $b.rows.Contains($k)) { $p.Add("row removed: $k") } }
  foreach ($k in $b.rows.Keys) {
    if (-not $a.rows.Contains($k)) { $p.Add("row added: $k"); continue }
    $ra = $a.rows[$k]; $rb = $b.rows[$k]
    foreach ($col in $rb.Keys) {
      $x = $ra[$col]; $y = $rb[$col]; $key = "$k|$col"
      if ($allowed.ContainsKey($key)) {
        if (-not (FS-Same ([double]::Parse($y, $script:Inv)) $allowed[$key])) { $p.Add("$k $col = $y, plan expects $($allowed[$key])") }
      } elseif ($x -cne $y) { $p.Add("UNEXPECTED change $k $col : '$x' -> '$y'") }
    }
  }
  , $p
}

function FS-TableCounts {
  $c = FS-Open; $res = [ordered]@{}
  try {
    $tables = $c.GetSchema('Tables') | Where-Object { $_.TABLE_TYPE -eq 'TABLE' } | ForEach-Object TABLE_NAME | Sort-Object
    foreach ($t in $tables) {
      try { $cmd = $c.CreateCommand(); Set-EdariCommandTimeout -Command $cmd -Seconds 120; $cmd.CommandText = "SELECT COUNT(*) FROM `"$t`""; $res[$t] = [int64]$cmd.ExecuteScalar() }
      catch { $res[$t] = 'ERR ' + $_.Exception.Message }
    }
  } finally { $c.Close() }
  $res
}

# NexusDB server statistics page: Sessions and Blocks Written, plus running Edari clients (nprog*).
function FS-Stats {
  $s = (Invoke-WebRequest -UseBasicParsing $script:FsStatsUrl).Content -replace '<[^>]+>', '|' -replace '\s+', ' ' -replace '(\|\s*)+', '|'
  $o = [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o') }
  foreach ($n in 'Sessions', 'Blocks Written') {
    $m = [regex]::Match($s, '\|' + [regex]::Escape($n) + '\|([^|]*)\|')
    $o[$n] = if ($m.Success) { $m.Groups[1].Value.Trim() } else { $null }
  }
  if ($null -eq $o['Blocks Written'] -or $null -eq $o['Sessions']) { throw "server stats page has no Sessions / Blocks Written: $script:FsStatsUrl" }
  $o.bw = [int64](($o['Blocks Written']) -replace '[^0-9]', '')
  $o.sessions = [int](($o['Sessions']) -replace '[^0-9]', '')
  $o.edari = @(Get-Process | Where-Object { $_.ProcessName -like 'nprog*' } | ForEach-Object Id)
  $o
}

function FS-Save($obj, [string]$path) {
  [IO.File]::WriteAllText($path, ($obj | ConvertTo-Json -Depth 8), (New-Object System.Text.UTF8Encoding($false)))
}

# Pure check of the batch files against the plan (no database). Returns @{ errors; lines }.
#   levels 1/2 only, expectedOld present, new > 0 (unless -AllowZero), new != expectedOld,
#   no excluded item, no duplicate num|level, <= MaxBatch lines, one level per batch, L1 before L2,
#   total = plan.total_lines.
function FS-CheckBatches($plan, [string]$PlanDir, [string[]]$Excluded, [int]$MaxBatch = 200, [switch]$AllowZero) {
  $errs = [Collections.Generic.List[string]]::new(); $seen = @{}; $all = @(); $prevLevel = 0
  foreach ($bm in @($plan.batches)) {
    $f = Join-Path $PlanDir $bm.file
    if (-not (Test-Path $f)) { $errs.Add("$($bm.file): missing"); continue }
    $b = @(Get-Content $f -Raw -Encoding UTF8 | ConvertFrom-Json)
    if ($b.Count -gt $MaxBatch) { $errs.Add("$($bm.file): $($b.Count) lines > $MaxBatch") }
    if ($b.Count -eq 0) { $errs.Add("$($bm.file): empty") }
    $lv = @($b | ForEach-Object level | Sort-Object -Unique)
    if ($lv.Count -ne 1) { $errs.Add("$($bm.file): mixed levels") }
    elseif ($lv[0] -lt $prevLevel) { $errs.Add("$($bm.file): level order (L1 must come first)") }
    else { $prevLevel = $lv[0] }
    foreach ($l in $b) {
      $k = "$($l.num)|$($l.level)"
      if ($l.level -ne 1 -and $l.level -ne 2) { $errs.Add("$k level not 1/2") }
      if ($null -eq $l.expectedOld) { $errs.Add("$k expectedOld missing") }
      if ($null -eq $l.new -or [double]$l.new -lt 0 -or ([double]$l.new -eq 0 -and -not $AllowZero)) { $errs.Add("$k new <= 0 / empty") }
      if ($null -ne $l.expectedOld -and $null -ne $l.new -and (FS-Same $l.expectedOld $l.new)) { $errs.Add("$k new == expectedOld") }
      if ($Excluded -contains [string]$l.num) { $errs.Add("$k excluded item present") }
      if ($seen[$k]) { $errs.Add("$k duplicate") }; $seen[$k] = $bm.file
      $all += [pscustomobject]@{ file = $bm.file; num = [string]$l.num; level = [int]$l.level; expectedOld = [double]$l.expectedOld; new = [double]$l.new }
    }
  }
  if ($all.Count -ne [int]$plan.total_lines) { $errs.Add("batch lines $($all.Count) != plan total_lines $($plan.total_lines)") }
  foreach ($l in @($plan.lines)) { if ($Excluded -contains [string]$l.num) { $errs.Add("plan.lines: excluded item $($l.num)") } }
  @{ errors = $errs; lines = $all }
}

# Live drift check (SELECT only): every line's expectedOld must equal the card now.
function FS-Drift([object[]]$lines) {
  $cur = @{}
  $c = FS-Open
  try {
    $cmd = $c.CreateCommand(); $cmd.CommandText = 'SELECT Num, SellPr1, SellPr2 FROM File13n'
    $r = $cmd.ExecuteReader()
    while ($r.Read()) { $cur[([string]$r['Num']).Trim()] = @{ 1 = [double]$r['SellPr1']; 2 = [double]$r['SellPr2'] } }
    $r.Close()
  } finally { $c.Close() }
  $out = @()
  foreach ($l in $lines) {
    if (-not $cur.ContainsKey($l.num)) { $out += "$($l.num) missing in File13n"; continue }
    $now = $cur[$l.num][$l.level]
    if (-not (FS-Same $now $l.expectedOld)) { $out += "$($l.num) L$($l.level) live=$now expectedOld=$($l.expectedOld)" }
  }
  , $out
}
