#Requires -Version 5.1
# ============================================================
# remediate-elevated-tasks.ps1 - close the privilege-escalation paths found on OZK2026
# (read-only audit 2026-12-10) WITHOUT stopping or disabling any task. Owner runs it once,
# in an elevated Windows PowerShell 5.1. Preview by default; -Apply to change; -Rollback to undo.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File remediate-elevated-tasks.ps1            # plan only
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
    [string]$RepoPath = 'C:\Users\LOQ\Documents\OZK-TOBACCO\tobacco-web'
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
if (-not $admin) { throw 'run from an elevated (Administrator) PowerShell' }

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

Write-Host 'PLAN'
Write-Host ('  backup every target task to XML under ' + $PrepRoot)
Write-Host ('  install ' + $NotifyTarget + ' (protected folder) from protected\send-telegram-protected.ps1')
foreach ($n in $NotifyTasks) { Write-Host ('  ' + $n + ': -NotifyScript ' + $RepoNotify + ' -> ' + $NotifyTarget + ' (RunLevel stays Highest)') }
foreach ($n in $LimitTasks) { Write-Host ('  ' + $n + ': RunLevel Highest -> Limited (state, trigger, action, account unchanged)') }
if (-not $Apply) { Write-Host 'preview only. Re-run with -Apply.'; return }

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
