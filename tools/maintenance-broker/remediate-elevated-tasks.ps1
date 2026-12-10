#Requires -Version 5.1
# ============================================================
# remediate-elevated-tasks.ps1 - close the privilege-escalation paths found on OZK2026
# (read-only audit 2026-12-10) WITHOUT stopping or disabling any task. Owner runs it once,
# in an elevated Windows PowerShell 5.1. Preview by default; -Apply to change; -Rollback to undo.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File remediate-elevated-tasks.ps1            # read-only preview, no admin needed
#   powershell -NoProfile -ExecutionPolicy Bypass -File remediate-elevated-tasks.ps1 -Apply
#   powershell -NoProfile -ExecutionPolicy Bypass -File remediate-elevated-tasks.ps1 -Rollback <backup dir>
#
# The paths: LOQ is an administrator; a task of LOQ with RunLevel Highest that runs a file LOQ
# (or OZKSync) can edit lets a NON-elevated LOQ process run code elevated, silently.
#   A. Verified Backup + Backup Health Monitor must stay Highest (they write the protected
#      ProgramData\OZK-TOBACCO\Backup state); their frozen scripts are already protected, but
#      -NotifyScript points into the repo. It is repointed to a protected copy
#      (protected\send-telegram-protected.ps1 -> ProgramData\OZK-TOBACCO\Backup\notify\).
#   B. Documents Archive, Item Snapshot Refresh, Sales Line Items Push, OZK-PriceListSync
#      (disabled, retired) need no elevation (audit: no admin-only operation in their code):
#      RunLevel Highest -> Limited. Same account, same trigger, same action, same state.
#   OZKSync tasks marked Highest are NOT escalation paths (OZKSync is a standard user) and
#   are not changed.
# Every task is exported to XML first (protected backup folder); the script then reads every
# change back and stops at the first mismatch. It never enables, disables, starts or stops a
# task, and never asks for or stores a password: if Windows demands the LOQ password for a
# RunLevel change, that task is left unchanged and reported.
# ============================================================
[CmdletBinding()]
param(
    [switch]$Apply,
    [string]$Rollback = '',
    [string]$RepoPath = 'C:\Users\LOQ\Documents\OZK-TOBACCO\tobacco-web',
    [string]$PreviewDir = ''
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$NotifyTasks = @('OZK Ameen Verified Backup', 'OZK Ameen Backup Health Monitor')
$LimitTasks = @('TOBACCO Documents Archive', 'TOBACCO Ameen Item Snapshot Refresh', 'TOBACCO Sales Line Items Push', 'OZK-PriceListSync')
$NotifyDir = 'C:\ProgramData\OZK-TOBACCO\Backup\notify'
$NotifyTarget = Join-Path $NotifyDir 'send-telegram-protected.ps1'
$RepoNotify = Join-Path $RepoPath 'tools\send-telegram-notification.ps1'
$PrepRoot = 'C:\ProgramData\OZK-TOBACCO\Maintenance-prep'

if ($env:COMPUTERNAME -ne 'OZK2026') { throw ('host is ' + $env:COMPUTERNAME + ', expected OZK2026') }
$admin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

function Get-OneTask([string]$Name) {
    $t = @(Get-ScheduledTask | Where-Object { $_.TaskName -ceq $Name })
    if ($t.Count -ne 1) { throw ('expected exactly one task "' + $Name + '", found ' + $t.Count) }
    return $t[0]
}
function Write-Log([string]$Dir, [string]$Text) {
    $line = (Get-Date).ToUniversalTime().ToString('o') + ' ' + $Text
    Write-Host $line
    if ($Dir) { [IO.File]::AppendAllText((Join-Path $Dir 'remediation.log'), $line + [Environment]::NewLine) }
}
function Set-RunLevel([string]$Name, [string]$Level) {
    $t = Get-OneTask $Name
    $full = $t.TaskPath + $t.TaskName
    # A task that stores a password (LogonType Password) cannot change RunLevel without that
    # password: schtasks then tries a logon with an empty one, which fails AND counts as a failed
    # logon for the account (lockout risk). Never attempt it; the owner changes these by hand.
    if ([string]$t.Principal.LogonType -eq 'Password') {
        return @{ ok = $false; now = [string]$t.Principal.RunLevel; output = 'SKIPPED: LogonType Password needs the account password (owner step); no logon attempted' }
    }
    $out = cmd.exe /c ('schtasks.exe /Change /TN "' + $full + '" /RL ' + $Level + ' < NUL 2>&1')
    $now = (Get-OneTask $Name).Principal.RunLevel
    $want = 'Highest'; if ($Level -eq 'LIMITED') { $want = 'Limited' }
    return @{ ok = ([string]$now -eq $want); now = [string]$now; output = (($out | Out-String).Trim()) }
}
function Set-NotifyArgument([string]$Name, [string]$From, [string]$To) {
    $t = Get-OneTask $Name
    $changed = 0
    $actions = @()
    foreach ($a in $t.Actions) {
        $argText = [string]$a.Arguments
        if ($argText.IndexOf($From, [StringComparison]::OrdinalIgnoreCase) -ge 0) {
            $argText = [regex]::Replace($argText, [regex]::Escape($From), $To.Replace('$', '$$'), 'IgnoreCase'); $changed++
        }
        $splat = @{ Execute = $a.Execute }
        if ($argText) { $splat['Argument'] = $argText }
        if ($a.WorkingDirectory) { $splat['WorkingDirectory'] = $a.WorkingDirectory }
        $actions += New-ScheduledTaskAction @splat
    }
    if ($changed -eq 0) { return 'NO_MATCH' }
    Set-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName -Action $actions | Out-Null
    $after = ((Get-OneTask $Name).Actions | ForEach-Object { $_.Arguments }) -join ' '
    if ($after.IndexOf($To, [StringComparison]::OrdinalIgnoreCase) -ge 0 -and $after.IndexOf($From, [StringComparison]::OrdinalIgnoreCase) -lt 0) { return 'OK' }
    return 'MISMATCH'
}

if ($Rollback) {
    if (-not $admin) { throw 'run -Rollback from an elevated (Administrator) PowerShell' }
    if (-not (Test-Path -LiteralPath $Rollback)) { throw ('backup folder not found: ' + $Rollback) }
    foreach ($n in $NotifyTasks) {
        $r = Set-NotifyArgument $n $NotifyTarget $RepoNotify
        Write-Log $Rollback ('rollback notify ' + $n + ': ' + $r)
    }
    foreach ($n in $LimitTasks) {
        $xmlPath = Join-Path $Rollback ($n + '.xml')
        if (-not (Test-Path -LiteralPath $xmlPath)) { Write-Log $Rollback ('rollback skip ' + $n + ': no backup'); continue }
        if ([string]([xml](Get-Content -LiteralPath $xmlPath -Raw)).Task.Principals.Principal.RunLevel -ne 'HighestAvailable') { continue }
        $r = Set-RunLevel $n 'HIGHEST'
        Write-Log $Rollback ('rollback runlevel ' + $n + ': ok=' + $r.ok + ' now=' + $r.now + ' ' + $r.output)
    }
    return
}

# ---------------- PREVIEW (default): read-only, no Administrator needed ----------------
# Changes nothing on the machine: no task, ACL, file or setting outside -PreviewDir is
# written. Exports every target task to XML there and proves the XML is a usable rollback
# source, shows the exact change per task, scans what the 4 tasks run for operations that
# would need elevation, and dry-runs the protected notifier (no network call).
if (-not $Apply) {
    if (-not $PreviewDir) { $PreviewDir = Join-Path 'C:\OZK-MIG' ('remediation-preview-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')) }
    New-Item -ItemType Directory -Force -Path $PreviewDir | Out-Null
    $report = New-Object System.Collections.ArrayList
    function P([string]$t) { [void]$report.Add($t); Write-Host $t }
    $issues = 0
    $me = [Security.Principal.WindowsIdentity]::GetCurrent()
    P ('PREVIEW host=' + $env:COMPUTERNAME + ' user=' + $me.Name + ' elevated=' + $admin + ' at=' + (Get-Date).ToUniversalTime().ToString('o'))
    P ('repo=' + $RepoPath + ' previewDir=' + $PreviewDir)

    # identities that a NON-elevated LOQ token carries (Administrators is deny-only there)
    $loqSid = ''
    try { $loqSid = (New-Object Security.Principal.NTAccount('LOQ')).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $loqSid = '' }
    $limitedSids = @($loqSid, 'S-1-5-32-545', 'S-1-5-11', 'S-1-1-0', 'S-1-5-3', 'S-1-5-4') | Where-Object { $_ }
    function Test-LimitedWrite([string]$Path) {
        if (-not (Test-Path -LiteralPath $Path)) { return 'missing' }
        try { $acl = Get-Acl -LiteralPath $Path } catch { return 'unreadable' }
        foreach ($r in $acl.Access) {
            if ($r.AccessControlType -ne 'Allow') { continue }
            if ($r.FileSystemRights.ToString() -notmatch 'FullControl|Modify|Write|CreateFiles|AppendData') { continue }
            $sid = ''
            try { $sid = $r.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value } catch { $sid = '' }
            if ($limitedSids -contains $sid) { return ('writable (' + $r.IdentityReference.Value + ': ' + $r.FileSystemRights + ')') }
        }
        try { if ($loqSid -and $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq $loqSid) { return 'writable (LOQ is owner)' } } catch { Write-Verbose 'owner unreadable' }
        return 'NOT writable without elevation'
    }

    P ''
    P '== 1. XML export of every target task (rollback source) =='
    $tasks = @{}
    foreach ($n in ($NotifyTasks + $LimitTasks)) {
        try { $t = Get-OneTask $n } catch { P ('  ' + $n + ': ' + $_.Exception.Message); $issues++; continue }
        $tasks[$n] = $t
        $i = Get-ScheduledTaskInfo -TaskPath $t.TaskPath -TaskName $t.TaskName
        $xmlText = Export-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName
        $xmlPath = Join-Path $PreviewDir ($n + '.xml')
        [IO.File]::WriteAllText($xmlPath, $xmlText)
        $x = [xml](Get-Content -LiteralPath $xmlPath -Raw)
        $xp = $x.DocumentElement['Principals']; if ($xp) { $xp = $xp['Principal'] }
        $xRun = ''; $xUser = ''
        if ($xp) { if ($xp['RunLevel']) { $xRun = $xp['RunLevel'].InnerText }; if ($xp['UserId']) { $xUser = $xp['UserId'].InnerText } }
        $xa = $x.DocumentElement['Actions']
        $xActs = 0; if ($xa) { $xActs = @($xa.ChildNodes | Where-Object { $_.LocalName -eq 'Exec' }).Count }
        $ok = ($xActs -eq @($t.Actions).Count) -and (($xRun -eq 'HighestAvailable') -eq ([string]$t.Principal.RunLevel -eq 'Highest'))
        if (-not $ok) { $issues++ }
        $sha = (Get-FileHash -LiteralPath $xmlPath -Algorithm SHA256).Hash.Substring(0, 16).ToLowerInvariant()
        P ('  ' + $n + ' | state=' + $t.State + ' | user=' + $t.Principal.UserId + ' | logon=' + $t.Principal.LogonType + ' | runlevel=' + $t.Principal.RunLevel + ' | last=' + $i.LastRunTime + ' result=0x' + ('{0:X}' -f [int64]$i.LastTaskResult) + ' | next=' + $i.NextRunTime)
        P ('      xml ok=' + $ok + ' bytes=' + $xmlText.Length + ' sha256/16=' + $sha + ' xmlRunLevel=' + $xRun + ' xmlUser=' + $xUser + ' actions=' + $xActs)
    }

    P ''
    P '== 2. Backup tasks: -NotifyScript change (RunLevel stays Highest) =='
    foreach ($n in $NotifyTasks) {
        if (-not $tasks.ContainsKey($n)) { continue }
        foreach ($a in $tasks[$n].Actions) {
            $argText = [string]$a.Arguments
            $m = [regex]::Match($argText, '(?i)-NotifyScript\s+"?([^"]+?\.ps1)"?(\s|$)')
            $names = @([regex]::Matches($argText, '(?<=^|\s)-[A-Za-z][A-Za-z0-9]{0,40}(?=\s|$|:)') | ForEach-Object { $_.Value }) -join ' '
            $files = @([regex]::Matches(($a.Execute + ' ' + $argText), '[A-Za-z]:\\[^"''|<>]+?\.ps1') | ForEach-Object { $_.Value })
            P ('  ' + $n + ' | execute=' + $a.Execute + ' | params=[' + $names + ']')
            foreach ($f in $files) { P ('      runs ' + $f + ' -> ' + (Test-LimitedWrite $f)) }
            if (-not $m.Success) { P '      NotifyScript: NOT FOUND in arguments (would be left unchanged)'; $issues++; continue }
            $cur = $m.Groups[1].Value
            $match = $cur -ieq $RepoNotify
            P ('      NotifyScript now : ' + $cur + ' -> ' + (Test-LimitedWrite $cur))
            P ('      NotifyScript next: ' + $NotifyTarget + '  (matches expected repo path: ' + $match + ')')
            if (-not $match) { $issues++ }
        }
    }
    $backupRoot = Split-Path -Parent $NotifyDir
    P ('  protected folder ' + $backupRoot + ' exists=' + (Test-Path -LiteralPath $backupRoot) + ' -> ' + (Test-LimitedWrite $backupRoot))
    $src = Join-Path $PSScriptRoot 'protected\send-telegram-protected.ps1'
    if (Test-Path -LiteralPath $src) {
        P ('  notifier source sha256=' + (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash.ToLowerInvariant())
        $dry = (& $src -Message 'preview' -EventType 'windows' -DryRun 2>&1 6>&1 | Out-String).Trim()
        P ('  notifier dry run (no network): ' + $dry)
        if ($dry -notmatch 'TELEGRAM-NOTIFY DRYRUN READY') { $issues++ }
    } else { P ('  notifier source missing: ' + $src); $issues++ }

    P ''
    P '== 3. The 4 tasks to Limited: what they run, and anything that would need elevation =='
    $elevPatterns = [ordered]@{
        'registry HKLM write' = '(?i)(Set|New|Remove)-Item(Property)?\s+[^\r\n]*HKLM:'
        'ACL change' = '(?i)\b(Set-Acl|icacls|takeown)\b'
        'task registration' = '(?i)\b(Register|Set|Unregister|Enable|Disable)-ScheduledTask\b|schtasks(\.exe)?\s+/(Create|Change|Delete)'
        'service control' = '(?i)\b(Start|Stop|Restart|Set|New)-Service\b|\bsc(\.exe)?\s+(config|start|stop)\b'
        'event log source' = '(?i)\bNew-EventLog\b|\bwevtutil\b'
        'firewall/network config' = '(?i)\bnetsh\b|New-NetFirewallRule|Set-NetIPAddress|New-NetIPAddress'
        'Windows SQL auth (admin group may be needed)' = '(?i)Integrated Security\s*=\s*(SSPI|true)|Trusted_Connection\s*=\s*(yes|true)'
        'write under ProgramData/Program Files/Windows' = '(?i)(Set-Content|Add-Content|Out-File|Copy-Item|Move-Item|New-Item|WriteAllText|AppendAllText)[^\r\n]*(ProgramData|Program Files|\\Windows\\)'
    }
    foreach ($n in $LimitTasks) {
        if (-not $tasks.ContainsKey($n)) { continue }
        P ('  ' + $n)
        $scripts = New-Object System.Collections.ArrayList
        foreach ($a in $tasks[$n].Actions) {
            $argText = [string]$a.Arguments
            P ('    execute=' + $a.Execute + ' workdir=' + $a.WorkingDirectory + ' params=[' + (@([regex]::Matches($argText, '(?<=^|\s)-[A-Za-z][A-Za-z0-9]{0,40}(?=\s|$|:)') | ForEach-Object { $_.Value }) -join ' ') + ']')
            foreach ($f in @([regex]::Matches(($a.Execute + ' ' + $argText), '[A-Za-z]:\\[^"''|<>]+?\.ps1') | ForEach-Object { $_.Value })) { [void]$scripts.Add($f) }
            $rel = [regex]::Match($argText, '(?i)-Script\s+"?([^"\s]+\.ps1)')
            if ($rel.Success) { [void]$scripts.Add((Join-Path $RepoPath ($rel.Groups[1].Value -replace '/', '\'))) }
            if ($a.WorkingDirectory) { P ('    workdir -> ' + (Test-LimitedWrite $a.WorkingDirectory)) }
        }
        $seen = @{}
        $queue = New-Object System.Collections.Queue
        foreach ($s in $scripts) { $queue.Enqueue(@($s, 0)) }
        while ($queue.Count -gt 0) {
            $item = $queue.Dequeue(); $s = [string]$item[0]; $depth = [int]$item[1]
            $key = $s.ToLowerInvariant(); if ($seen.ContainsKey($key)) { continue }; $seen[$key] = $true
            if (-not (Test-Path -LiteralPath $s)) { P ('    script ' + $s + ' : MISSING'); $issues++; continue }
            $text = [IO.File]::ReadAllText($s)
            P ('    script ' + $s + ' (depth ' + $depth + ') -> file ' + (Test-LimitedWrite $s))
            $hits = 0
            $lines = $text -split "`n"
            for ($k = 0; $k -lt $lines.Count; $k++) {
                $ln = $lines[$k]
                if ($ln -match '^\s*#') { continue }
                foreach ($p in $elevPatterns.Keys) {
                    if ($ln -match $elevPatterns[$p]) {
                        $hits++
                        $shown = $ln.Trim() -replace '(?i)(password|pwd|secret|token|key)\s*=\s*[^;"'' ]+', '$1=<hidden>'
                        if ($shown.Length -gt 160) { $shown = $shown.Substring(0, 160) }
                        P ('      REVIEW line ' + ($k + 1) + ' [' + $p + ']: ' + $shown)
                    }
                }
            }
            if ($hits -eq 0) { P '      no elevation-only operation found' }
            foreach ($lp in @([regex]::Matches($text, '(?i)(?:logs?|LogDir|LogPath|LogFile)[^\r\n=]*=\s*[''"]([A-Za-z]:\\[^''"]+)[''"]') | ForEach-Object { $_.Groups[1].Value })) {
                $d = $lp; if ([IO.Path]::GetExtension($lp)) { $d = Split-Path -Parent $lp }
                P ('      log target ' + $lp + ' -> ' + (Test-LimitedWrite $d))
            }
            if ($depth -lt 1) {
                $dir = Split-Path -Parent $s
                foreach ($c in @([regex]::Matches($text, '(?i)\$PSScriptRoot[\\/]+([\w\-\\/\.]+\.ps1)') | ForEach-Object { $_.Groups[1].Value })) {
                    $queue.Enqueue(@((Join-Path $dir ($c -replace '/', '\')), ($depth + 1)))
                }
            }
        }
    }

    P ''
    P '== 4. Rollback readiness =='
    P ('  XML copies: ' + $PreviewDir + ' (the real -Apply makes its own protected copy under ' + $PrepRoot + ')')
    P '  -Rollback restores the original -NotifyScript path and RunLevel Highest for every task whose XML says HighestAvailable.'
    P '  Manual alternative per task (elevated): schtasks /Change /TN "<path\name>" /RL HIGHEST'
    P ''
    P ('PREVIEW DONE issues=' + $issues + ' (nothing was changed)')
    [IO.File]::WriteAllLines((Join-Path $PreviewDir 'preview-report.txt'), [string[]]$report.ToArray())
    return
}
if (-not $admin) { throw 'run -Apply from an elevated (Administrator) PowerShell' }

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$backup = Join-Path $PrepRoot ('tasks-' + $stamp)
if (-not (Test-Path -LiteralPath $PrepRoot)) {
    New-Item -ItemType Directory -Path $PrepRoot | Out-Null
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in 'S-1-5-18', 'S-1-5-32-544') { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))) }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')), 'ReadAndExecute', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $PrepRoot -AclObject $acl
}
New-Item -ItemType Directory -Path $backup | Out-Null
foreach ($n in ($NotifyTasks + $LimitTasks)) {
    $t = Get-OneTask $n
    [IO.File]::WriteAllText((Join-Path $backup ($n + '.xml')), (Export-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName))
}
Write-Log $backup ('backup: ' + $backup)

$src = Join-Path $PSScriptRoot 'protected\send-telegram-protected.ps1'
if (-not (Test-Path -LiteralPath (Split-Path -Parent $NotifyDir))) { throw 'C:\ProgramData\OZK-TOBACCO\Backup not found' }
if (-not (Test-Path -LiteralPath $NotifyDir)) { New-Item -ItemType Directory -Path $NotifyDir | Out-Null }
Copy-Item -LiteralPath $src -Destination $NotifyTarget -Force
$h1 = (Get-FileHash -LiteralPath $src -Algorithm SHA256).Hash; $h2 = (Get-FileHash -LiteralPath $NotifyTarget -Algorithm SHA256).Hash
if ($h1 -ne $h2) { throw 'protected notifier copy does not match its source' }
$bad = @((Get-Acl -LiteralPath $NotifyTarget).Access | Where-Object { $_.AccessControlType -eq 'Allow' -and $_.FileSystemRights.ToString() -match 'FullControl|Modify|Write' -and $_.IdentityReference.Value -notmatch 'SYSTEM$|Administrators$|TrustedInstaller$' })
if ($bad.Count -gt 0) { throw ('protected notifier is writable by: ' + (($bad | ForEach-Object { $_.IdentityReference.Value }) -join ', ')) }
Write-Log $backup ('notifier installed sha256=' + $h2.ToLowerInvariant())

foreach ($n in $NotifyTasks) {
    $r = Set-NotifyArgument $n $RepoNotify $NotifyTarget
    Write-Log $backup ('notify ' + $n + ': ' + $r)
    if ($r -eq 'NO_MATCH') { Write-Log $backup ('NOT CHANGED: ' + $n + ' does not reference ' + $RepoNotify) }
    if ($r -eq 'MISMATCH') { throw ('stopped: ' + $n + ' did not read back as expected; rollback with -Rollback "' + $backup + '"') }
}
foreach ($n in $LimitTasks) {
    $r = Set-RunLevel $n 'LIMITED'
    Write-Log $backup ('runlevel ' + $n + ': ok=' + $r.ok + ' now=' + $r.now + ' ' + $r.output)
    if (-not $r.ok) { Write-Log $backup ('NOT CHANGED: ' + $n + ' (left as is; no password was entered)') }
}
Write-Log $backup ('done. rollback: remediate-elevated-tasks.ps1 -Rollback "' + $backup + '"')
