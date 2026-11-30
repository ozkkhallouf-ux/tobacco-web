# PR #460 + #461 (main 826904d): replace ONLY tools\ameen-autoprint\invoice-html.js of
#   -Kind manual : C:\ProgramData\OZK\ManualA4Print\app (OZK2026 and OZKUSER)
#   -Kind drive  : C:\ProgramData\OZK\DriveArchive\app (OZK2026 only)
# Read-only for Ameen. Never prints. Fake-data page sweep before and after; automatic rollback.
# ASCII-only (PowerShell 5.1).
#   -Mode Check    : guards + sweep of the installed template, no writes
#   -Mode Install  : sweep before, backup, atomic replace, sweep after, rollback on any failure
#   -Mode Rollback : restore from -BackupDir
param(
  [Parameter(Mandatory=$true)][ValidateSet('manual','drive')][string]$Kind,
  [ValidateSet('Check','Install','Rollback')][string]$Mode = 'Check',
  [Parameter(Mandatory=$true)][string]$Stage,
  [string]$BackupDir = ''
)
$ErrorActionPreference = 'Stop'
$OldHash = 'B3BE8DE9885A384FAAEB4A1B5D575ACB4595759591EC9994BCD775134F874EF0'   # 0e2aa4d (#456)
$NewHash = '98D5E1CAA6ED053E1F95292DD557D7513CC9B247C28EF16A886340A09A1DB1F0'   # 826904d (#460 + #461)
$SweepHash = (Get-FileHash -Algorithm SHA256 -LiteralPath (Join-Path $Stage 'sweep-pages.js')).Hash
if ($Kind -eq 'manual') {
  $Root = 'C:\ProgramData\OZK\ManualA4Print'
  $ToolDir = Join-Path $Root 'app\tools\manual-a4-print'
  $Node = Join-Path $Root 'app\runtime\node.exe'
} else {
  $Root = 'C:\ProgramData\OZK\DriveArchive'
  $ToolDir = Join-Path $Root 'app\tools\drive-invoice-archive'
  $Node = (Get-Command node -ErrorAction Stop).Source
}
$Target = Join-Path $Root 'app\tools\ameen-autoprint\invoice-html.js'
$NewFile = Join-Path $Stage 'invoice-html.js'

function Out-Field([string]$k, $v) { Write-Output ("{0}: {1}" -f $k, $v) }
function Hash([string]$p) { (Get-FileHash -Algorithm SHA256 -LiteralPath $p).Hash }
function Stop-ToolServer {
  if ($Kind -ne 'manual') { return }
  $ids = @(Get-NetTCPConnection -LocalPort 47616 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
  if ($ids.Count -eq 0) { Out-Field 'SERVER' 'not running'; return }
  foreach ($id in $ids) {
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction SilentlyContinue
    if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -match 'server\.js' -and $p.ExecutablePath -like "$Root\*") {
      Stop-Process -Id $id -Force
      Out-Field 'SERVER' "stopped PID $id (restarts on next shortcut click)"
    } else { throw "STOP: port 47616 owned by an unexpected process (PID $id)" }
  }
}
# Returns hashtable: line-label -> int[] pages, plus QTYROW/FONT flags. Fake data only.
function Sweep([string]$tag) {
  $ErrorActionPreference = 'Continue'   # node stderr must not abort the sweep under 'Stop'
  $out = Join-Path $env:TEMP ("pr461-sweep-$Kind-$tag-" + [guid]::NewGuid().ToString('N'))
  $lines = & $Node (Join-Path $Stage 'sweep-pages.js') $Kind $ToolDir $out 2>&1 | ForEach-Object { "$_" }
  Remove-Item -LiteralPath $out -Recurse -Force -ErrorAction SilentlyContinue
  $res = @{}
  foreach ($l in $lines) {
    Write-Host ("SWEEP_{0}: {1}" -f $tag, $l)
    if ($l -match '^SWEEP (\w+ u\d): ([\d,]+)$') { $res[$Matches[1]] = @($Matches[2].Split(',') | ForEach-Object { [int]$_ }) }
  }
  $res['__qty'] = [bool]($lines -contains 'QTYROW ok')
  $res['__font'] = [bool]($lines -contains 'FONT ok')
  return $res
}

$hostName = $env:COMPUTERNAME
if ($hostName -notin @('OZK2026','OZKUSER')) { throw "STOP: unexpected host $hostName" }
if ($Kind -eq 'drive' -and $hostName -ne 'OZK2026') { throw 'STOP: drive archive lives on OZK2026 only' }
Out-Field 'HOST' $hostName
Out-Field 'KIND' $Kind
Out-Field 'SWEEP_SCRIPT_HASH' $SweepHash
if (-not (Test-Path -LiteralPath $Target)) { throw "STOP: target missing $Target" }
$cur = Hash $Target
Out-Field 'TARGET_HASH' $cur

if ($Mode -eq 'Rollback') {
  $bak = Join-Path $BackupDir 'invoice-html.js'
  if ((Hash $bak) -ne $OldHash) { throw 'STOP: backup hash is not the #456 template' }
  Copy-Item -LiteralPath $bak -Destination $Target -Force
  Out-Field 'ROLLBACK_HASH' (Hash $Target)
  Stop-ToolServer
  Out-Field 'RESULT' 'ROLLED_BACK'
  return
}

if ($cur -eq $NewHash) { Out-Field 'RESULT' 'ALREADY_INSTALLED'; return }
if ($cur -ne $OldHash) { throw 'STOP: installed template is not the expected #456 version' }
if ((Hash $NewFile) -ne $NewHash) { throw 'STOP: staged file hash mismatch' }
Out-Field 'STAGED_HASH' 'OK'
$before = Sweep 'BEFORE'
if (-not $before['__qty'] -or -not $before['__font'] -or $before.Count -lt 5) { throw 'STOP: sweep of the installed template failed (nothing replaced)' }
if ($Mode -eq 'Check') { Out-Field 'RESULT' 'CHECK_OK'; return }

$stamp = (Get-Date).ToUniversalTime().ToString("yyyyMMdd'T'HHmmss'Z'")
$bakDir = Join-Path $Root "backup-$stamp-pr461"
New-Item -ItemType Directory -Path $bakDir | Out-Null
Copy-Item -LiteralPath $Target -Destination (Join-Path $bakDir 'invoice-html.js')
if ((Hash (Join-Path $bakDir 'invoice-html.js')) -ne $OldHash) { throw 'STOP: backup verify failed (nothing replaced)' }
Out-Field 'BACKUP' $bakDir

$tmp = "$Target.pr461.tmp"
Copy-Item -LiteralPath $NewFile -Destination $tmp -Force
if ((Hash $tmp) -ne $NewHash) { Remove-Item -LiteralPath $tmp -Force; throw 'STOP: temp copy hash mismatch (nothing replaced)' }
Copy-Item -LiteralPath $tmp -Destination $Target -Force   # PS 5.1 turns $null into '' so File.Replace failed
Remove-Item -LiteralPath $tmp -Force
function Restore([string]$why) {
  Copy-Item -LiteralPath (Join-Path $bakDir 'invoice-html.js') -Destination $Target -Force
  Stop-ToolServer
  Out-Field 'RESTORED_HASH' (Hash $Target)
  throw "STOP: $why - backup restored"
}
if ((Hash $Target) -ne $NewHash) { Restore 'post-install hash mismatch' }
Out-Field 'INSTALLED_HASH' (Hash $Target)

$after = Sweep 'AFTER'
if (-not $after['__qty'] -or -not $after['__font']) { Restore 'sweep after install: QTYROW or FONT failed' }
foreach ($k in @($before.Keys | Where-Object { $_ -notlike '__*' })) {
  $b = $before[$k]; $a = $after[$k]
  if (-not $a -or $a.Count -ne $b.Count) { Restore "sweep after install: line $k missing" }
  for ($i = 0; $i -lt $b.Count; $i++) {
    if ($a[$i] -gt $b[$i]) { Restore ("sweep after install: {0} items={1} pages {2} > {3}" -f $k, ($i + 1), $a[$i], $b[$i]) }
  }
}
Out-Field 'SWEEP_COMPARE' 'PASS (no layout gained a page)'
Stop-ToolServer
Out-Field 'RESULT' 'INSTALLED'
Out-Field 'ROLLBACK' ("pr461-deploy.ps1 -Kind $Kind -Mode Rollback -Stage `"$Stage`" -BackupDir `"$bakDir`"")
