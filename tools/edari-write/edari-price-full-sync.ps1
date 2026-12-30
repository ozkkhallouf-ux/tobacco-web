#Requires -Version 7.0
param(
  [Parameter(Mandatory)][ValidateSet('Backup', 'Apply', 'Reconcile')][string]$Phase,
  [Parameter(Mandatory)][string]$PlanDir,       # holds final-plan.json + batch-NN.json (built from the site prices)
  [Parameter(Mandatory)][string]$DataPath,      # Edari data folder of the alias (copied by -Phase Backup)
  [Parameter(Mandatory)][string]$BackupRoot,    # new backups go to <BackupRoot>\pre-full-price-<utc>
  [string]$Alias = '',
  [string[]]$Excluded = @('240023', '19008', '1006'),   # items never written, whatever the plan says
  [string]$RunDir,                               # default <PlanDir>\run
  [string]$Writer = (Join-Path $PSScriptRoot 'edari-price-write.ps1'),
  [string]$StatsUrl = 'http://127.0.0.1:10088/stats.nxscript?index=25',
  [int]$FromBatch = 1,
  [switch]$IUnderstandThisWritesLive,  # required for -Phase Apply
  [string]$UseBackupDir,               # Backup: reuse an already verified copy (manifest all Match) ...
  [int64]$BackupBw = -1                # ... only if Blocks Written now == Blocks Written when it was copied
)
# Full price update Edari (File13n SellPr1 = wholesale, SellPr2 = half-wholesale/retail) from an approved plan.
#   -Phase Backup    : Edari client must be CLOSED and the server quiet. Copies DataPath (SHA256 per file, re-check),
#                      snapshots every File13n row (all columns), table row counts and Blocks Written; validates the
#                      plan (static + live drift). Reads only.
#   -Phase Apply     : the only phase that writes, and only through edari-price-write.ps1 (SellPr1 / SellPr2,
#                      one transaction per batch, re-read inside). After each batch: re-read ALL rows on a fresh
#                      connection; batch lines must equal the plan and nothing else may change. Any surprise => STOP.
#                      Ends with Reconcile.
#   -Phase Reconcile : read-only final comparison against the backup snapshot.
# Exit codes: 0 ok, 4 STOP (STOP-*.json written in RunDir), 5 reconcile not ok.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0
$script:FsCs = $null; $script:FsStatsUrl = $StatsUrl
. (Join-Path $PSScriptRoot 'edari-full-sync-lib.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
$script:FsCs = FS-ConnString $Alias

$AllowedLevels = @(1, 2)   # SellPr1 / SellPr2 only - never SellPr3..5 or any other column
$MaxBatch = 200
if (-not $RunDir) { $RunDir = Join-Path $PlanDir 'run' }
New-Item -ItemType Directory -Force $RunDir | Out-Null
$StatePath = Join-Path $RunDir 'state.json'
if (-not (Test-Path $Writer)) { throw "writer not found: $Writer" }
$plan = Get-Content (Join-Path $PlanDir 'final-plan.json') -Raw -Encoding UTF8 | ConvertFrom-Json

function Log([string]$m) { $line = "$((Get-Date).ToUniversalTime().ToString('o')) [$Phase] $m"; Write-Host $line; Add-Content (Join-Path $RunDir 'run.log') $line -Encoding utf8 }
function Stop-Run([string]$why, $detail) {
  $p = Join-Path $RunDir ("STOP-{0}.json" -f (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ'))
  $st = try { FS-Stats } catch { "stats unavailable: $($_.Exception.Message)" }
  FS-Save ([ordered]@{ phase = $Phase; reason = $why; detail = $detail; stats = $st }) $p
  Log "STOP: $why  -> $p"; exit 4
}
function Allowed-Map([object[]]$lines) { $m = @{}; foreach ($l in $lines) { $m["$($l.num)|SellPr$($l.level)"] = [double]$l.new }; $m }
function Assert-Batch([object[]]$lines, [string]$name) {
  # per-batch guard right before the writer: levels 1/2 only, no excluded item, size limit
  $bad = @()
  if ($lines.Count -gt $MaxBatch) { $bad += "$name has $($lines.Count) lines > $MaxBatch" }
  foreach ($l in $lines) {
    if ($AllowedLevels -notcontains [int]$l.level) { $bad += "$($l.num) level $($l.level) not allowed (1/2 only)" }
    if ($Excluded -contains [string]$l.num) { $bad += "$($l.num) is excluded" }
  }
  if ($bad.Count) { Stop-Run "batch $name rejected before writing" $bad }
}
function Validate-Plan([string]$out) {
  $chk = FS-CheckBatches $plan $PlanDir $Excluded $MaxBatch
  $drift = if ($chk.errors.Count -eq 0) { FS-Drift $chk.lines } else { @() }
  $res = [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); lines = @($chk.lines).Count; static_errors = $chk.errors; drift = $drift
    ok = ($chk.errors.Count -eq 0 -and @($drift).Count -eq 0) }
  FS-Save $res $out
  $res
}

if ($Phase -eq 'Backup') {
  $s = FS-Stats
  if ($s.edari.Count -gt 0) { Stop-Run 'Edari client (nprog*) is running - close Edari first' $s }
  if ($s.sessions -ne 0) { Stop-Run "server Sessions = $($s.sessions), expected 0" $s }
  Start-Sleep -Seconds 5
  $s2 = FS-Stats
  if ($s2.sessions -ne 0 -or $s2.edari.Count -gt 0 -or $s2.bw -ne $s.bw) { Stop-Run 'server not quiet (sessions / Edari / Blocks Written moved within 5 s)' @($s, $s2) }
  $site = Get-FileHash $plan.site_csv
  if ($site.Hash -ne $plan.site_csv_sha256) { Stop-Run 'site CSV changed since final-plan.json was built - rebuild the plan' @{ now = $site.Hash; plan = $plan.site_csv_sha256 } }

  if ($UseBackupDir) {
    if ($BackupBw -lt 0) { Stop-Run '-UseBackupDir needs -BackupBw (Blocks Written at copy time)' $null }
    $dst = $UseBackupDir; $ts = ($dst -replace '^.*pre-full-price-', '')
    $rows = @(Import-Csv "$dst-MANIFEST.csv" -Encoding UTF8)
    $srcNames = @(Get-ChildItem $DataPath -File | Sort-Object Name | ForEach-Object Name); $bad = @()
    if ((@($rows | ForEach-Object Name | Sort-Object) -join '|') -ne ($srcNames -join '|')) { $bad += 'file set differs from source' }
    foreach ($r in $rows) {
      if ($r.Match -ne 'True') { $bad += "$($r.Name) manifest Match=$($r.Match)" }
      $h = (Get-FileHash (Join-Path $dst $r.Name) -Algorithm SHA256).Hash
      if ($h -ne $r.CopySha256 -or $h -ne $r.SrcSha256) { $bad += "$($r.Name) copy hash now $h" }
      $r.Length = [int64]$r.Length
    }
    if (@(Get-ChildItem $dst -File).Count -ne $rows.Count) { $bad += 'extra/missing files in backup dir' }
    $s3 = FS-Stats
    if ($bad.Count -or $s3.bw -ne $BackupBw -or $s.bw -ne $BackupBw) { Stop-Run 'existing backup not reusable' @{ bad = $bad; bwAtCopy = $BackupBw; bwNow = $s3.bw } }
    Log "reusing verified backup $dst ($($rows.Count) files, hashes re-verified, Blocks Written $BackupBw unchanged)"
  } else {
    $ts = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
    New-Item -ItemType Directory -Force $BackupRoot | Out-Null
    $dst = Join-Path $BackupRoot "pre-full-price-$ts"
    New-Item -ItemType Directory -Path $dst | Out-Null
    Log "copying $DataPath -> $dst (Blocks Written=$($s.bw))"
    $sha = [Security.Cryptography.SHA256]::Create(); $rows = @()
    foreach ($f in Get-ChildItem $DataPath -File | Sort-Object Name) {
      $fs = [IO.FileStream]::new($f.FullName, 'Open', 'Read', 'ReadWrite, Delete'); $ms = [IO.MemoryStream]::new(); $fs.CopyTo($ms); $fs.Close()
      $bytes = $ms.ToArray(); $hSrc = [BitConverter]::ToString($sha.ComputeHash($bytes)).Replace('-', '')
      $out = Join-Path $dst $f.Name; [IO.File]::WriteAllBytes($out, $bytes); $hDst = (Get-FileHash $out -Algorithm SHA256).Hash
      $fs2 = [IO.FileStream]::new($f.FullName, 'Open', 'Read', 'ReadWrite, Delete'); $hSrc2 = [BitConverter]::ToString($sha.ComputeHash($fs2)).Replace('-', ''); $fs2.Close()
      $rows += [pscustomobject]@{ Name = $f.Name; Length = $bytes.Length; LastWriteUtc = $f.LastWriteTimeUtc.ToString('o'); SrcSha256 = $hSrc; CopySha256 = $hDst; SrcRecheckSha256 = $hSrc2; Match = ($hSrc -eq $hDst -and $hSrc -eq $hSrc2) }
    }
    Get-ChildItem $dst -File | ForEach-Object { $_.IsReadOnly = $true }
    $rows | Export-Csv "$dst-MANIFEST.csv" -NoTypeInformation -Encoding UTF8
    $s3 = FS-Stats
    $bad = @($rows | Where-Object { -not $_.Match } | ForEach-Object Name)
    $srcCount = @(Get-ChildItem $DataPath -File).Count
    if ($bad.Count -or $rows.Count -ne $srcCount -or $s3.bw -ne $s.bw -or $s3.edari.Count -gt 0) { Stop-Run 'backup verification failed (hash mismatch / file count / Blocks Written moved / Edari opened during copy)' @{ bad = $bad; files = $rows.Count; srcCount = $srcCount; bwBefore = $s.bw; bwAfter = $s3.bw } }
  }
  $bytesTotal = ($rows | Measure-Object Length -Sum).Sum
  Log "backup OK: $($rows.Count) files, $bytesTotal bytes, all SHA256 match, Blocks Written unchanged ($($s3.bw))"

  Log 'snapshot: all File13n rows / table counts (SELECT only)'
  $dump = FS-DumpFile13n; FS-Save $dump (Join-Path $RunDir 'snapshot-file13n.json')
  $prices = [ordered]@{}; foreach ($k in $dump.rows.Keys) { $r = $dump.rows[$k]; $prices[$k] = [ordered]@{ Seq = $r.Seq; SellPr1 = $r.SellPr1; SellPr2 = $r.SellPr2; SellPr3 = $r.SellPr3; SellPr4 = $r.SellPr4; SellPr5 = $r.SellPr5; rowSha = (FS-RowHash $r) } }
  FS-Save $prices (Join-Path $RunDir 'snapshot-prices.json')
  $counts = FS-TableCounts; FS-Save $counts (Join-Path $RunDir 'snapshot-table-counts.json')
  # in-process validation (no child script => no $LASTEXITCODE to read)
  $v = Validate-Plan (Join-Path $RunDir 'validate-at-backup.json')
  if (-not $v.ok) { Stop-Run 'plan validation: static errors or expectedOld drift at backup time' $v }
  $s4 = FS-Stats
  if ($s4.bw -ne $s.bw) { Stop-Run 'Blocks Written moved during the read-only snapshot' @{ before = $s.bw; after = $s4.bw } }
  FS-Save ([ordered]@{ alias = $Alias; backupDir = $dst; manifest = "$dst-MANIFEST.csv"; files = $rows.Count; bytes = $bytesTotal; bwAtBackup = $s.bw; backupAt = $ts
      siteCsvSha256 = $site.Hash; planBuiltUtc = $plan.built_utc; excluded = $Excluded; tableCounts = $counts; nextBatch = 1 }) $StatePath
  Log "READY. Backup dir: $dst. Edari may be reopened; next: -Phase Apply -IUnderstandThisWritesLive"
  exit 0
}

# ---------------- Apply / Reconcile need a completed backup ----------------
if (-not (Test-Path $StatePath)) { throw "no $StatePath - run -Phase Backup first" }
$state = Get-Content $StatePath -Raw -Encoding UTF8 | ConvertFrom-Json
if ($state.alias -ne $Alias) { throw "state.json is for alias '$($state.alias)', not '$Alias'" }
if (-not (Test-Path $state.backupDir) -or @(Get-ChildItem $state.backupDir -File).Count -ne $state.files) { throw "backup folder missing or incomplete: $($state.backupDir)" }
if ($state.planBuiltUtc -ne $plan.built_utc) { throw 'final-plan.json was rebuilt after the backup - take a new backup' }
$snap = Get-Content (Join-Path $RunDir 'snapshot-file13n.json') -Raw -Encoding UTF8 | ConvertFrom-Json -AsHashtable

function Reconcile {
  Log 'final reconciliation (SELECT only)'
  $now = FS-DumpFile13n; FS-Save $now (Join-Path $RunDir 'final-file13n.json')
  $problems = FS-CompareDumps $snap $now (Allowed-Map $plan.lines)
  $notNew = @(); foreach ($l in $plan.lines) { $v = [double]::Parse($now.rows[[string]$l.num]["SellPr$($l.level)"], $script:Inv); if (-not (FS-Same $v $l.new)) { $notNew += "$($l.num) L$($l.level) = $v (site $($l.new))" } }
  $counts = FS-TableCounts; $countDiff = @(); foreach ($k in $counts.Keys) { if ("$($counts[$k])" -ne "$($state.tableCounts.$k)") { $countDiff += "$k : $($state.tableCounts.$k) -> $($counts[$k])" } }
  $s = FS-Stats
  $res = [ordered]@{ at = (Get-Date).ToUniversalTime().ToString('o'); planLines = @($plan.lines).Count; linesEqualSite = @($plan.lines).Count - $notNew.Count; linesNotEqualSite = $notNew
    unexpectedChanges = $problems; tableCountChanges = $countDiff; blocksWrittenAtBackup = $state.bwAtBackup; blocksWrittenNow = $s.bw; blocksWrittenDelta = $s.bw - $state.bwAtBackup
    ok = ($problems.Count -eq 0 -and $notNew.Count -eq 0 -and $countDiff.Count -eq 0) }
  FS-Save $res (Join-Path $RunDir 'RECONCILE.json')
  Log "reconcile: equalSite=$($res.linesEqualSite)/$($res.planLines) unexpected=$($problems.Count) tableCountChanges=$($countDiff.Count) BW delta=$($res.blocksWrittenDelta) ok=$($res.ok)"
  if (-not $res.ok) { exit 5 }
}

if ($Phase -eq 'Reconcile') { Reconcile; exit 0 }

# ---------------- Apply ----------------
if (-not $IUnderstandThisWritesLive) { throw '-Phase Apply writes to live Edari: add -IUnderstandThisWritesLive' }
if ((Get-FileHash $plan.site_csv).Hash -ne $state.siteCsvSha256) { Stop-Run 'site CSV changed since backup/plan - rebuild plan' $null }
$chk = FS-CheckBatches $plan $PlanDir $Excluded $MaxBatch
if ($chk.errors.Count) { Stop-Run 'plan static check failed' $chk.errors }
$batches = @($plan.batches)
if ($FromBatch -lt 1 -or $FromBatch -gt $batches.Count) { throw "-FromBatch must be 1..$($batches.Count)" }
if ($FromBatch -ne $state.nextBatch) { throw "state.json says next batch is $($state.nextBatch), not $FromBatch" }
Log "apply: $($batches.Count) batches, from batch $FromBatch; backup $($state.backupDir); excluded $($Excluded -join ',')"
$prev = FS-DumpFile13n
# rows must still match the backup snapshot except plan lines already applied in earlier batches
$done = @(); for ($j = 0; $j -lt $FromBatch - 1; $j++) { $done += @(Get-Content (Join-Path $PlanDir $batches[$j].file) -Raw -Encoding UTF8 | ConvertFrom-Json) }
$pre = FS-CompareDumps $snap $prev (Allowed-Map $done)
if ($pre.Count) { Stop-Run 'live File13n differs from the backup snapshot before applying (someone edited cards?)' $pre }
for ($i = $FromBatch; $i -le $batches.Count; $i++) {
  $b = $batches[$i - 1]; $bf = Join-Path $PlanDir $b.file
  $lines = @(Get-Content $bf -Raw -Encoding UTF8 | ConvertFrom-Json)
  Assert-Batch $lines $b.file
  $bwBefore = (FS-Stats).bw
  $rep = Join-Path $RunDir ("report-{0}.json" -f [IO.Path]::GetFileNameWithoutExtension($b.file))
  Log "batch $($b.file): level $($b.level), $($lines.Count) lines -> writer"
  $code = Invoke-ChildScript $Writer @{ LiveAlias = $Alias; LivePlanFile = $bf; LiveLevels = $AllowedLevels; MaxBatch = $MaxBatch; Apply = $true; ReportPath = $rep }
  $r = if (Test-Path $rep) { Get-Content $rep -Raw -Encoding UTF8 | ConvertFrom-Json } else { $null }
  if ($code -ne 0 -or $null -eq $r -or $r.status -ne 'committed' -or -not $r.allVerified) { Stop-Run "writer failed on $($b.file) (exit $code, status $(if ($r) { $r.status }))" $r }
  $now = FS-DumpFile13n
  $problems = FS-CompareDumps $prev $now (Allowed-Map $lines)
  if ($problems.Count) { Stop-Run "post-batch check failed on $($b.file)" $problems }
  $state.nextBatch = $i + 1; FS-Save $state $StatePath
  Log "batch $($b.file) OK: committed, $($lines.Count) lines equal plan, no other change; Blocks Written $bwBefore -> $((FS-Stats).bw)"
  $prev = $now
}
Reconcile
Log 'DONE'
