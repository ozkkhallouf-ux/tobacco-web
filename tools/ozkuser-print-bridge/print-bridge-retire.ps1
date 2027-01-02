# print-bridge-retire.ps1 - find what connects OZKUSER to the Ameen database and switch off the old
# "OZK Print Bridge" (it reads Ameen for new retail invoices; Edari printing does not go through it).
#   Audit    (default) read only: connections, process chain, tasks, logon programs, tool health.
#   Disable  exports the bridge task XML, disables that task, stops its processes. No file is deleted.
#   Verify   read only: after Disable, and again after a restart of the PC.
#   Rollback restores the task state recorded by the last Disable.
# Never touches: OZK Cashier Reprint Agent, sshd, Manual A4, the printers, Edari. ASCII only (PowerShell 5.1).
[CmdletBinding()]
param([ValidateSet('Audit', 'Disable', 'Verify', 'Rollback')][string]$Mode = 'Audit')
$ErrorActionPreference = 'Stop'
if ($env:COMPUTERNAME -ne 'OZKUSER') { throw 'run this on OZKUSER only - nothing changed' }
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) { throw 'not elevated - open PowerShell as administrator - nothing changed' }
if ($Mode -in 'Audit', 'Verify') { $ErrorActionPreference = 'Continue' }
$base = 'C:\ProgramData\OZK\AmeenDisable'
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$script:out = New-Object System.Collections.ArrayList
function Say([string]$s) { [void]$script:out.Add($s); Write-Host $s }
# Never print argument values: only file paths and parameter names.
$rx = '(?:[A-Za-z]:|%[A-Za-z]+%)\\(?:(?!\s+[-/])[^"''|<>=;\r\n])+?\.(?:ps1|vbs|bat|cmd|js|exe)\b'
function Safe([string]$t) {
  $f = @([regex]::Matches($t, $rx, 'IgnoreCase') | ForEach-Object { $_.Value } | Select-Object -Unique)
  $n = @([regex]::Matches($t, '(?<=\s)-[A-Za-z][A-Za-z0-9]{0,40}(?=\s|$)') | ForEach-Object { $_.Value } | Select-Object -Unique)
  '[' + ($f -join '; ') + '] ' + ($n -join ' ')
}
# Text of a task's actions plus the text of any vbs/bat/cmd wrapper it starts.
function TaskText($t) {
  $s = (@($t.Actions | ForEach-Object { [string]$_.Execute + ' ' + [string]$_.Arguments }) -join ' ')
  foreach ($m in [regex]::Matches($s, $rx, 'IgnoreCase')) {
    $p = [Environment]::ExpandEnvironmentVariables($m.Value)
    if ($p -match '\.(vbs|bat|cmd)$' -and (Test-Path -LiteralPath $p)) { $s += ' ' + [IO.File]::ReadAllText($p) }
  }
  $s
}
function BridgeTasks {
  @(Get-ScheduledTask | Where-Object {
    $_.TaskPath -notlike '\Microsoft\*' -and $_.TaskName -notmatch 'Reprint' -and $(
      $x = TaskText $_
      $x -match 'ozk-print-bridge(-watchdog)?\.ps1' -and $x -notmatch 'CashierReprint|ManualA4Print')
  })
}
function BridgeProcs {
  @(Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -match '^(powershell|pwsh|wscript|cscript)\.exe$' -and
    $_.CommandLine -match 'ozk-print-bridge(-watchdog|-hidden)?(\.generated)?\.(ps1|vbs)' -and $_.CommandLine -notmatch 'CashierReprint|ManualA4Print|PrintInvoice' })
}
$hosts = @('192.168.1.200', '100.111.113.223')
foreach ($h in 'OZK2026', 'OZK-TOBACCO') { try { $hosts += @([Net.Dns]::GetHostAddresses($h) | ForEach-Object { $_.IPAddressToString }) } catch { Write-Verbose "${h}: not resolved" } }
$hosts = @($hosts | Select-Object -Unique)
# Every process that talks to the server or to a SQL port, sampled every 2 seconds.
function Watch([int]$Seconds) {
  $seen = @{}; $end = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $end) {
    foreach ($c in @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { ($hosts -contains $_.RemoteAddress -or $_.RemotePort -eq 1433) -and $_.RemotePort -ne 0 -and $_.OwningProcess -gt 4 })) {
      $k = '{0}|{1}|{2}' -f $c.OwningProcess, $c.RemoteAddress, $c.RemotePort
      if (-not $seen[$k]) { $seen[$k] = [pscustomobject]@{ Id = [int]$c.OwningProcess; Remote = "$($c.RemoteAddress):$($c.RemotePort)"; Local = $c.LocalPort; Since = $c.CreationTime; Hits = 0 } }
      $seen[$k].Hits++
    }
    Start-Sleep -Seconds 2
  }
  $seen.Values
}
function ShowWatch([int]$Seconds) {
  Say "== connections to the server / SQL during $Seconds s (hosts: $($hosts -join ', '))"
  $w = @(Watch $Seconds); if (-not $w.Count) { Say '  none' }
  $pr = @{}; Get-CimInstance Win32_Process | ForEach-Object { $pr[[int]$_.ProcessId] = $_ }
  foreach ($r in $w) {
    Say ("  -> {0} localport={1} samples={2} opened={3}" -f $r.Remote, $r.Local, $r.Hits, $r.Since)
    $i = $r.Id
    for ($d = 0; $d -lt 5 -and $pr[$i]; $d++) {
      $p = $pr[$i]; $o = try { (Invoke-CimMethod -InputObject $p -MethodName GetOwner -ErrorAction Stop).User } catch { '?' }
      Say ("     {0}pid={1} {2} | {3} | user={4} | started={5} | {6}" -f ('^ ' * $d), $i, $p.Name, $p.ExecutablePath, $o, $p.CreationDate, (Safe ([string]$p.CommandLine)))
      $i = [int]$p.ParentProcessId
    }
    foreach ($s in @(Get-CimInstance Win32_Service -Filter "ProcessId=$($r.Id)")) { Say ("     service: {0} | {1} | {2}" -f $s.Name, $s.State, $s.StartMode) }
  }
  $script:sql = @($w | Where-Object { $_.Remote -match ':1433$' })
}
function BridgeLog {
  Say '== old print bridge: what it did (event names, counts and last time only)'
  $files = @(Get-ChildItem 'C:\ProgramData\OZK-TOBACCO\PrintBridge\logs\events.jsonl', 'C:\Users\*\AppData\Local\OZK-TOBACCO\PrintBridge\logs\events.jsonl' -File -ErrorAction SilentlyContinue)
  if (-not $files.Count) { Say '  no log found' }
  foreach ($f in $files) {
    Say ("  {0} | {1:N1} MB | written {2:o}" -f $f.FullName, ($f.Length / 1MB), $f.LastWriteTime)
    $fs = New-Object IO.FileStream($f.FullName, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
    try {
      if ($fs.Length -gt 20MB) { [void]$fs.Seek(-20MB, [IO.SeekOrigin]::End) }
      $rd = New-Object IO.StreamReader($fs, [Text.Encoding]::UTF8); $n = @{}; $last = @{}
      while ($null -ne ($l = $rd.ReadLine())) {
        $e = [regex]::Match($l, '"(?:event|type|kind|status|result)":"([A-Za-z0-9_.-]{1,60})"'); if (-not $e.Success) { continue }
        $k = $e.Groups[1].Value; $n[$k] = 1 + [int]$n[$k]
        $t = [regex]::Match($l, '"[A-Za-z]*(?:[Aa]t|[Tt]ime|Utc)[A-Za-z]*":"(\d{4}-\d\d-\d\dT[\d:]{8})'); if ($t.Success) { $last[$k] = $t.Groups[1].Value }
      }
      foreach ($k in ($n.Keys | Sort-Object)) { Say ("    {0} x{1} last={2}" -f $k, $n[$k], $last[$k]) }
    } finally { $fs.Dispose() }
  }
}
function Health {
  Say '== parts that must keep working'
  Get-ScheduledTask | Where-Object { $_.TaskName -match 'Cashier Reprint|Edari|A4|Canon' } | ForEach-Object { Say ("  task {0} = {1}" -f $_.TaskName, $_.State) }
  foreach ($n in 'Spooler', 'sshd') { $s = Get-Service $n -ErrorAction SilentlyContinue; if ($s) { Say ("  service {0} = {1}" -f $n, $s.Status) } else { Say "  service $n = missing" } }
  foreach ($p in @(Get-Printer -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'XP|Canon' })) { Say ("  printer {0} = {1} port={2}" -f $p.Name, $p.PrinterStatus, $p.PortName) }
  $a = 'C:\ProgramData\OZK\CashierReprint\app\cashier-reprint.ps1'
  if (Test-Path -LiteralPath $a) {
    $ErrorActionPreference = 'Continue'
    $h = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $a -Mode Health -Root 'C:\ProgramData\OZK\CashierReprint' 2>&1
    Say ("  cashier reprint Health exit={0}" -f $LASTEXITCODE); $h | ForEach-Object { Say ('    ' + $_) }
  }
}
Say ("== OZKUSER $Mode at $(Get-Date -Format o) user=$env:USERNAME boot=$((Get-CimInstance Win32_OperatingSystem).LastBootUpTime.ToString('o'))")

if ($Mode -eq 'Audit') {
  ShowWatch 60
  Say '== old print bridge: tasks'
  BridgeTasks | ForEach-Object { $i = $_ | Get-ScheduledTaskInfo; Say ("  {0}{1} | {2} | last={3} result={4} | {5} | {6}" -f $_.TaskPath, $_.TaskName, $_.State, $i.LastRunTime, $i.LastTaskResult, (@($_.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace 'MSFT_Task', '' }) -join ','), (Safe (TaskText $_))) }
  Say '== old print bridge: processes'
  BridgeProcs | ForEach-Object { Say ("  pid={0} parent={1} {2} started={3} {4}" -f $_.ProcessId, $_.ParentProcessId, $_.Name, $_.CreationDate, (Safe $_.CommandLine)) }
  BridgeLog
  Say '== tasks: OZK / Ameen / print, and everything starting at logon or boot'
  foreach ($t in @(Get-ScheduledTask | Where-Object { $_.TaskPath -notlike '\Microsoft\*' })) {
    $tr = @($t.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace 'MSFT_Task', '' }) -join ','
    if ($t.TaskName -match 'OZK|TOBACCO|Ameen|Amn|Edari|Print|Khalil|Cashier' -or $tr -match 'Logon|Boot') {
      if ($t.TaskName -match 'OZK-Ameen-.*Once') { $once++; continue }
      $i = $t | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
      Say ("  {0}{1} | {2} | {3} | last={4} | {5}" -f $t.TaskPath, $t.TaskName, $t.State, $tr, $i.LastRunTime, (Safe ((TaskText $t).Substring(0, [Math]::Min(1500, (TaskText $t).Length)))))
    }
  }
  if ($once) { Say "  (plus $once finished OZK-Ameen-*-Once tasks)" }
  Say '== programs at Windows logon'
  $keys = @('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Run', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Run')
  $keys += @(Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'S-1-5-21-[\d-]+$' } | ForEach-Object { "Registry::$($_.Name)\SOFTWARE\Microsoft\Windows\CurrentVersion\Run" })
  foreach ($k in $keys) { $v = Get-Item -LiteralPath $k -ErrorAction SilentlyContinue; if ($v) { foreach ($n in $v.GetValueNames()) { Say ("  {0} | {1} | {2}" -f ($k -replace '.*(HKLM|S-1-5-21[^\\]*).*', '$1'), $n, (Safe ([string]$v.GetValue($n)))) } } }
  $sh = New-Object -ComObject WScript.Shell
  foreach ($f in @(Get-ChildItem 'C:\ProgramData\Microsoft\Windows\Start Menu\Programs\StartUp\*', 'C:\Users\*\AppData\Roaming\Microsoft\Windows\Start Menu\Programs\Startup\*' -File -ErrorAction SilentlyContinue | Where-Object { $_.Name -ne 'desktop.ini' })) {
    $tg = ''; if ($f.Extension -eq '.lnk') { $l = $sh.CreateShortcut($f.FullName); $tg = $l.TargetPath + ' ' + (Safe $l.Arguments) }; Say ("  startup | {0} | {1}" -f $f.FullName, $tg)
  }
  Say '== services (not Windows own) running or automatic'
  Get-CimInstance Win32_Service | Where-Object { ($_.State -eq 'Running' -or $_.StartMode -eq 'Auto') -and ($_.PathName -notmatch '\\Windows\\' -or $_.Name -match 'Amn|Ameen|HASP|hasplms|Sentinel|sshd|SQL') } | ForEach-Object { Say ("  {0} | {1} | {2} | {3}" -f $_.Name, $_.State, $_.StartMode, (Safe ([string]$_.PathName))) }
  Say '== Ameen program: running now, and last times it was started'
  Get-CimInstance Win32_Process | Where-Object { ([string]$_.ExecutablePath) -match 'Ameen|\\Amn|Al-?Amee?n' -or $_.Name -match 'Ameen|^Amn|^Amine' } | ForEach-Object { Say ("  running pid={0} {1} started={2}" -f $_.ProcessId, $_.ExecutablePath, $_.CreationDate) }
  $pf = @(Get-ChildItem 'C:\Windows\Prefetch\*.pf' -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'AMEEN|^AMN|^AMINE' }); if (-not $pf.Count) { Say '  no prefetch record' }
  $pf | ForEach-Object { Say ("  {0} last={1:o}" -f $_.Name, $_.LastWriteTime) }
  # UserAssist = programs a person started from the desktop, Start menu or taskbar. An automatic start is not counted there.
  foreach ($u in @(Get-ChildItem Registry::HKEY_USERS -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'S-1-5-21-[\d-]+$' })) {
    foreach ($k in @(Get-ChildItem "Registry::$($u.Name)\SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\UserAssist\*\Count" -ErrorAction SilentlyContinue)) {
      foreach ($v in $k.GetValueNames()) {
        $plain = -join ($v.ToCharArray() | ForEach-Object { $c = [int]$_; if ($c -ge 65 -and $c -le 90) { [char](65 + ($c - 52) % 26) } elseif ($c -ge 97 -and $c -le 122) { [char](97 + ($c - 84) % 26) } else { $_ } })
        if ($plain -notmatch 'Ameen|\\Amn|\u0627\u0644\u0623?\u0627?\u0645\u064A\u0646') { continue }
        $b = $k.GetValue($v); $when = ''; if ($b -is [byte[]] -and $b.Length -ge 68) { $ft = [BitConverter]::ToInt64($b, 60); if ($ft -gt 0) { $when = [DateTime]::FromFileTime($ft).ToString('o') }; $cnt = [BitConverter]::ToInt32($b, 4) } else { $cnt = '?' }
        Say ("  started by hand: {0} | times={1} | last={2}" -f $plain, $cnt, $when)
      }
    }
    $bam = Get-Item "HKLM:\SYSTEM\CurrentControlSet\Services\bam\State\UserSettings\$($u.PSChildName)" -ErrorAction SilentlyContinue
    if ($bam) { foreach ($v in $bam.GetValueNames()) { if ($v -match 'Ameen|\\Amn') { $b = $bam.GetValue($v); if ($b -is [byte[]] -and $b.Length -ge 8) { Say ("  last run (bam): {0} | {1:o}" -f $v, [DateTime]::FromFileTime([BitConverter]::ToInt64($b, 0))) } } } }
  }
  Say '== boot / logon / wake since 2026-12-18'
  Get-WinEvent -FilterHashtable @{ LogName = 'System'; Id = 6005, 6006, 7001, 7002, 107; StartTime = [datetime]'2026-12-18' } -ErrorAction SilentlyContinue | Where-Object { $_.ProviderName -match 'EventLog|Winlogon|Kernel-Power' } | Sort-Object TimeCreated | ForEach-Object { Say ("  {0:yyyy-MM-dd HH:mm:ss} {1}" -f $_.TimeCreated, @{ 6005 = 'boot'; 6006 = 'shutdown'; 7001 = 'logon'; 7002 = 'logoff'; 107 = 'wake' }[[int]$_.Id]) }
  Say '== Ameen references left in the tools (file names and counts only)'
  foreach ($d in 'C:\ProgramData\OZK\CashierReprint', 'C:\ProgramData\OZK\ManualA4Print') {
    Get-ChildItem -LiteralPath $d -Recurse -File -ErrorAction SilentlyContinue | Where-Object { $_.Extension -match '^\.(ps1|psm1|js|json|sql|vbs|cmd)$' -and $_.FullName -notmatch 'node_modules|backup|staging|\\logs\\|\\agent\\' } | Select-String -Pattern 'AmnDb|AMEEN_SQL|SqlClient|mssql|ozk_print_reader' -ErrorAction SilentlyContinue | Group-Object Path | ForEach-Object { Say ("  {0} x{1}" -f $_.Name, $_.Count) }
  }
  foreach ($s in 'Machine', 'User') { [Environment]::GetEnvironmentVariables($s).Keys | Where-Object { $_ -match 'AMEEN|SQL' } | ForEach-Object { Say "  env ($s): $_ (value not shown)" } }
  Get-ChildItem 'HKLM:\SOFTWARE\ODBC\ODBC.INI', 'HKLM:\SOFTWARE\WOW6432Node\ODBC\ODBC.INI' -ErrorAction SilentlyContinue | ForEach-Object { Say ('  odbc: ' + $_.PSChildName) }
  Health
}

if ($Mode -eq 'Disable') {
  $t = @(BridgeTasks); if (-not $t.Count) { throw 'the old print bridge task was not found - nothing changed' }
  # A second Disable must not replace the backup of the first one.
  if (-not @($t | Where-Object { [string]$_.State -ne 'Disabled' }).Count) { throw 'already disabled - nothing changed' }
  if ($t.Count -gt 3) { throw "unexpected: $($t.Count) tasks matched - nothing changed" }
  ShowWatch 6
  $dir = Join-Path $base $stamp; New-Item -ItemType Directory -Force -Path $dir | Out-Null
  $rows = @(); $n = 0
  foreach ($x in $t) { $n++; $xml = "$n.xml"; [IO.File]::WriteAllText((Join-Path $dir $xml), (Export-ScheduledTask -TaskName $x.TaskName -TaskPath $x.TaskPath), [Text.Encoding]::Unicode); $rows += [pscustomobject]@{ name = $x.TaskName; path = $x.TaskPath; state = [string]$x.State; xml = $xml } }
  [IO.File]::WriteAllText((Join-Path $dir 'before.json'), (ConvertTo-Json -InputObject @($rows)), (New-Object Text.UTF8Encoding $false))
  Say "backup: $dir"
  # The task (watchdog) goes first, so nothing restarts the bridge.
  foreach ($x in $t) { Disable-ScheduledTask -TaskName $x.TaskName -TaskPath $x.TaskPath | Out-Null; Stop-ScheduledTask -TaskName $x.TaskName -TaskPath $x.TaskPath -ErrorAction SilentlyContinue }
  Start-Sleep -Seconds 3
  foreach ($pat in 'hidden|watchdog', '.') { foreach ($p in @(BridgeProcs | Where-Object { $_.CommandLine -match $pat })) { Say "stopping pid=$($p.ProcessId) $(Safe $p.CommandLine)"; Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue }; Start-Sleep -Seconds 1 }
  ShowWatch 60
  foreach ($x in $t) { Say ("task {0} = {1}" -f $x.TaskName, (Get-ScheduledTask -TaskName $x.TaskName -TaskPath $x.TaskPath).State) }
  Say ("bridge processes left: {0} | SQL connections left: {1}" -f @(BridgeProcs).Count, @($script:sql).Count)
  Health
}

if ($Mode -eq 'Verify') {
  ShowWatch 60
  $left = @(BridgeTasks); $left | ForEach-Object { Say ("task {0} = {1}" -f $_.TaskName, $_.State) }
  Say ("bridge processes left: {0} | SQL connections left: {1}" -f @(BridgeProcs).Count, @($script:sql).Count)
  Health
}

if ($Mode -eq 'Rollback') {
  $dir = Get-ChildItem -LiteralPath $base -Directory -ErrorAction SilentlyContinue | Where-Object { $j = Join-Path $_.FullName 'before.json'; (Test-Path -LiteralPath $j) -and @(Get-Content -LiteralPath $j -Raw | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.state -ne 'Disabled' }).Count } | Sort-Object Name | Select-Object -Last 1
  if (-not $dir) { throw 'no backup found - nothing changed' }
  $rows = @(Get-Content -LiteralPath (Join-Path $dir.FullName 'before.json') -Raw | ConvertFrom-Json | ForEach-Object { $_ })
  foreach ($r in $rows) {
    if (-not (Get-ScheduledTask -TaskName $r.name -TaskPath $r.path -ErrorAction SilentlyContinue)) { Say "task $($r.name) is gone; its XML is in $($dir.FullName)"; continue }
    if ($r.state -ne 'Disabled') { Enable-ScheduledTask -TaskName $r.name -TaskPath $r.path | Out-Null }
    if ($r.state -eq 'Running') { Start-ScheduledTask -TaskName $r.name -TaskPath $r.path }
    Say ("task {0} = {1}" -f $r.name, (Get-ScheduledTask -TaskName $r.name -TaskPath $r.path).State)
  }
}
New-Item -ItemType Directory -Force -Path $base | Out-Null
$rep = Join-Path $base "$Mode-$stamp.txt"
[IO.File]::WriteAllLines($rep, [string[]]$script:out, (New-Object Text.UTF8Encoding $true))
try { Set-Clipboard -Value ($script:out -join "`r`n") } catch { Write-Verbose 'no clipboard' }
Write-Host "DONE - report: $rep (also copied to the clipboard)"
