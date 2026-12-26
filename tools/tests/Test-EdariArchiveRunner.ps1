#Requires -Version 5.1
# ============================================================
# Test-EdariArchiveRunner.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Behavioural test for tools/edari-read/run-edari-archive.ps1, the scheduled
# cycle of the Edari document archive (stuck-cycle protection, 2026-12-19):
#   1. a normal cycle exits 0, status records the success, no alert;
#   2. late documents in the worker's "backlog" output -> one alert naming them;
#   3. failures: non-zero exit every time, one alert after -FailAlertAfter in a
#      row, then one "recovered" alert on the next success;
#   4. a worker that never returns -> its process tree is stopped at
#      -CycleTimeoutSeconds, exit 124, timeout alert, the lock is free again;
#   5. a stuck holder of runner.lock (a process running run-edari-archive.ps1,
#      older than -StaleLockMinutes) -> stopped, lock released, the cycle runs,
#      stuck + recovered alerts;
#   6. a young holder -> BUSY, exit 0, left running, no alert;
#   7. a holder that is not an archive process -> never stopped: BUSY first,
#      then exit 3 with an alert once it lasts -StaleLockMinutes (a skipped
#      cycle is never reported as success);
#   8. side steps (staff bot, expense alerts): off without their files; run even
#      when the main worker fails; never change the cycle's exit code; expense
#      notices are sent once per 30 minutes; staff failures alert after ten.
# node is a fake .cmd running a tiny JS stand-in, the snapshot and the Telegram
# notify script are fakes too: no Edari, no network, no Supabase, no Telegram.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-EdariArchiveRunner.ps1
# ============================================================
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$wrapper = Join-Path $repoRoot 'tools\edari-read\run-edari-archive.ps1'
$psExe = (Get-Process -Id $PID).Path

$failures = New-Object System.Collections.ArrayList
function Add-Failure([string]$m) { [void]$failures.Add($m); Write-Host "  FAIL: $m" -ForegroundColor Red }
function Add-Pass([string]$m) { Write-Host "  ok  : $m" -ForegroundColor Green }
function Assert-True([bool]$Condition, [string]$Message) { if ($Condition) { Add-Pass $Message } else { Add-Failure $Message } }

$base = Join-Path ([IO.Path]::GetTempPath()) ('ozk-edari-archive-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $base -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

$fakeSnap = Join-Path $base 'fake-snapshot.ps1'
[IO.File]::WriteAllText($fakeSnap, @'
param([string]$Alias, [string]$Profile, [string]$OutRoot)
$d = Join-Path $OutRoot ('snap-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
New-Item -ItemType Directory -Path $d -Force | Out-Null
Set-Content -LiteralPath (Join-Path $d 'manifest.json') -Value '{"profile":"full"}'
Write-Output $d
'@, $utf8)

# Fake worker. --check-modes -> archive produce. --snap -> by MODE: ok | backlog | fail | hang.
$fakeJs = Join-Path $base 'fake-archive.js'
[IO.File]::WriteAllText($fakeJs, @'
const fs = require("fs"), path = require("path");
const argv = process.argv.slice(2);
const dir = path.dirname(process.argv[1]);
if (argv.includes("--check-modes")) { console.log(JSON.stringify({ modesState: "ok", archive: "produce", telegram: "produce" })); process.exit(0); }
const script = path.basename(argv[0] || "");
if (script === "edari-archive-staff.js" || script === "edari-expense-alerts.js") {
  fs.appendFileSync(path.join(dir, "side.txt"), script + "\n");
  if (script === "edari-expense-alerts.js") { console.log(JSON.stringify({ status: "ok", notices: [{ key: "edari-expense-new-2026-1-abc", text: "expense" }] })); process.exit(0); }
  const sm = fs.readFileSync(path.join(dir, "staff-mode.txt"), "utf8").trim();
  if (sm === "crash") { console.error("staff: boom"); process.exit(1); }
  console.log(JSON.stringify({ status: sm }));
  process.exit(0);
}
const mode = fs.readFileSync(path.join(dir, "mode.txt"), "utf8").trim();
fs.writeFileSync(path.join(dir, "worker.pid"), String(process.pid));
if (mode === "fail") { console.error("edari-archive: drive exploded"); process.exit(1); }
if (mode === "hang") { setInterval(() => {}, 1000); return; }
const backlog = mode === "backlog"
  ? { count: 2, oldestMinutes: 40, lateMinutes: 15, items: [{ number: "7265", stage: "uploaded" }, { number: "7264", stage: "pending" }] }
  : { count: 0, oldestMinutes: 0, lateMinutes: 15, items: [] };
console.log(JSON.stringify({ status: "ok", mode: "live", backlog }));
'@, $utf8)
$fakeNode = Join-Path $base 'fake-node.cmd'
[IO.File]::WriteAllText($fakeNode, ('@echo off' + "`r`n" + 'node "' + $fakeJs + '" %*' + "`r`n" + 'exit /b %ERRORLEVEL%' + "`r`n"), (New-Object System.Text.ASCIIEncoding))

# Fake notify: records each alert (key and message) instead of reaching Telegram.
$alertsFile = Join-Path $base 'alerts.jsonl'
$fakeNotify = Join-Path $base 'fake-notify.ps1'
[IO.File]::WriteAllText($fakeNotify, (@'
param([string]$Message, [string]$EventType, [string]$DedupeKey, [int]$DedupeMinutes)
$line = (@{ key = $DedupeKey; minutes = $DedupeMinutes; type = $EventType; message = $Message } | ConvertTo-Json -Compress)
[IO.File]::AppendAllText('ALERTS', $line + "`n", (New-Object System.Text.UTF8Encoding($false)))
'@).Replace('ALERTS', $alertsFile), $utf8)

# A stand-in for a stuck cycle: a script named run-edari-archive.ps1 that holds the lock.
$holderDir = Join-Path $base 'holder'
New-Item -ItemType Directory -Path $holderDir -Force | Out-Null
$holderScript = Join-Path $holderDir 'run-edari-archive.ps1'
[IO.File]::WriteAllText($holderScript, @'
param([string]$LockPath)
$h = [IO.File]::Open($LockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
Start-Sleep -Seconds 600
'@, $utf8)

$modeFile = Join-Path $base 'mode.txt'
function Set-Mode([string]$m) { [IO.File]::WriteAllText($modeFile, $m, $utf8) }
function Read-Alerts { if (Test-Path -LiteralPath $alertsFile) { return @([IO.File]::ReadAllLines($alertsFile, [Text.Encoding]::UTF8) | ForEach-Object { $_ | ConvertFrom-Json }) } return @() }
function Clear-Alerts { if (Test-Path -LiteralPath $alertsFile) { Remove-Item -LiteralPath $alertsFile -Force } }
function Read-Log([string]$StateDir) {
    $f = @(Get-ChildItem -LiteralPath $StateDir -Filter 'runner-*.log' -ErrorAction SilentlyContinue)
    if ($f.Count -eq 0) { return '' }
    return [IO.File]::ReadAllText($f[0].FullName)
}
function Read-Status([string]$StateDir) { return ([IO.File]::ReadAllText((Join-Path $StateDir 'runner-status.json'))) | ConvertFrom-Json }
function New-State([string]$Name) { $d = Join-Path $base $Name; New-Item -ItemType Directory -Path $d -Force | Out-Null; return $d }
function Invoke-Runner([string]$StateDir, [string[]]$Extra) {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $a = @('-StateDir', $StateDir, '-NodeExe', $fakeNode, '-SnapshotScript', $fakeSnap, '-NotifyScript', $fakeNotify, '-ExpectedHost', $env:COMPUTERNAME, '-EnvFile', (Join-Path $base 'none.env')) + @($Extra)
    $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File $wrapper @a 2>&1 | ForEach-Object { [string]$_ }
    return @{ Code = $LASTEXITCODE; Out = ($out -join "`n") }
}
function Start-Holder([string]$StateDir) {
    $p = Start-Process -FilePath $psExe -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $holderScript + '" -LockPath "' + (Join-Path $StateDir 'runner.lock') + '"') -PassThru -WindowStyle Hidden
    for ($i = 0; $i -lt 40; $i++) {
        Start-Sleep -Milliseconds 250
        try { $t = [IO.File]::Open((Join-Path $StateDir 'runner.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None); $t.Dispose() } catch { return $p }
    }
    throw 'holder did not take the lock'
}
function Test-Alive([int]$ProcessId) { return [bool](Get-Process -Id $ProcessId -ErrorAction SilentlyContinue) }

try {
    Write-Host '1. normal cycle'
    $s1 = New-State 'state1'
    Set-Mode 'ok'; Clear-Alerts
    $r = Invoke-Runner $s1 @()
    Assert-True ($r.Code -eq 0) "ok cycle exits 0 (got $($r.Code)) $($r.Out)"
    $st = Read-Status $s1
    Assert-True ([int]$st.consecutiveFailures -eq 0 -and [string]$st.lastSuccessAt -ne '') 'status records the success'
    Assert-True (@(Read-Alerts).Count -eq 0) 'no alert for a normal cycle'

    Write-Host '2. late documents -> backlog alert'
    Set-Mode 'backlog'; Clear-Alerts
    $r = Invoke-Runner $s1 @()
    $al = @(Read-Alerts)
    Assert-True ($r.Code -eq 0) "backlog cycle still exits 0 (got $($r.Code))"
    Assert-True ($al.Count -eq 1 -and [string]$al[0].key -eq 'edari-archive-backlog-7264-7265') "one backlog alert keyed by its numbers ($(@($al | ForEach-Object { $_.key }) -join ','))"
    Assert-True ($al.Count -eq 1 -and [string]$al[0].message -match '7265' -and [string]$al[0].message -match '7264') 'the alert names the late documents'
    Assert-True ((Read-Log $s1) -match 'BACKLOG count=2') 'backlog is logged'

    Write-Host '3. failures -> alert after FailAlertAfter, then recovered'
    $s3 = New-State 'state3'
    Set-Mode 'fail'; Clear-Alerts
    $codes = @()
    for ($i = 0; $i -lt 3; $i++) { $codes += (Invoke-Runner $s3 @('-FailAlertAfter', '3')).Code }
    Assert-True (@($codes | Where-Object { $_ -eq 0 }).Count -eq 0) "every failed cycle exits non-zero ($($codes -join ','))"
    $al = @(Read-Alerts)
    Assert-True ($al.Count -eq 1 -and [string]$al[0].key -eq 'edari-archive-failing') 'one failing alert, on the third failure'
    Assert-True ([int](Read-Status $s3).consecutiveFailures -eq 3) 'three consecutive failures recorded'
    Set-Mode 'ok'; Clear-Alerts
    $r = Invoke-Runner $s3 @('-FailAlertAfter', '3')
    $al = @(Read-Alerts)
    Assert-True ($r.Code -eq 0 -and $al.Count -eq 1 -and [string]$al[0].key -like 'edari-archive-recovered-*') 'success after the alert -> one recovered alert'
    Assert-True ([int](Read-Status $s3).consecutiveFailures -eq 0) 'success resets the counter'

    Write-Host '4. worker never returns -> timeout'
    $s4 = New-State 'state4'
    Set-Mode 'hang'; Clear-Alerts
    $t0 = Get-Date
    $r = Invoke-Runner $s4 @('-CycleTimeoutSeconds', '5')
    $secs = ((Get-Date) - $t0).TotalSeconds
    Assert-True ($r.Code -eq 124) "timed-out cycle exits 124 (got $($r.Code)) $($r.Out)"
    Assert-True ($secs -lt 60) "the runner did not hang ($([int]$secs)s)"
    $wpid = [int]([IO.File]::ReadAllText((Join-Path $base 'worker.pid')))
    Assert-True (-not (Test-Alive $wpid)) 'the hung worker process was stopped'
    $al = @(Read-Alerts)
    Assert-True ($al.Count -eq 1 -and [string]$al[0].key -eq 'edari-archive-timeout') 'timeout alert sent at once'
    Assert-True ([int](Read-Status $s4).consecutiveFailures -eq 1) 'timeout recorded as a failure'
    Set-Mode 'ok'; Clear-Alerts
    $r = Invoke-Runner $s4 @()
    Assert-True ($r.Code -eq 0 -and $r.Out -notmatch 'BUSY') 'the lock is free after the timeout'

    Write-Host '5. stuck holder -> stopped, lock released, cycle runs'
    $s5 = New-State 'state5'
    Set-Mode 'ok'; Clear-Alerts
    $holder = Start-Holder $s5
    Start-Sleep -Seconds 2
    $r = Invoke-Runner $s5 @('-StaleLockMinutes', '0.02')
    Assert-True ($r.Code -eq 0 -and $r.Out -notmatch 'BUSY|STUCK') "stuck lock recovered and cycle ran (got $($r.Code)) $($r.Out)"
    Start-Sleep -Milliseconds 500
    Assert-True (-not (Test-Alive $holder.Id)) 'the stuck holder was stopped'
    $keys = @(Read-Alerts | ForEach-Object { [string]$_.key })
    Assert-True (($keys -contains 'edari-archive-stuck') -and @($keys | Where-Object { $_ -like 'edari-archive-recovered-*' }).Count -eq 1) "stuck then recovered alerts ($($keys -join ','))"
    Assert-True ((Read-Log $s5) -match ('KILL stuck runner pid=' + $holder.Id)) 'the stopped process is logged with its pid'
    Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue # isolation if the check above failed

    Write-Host '6. young holder -> BUSY, untouched'
    $s6 = New-State 'state6'
    Clear-Alerts
    $holder = Start-Holder $s6
    try {
        $r = Invoke-Runner $s6 @('-StaleLockMinutes', '10')
        Assert-True ($r.Code -eq 0 -and $r.Out -match 'BUSY') "young holder -> BUSY exit 0 (got $($r.Code))"
        Assert-True (Test-Alive $holder.Id) 'a young holder is left running'
        Assert-True (@(Read-Alerts).Count -eq 0) 'no alert for a normal overlap'
    } finally { Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue }

    Write-Host '7. holder that is not ours -> never stopped, failure once it lasts'
    $s7 = New-State 'state7'
    Clear-Alerts
    $held = [IO.File]::Open((Join-Path $s7 'runner.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        $r = Invoke-Runner $s7 @('-StaleLockMinutes', '0.02')
        Assert-True ($r.Code -eq 0 -and $r.Out -match 'BUSY') "first sight of an unknown holder -> BUSY (got $($r.Code))"
        Start-Sleep -Seconds 2
        $r = Invoke-Runner $s7 @('-StaleLockMinutes', '0.02')
        Assert-True ($r.Code -eq 3 -and $r.Out -match 'STUCK') "unknown holder past the limit -> exit 3, not success (got $($r.Code))"
        $al = @(Read-Alerts)
        Assert-True ($al.Count -eq 1 -and [string]$al[0].key -eq 'edari-archive-stuck-failed') 'stuck-failed alert sent'
        Assert-True ([int](Read-Status $s7).consecutiveFailures -ge 1) 'skipped cycle recorded as a failure'
        Assert-True ($true) 'the test process holding the lock was not stopped'
    } finally { $held.Dispose() }

    Write-Host '8. side steps never affect the cycle'
    $s8 = New-State 'state8'
    $sideFile = Join-Path $base 'side.txt'
    $staffMode = Join-Path $base 'staff-mode.txt'
    function Read-Side { if (Test-Path -LiteralPath $sideFile) { return @([IO.File]::ReadAllLines($sideFile)) } return @() }
    Assert-True (@(Read-Side).Count -eq 0) 'without their files neither side step ever ran'
    [IO.File]::WriteAllText((Join-Path $s8 'staff-config.json'), '{"enabled":true}', $utf8)
    [IO.File]::WriteAllText((Join-Path $s8 'expense-alerts.flag'), '', $utf8)
    [IO.File]::WriteAllText($staffMode, 'crash', $utf8)
    Set-Mode 'ok'; Clear-Alerts
    $r = Invoke-Runner $s8 @()
    $al = @(Read-Alerts)
    Assert-True ($r.Code -eq 0 -and [int](Read-Status $s8).consecutiveFailures -eq 0) "a crashed staff step leaves the cycle successful (got $($r.Code)) $($r.Out)"
    Assert-True ($al.Count -eq 1 -and [string]$al[0].key -eq 'edari-expense-new-2026-1-abc' -and [int]$al[0].minutes -eq 10080) 'the expense notice went to the owner notify script'
    Set-Mode 'fail'; [IO.File]::WriteAllText($staffMode, 'ok', $utf8)
    $r = Invoke-Runner $s8 @()
    Assert-True ($r.Code -eq 1) "main failure still exits 1 (got $($r.Code))"
    Assert-True (@(Read-Side | Where-Object { $_ -eq 'edari-archive-staff.js' }).Count -eq 2) 'the staff step ran although the main worker failed'
    Assert-True (@(Read-Alerts).Count -eq 1) 'the same expense notice is not sent again within 30 minutes'
    Assert-True (-not (Test-Path -LiteralPath (Join-Path $s8 'staff-failures.txt'))) 'a good staff step resets its failure counter'
    Set-Mode 'ok'; [IO.File]::WriteAllText($staffMode, 'offline', $utf8)
    [IO.File]::WriteAllText((Join-Path $s8 'staff-failures.txt'), '9', $utf8)
    $r = Invoke-Runner $s8 @()
    Assert-True ($r.Code -eq 0 -and @(Read-Alerts | Where-Object { [string]$_.key -eq 'edari-staff-bot-failing' }).Count -eq 1) 'the tenth consecutive staff failure alerts the owner'

    Write-Host '9. the real notify script reads tools/.env under -File, and a skipped send is logged'
    # 2026-12-23: $PSScriptRoot is empty in param() defaults under powershell.exe -File (5.1), so .env was never read
    # and every runner alert was skipped silently. Nothing leaves this machine: the URL is a closed local port.
    $toolsDir = Join-Path $base 'tools'
    New-Item -ItemType Directory -Path $toolsDir -Force | Out-Null
    $realNotify = Join-Path $toolsDir 'send-telegram-notification.ps1'
    Copy-Item -LiteralPath (Join-Path $repoRoot 'tools/send-telegram-notification.ps1') -Destination $realNotify
    $names = @('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'TOBACCO_SUPABASE_PUBLIC_KEY')
    $saved = @{}
    foreach ($n in $names) { $saved[$n] = [Environment]::GetEnvironmentVariable($n, 'Process'); [Environment]::SetEnvironmentVariable($n, $null, 'Process') }
    try {
        [IO.File]::WriteAllText((Join-Path $toolsDir '.env'), "SUPABASE_URL=http://127.0.0.1:9`nSUPABASE_SERVICE_KEY=fake-key`n", $utf8)
        $out = (& $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $realNotify -Message 'x' -EventType 'test' | Out-String)
        Assert-True ($out -match 'TELEGRAM-NOTIFY FAILED') "credentials come from .env beside the script ($($out.Trim()))"
        Remove-Item -LiteralPath (Join-Path $toolsDir '.env') -Force
        $s9 = New-State 'state9'
        [IO.File]::WriteAllText((Join-Path $s9 'expense-alerts.flag'), '', $utf8)
        $fakeNotify = $realNotify
        Set-Mode 'ok'
        $r = Invoke-Runner $s9 @()
        Assert-True ($r.Code -eq 0 -and (Read-Log $s9) -match 'WARN alert not sent: TELEGRAM-NOTIFY SKIPPED') "a skipped alert is logged as WARN (got $($r.Code))"
    } finally { foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $saved[$n], 'Process') } }
} finally {
    Get-CimInstance Win32_Process -Filter "Name='powershell.exe' OR Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object { [string]$_.CommandLine -like ('*' + $base + '*') } |
        ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
    Write-Host ("FAILED: {0} check(s)" -f $failures.Count) -ForegroundColor Red
    exit 1
}
Write-Host 'Edari archive runner: all checks passed' -ForegroundColor Green
exit 0
