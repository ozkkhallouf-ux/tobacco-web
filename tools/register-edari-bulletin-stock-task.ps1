# ============================================================
# register-edari-bulletin-stock-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED (2026-12-30). Run on OZK2026 only with the owner's explicit approval, after this commit is
# released through the deploy gate. Task: "TOBACCO Edari Bulletin Stock", every minute, LOQ S4U (no stored password),
# IgnoreNew, 4 minute limit, through the deploy-gate launcher so deploying.flag applies. It replaces the live half of
# "TOBACCO Ameen Sync"; see docs/ai/topics/edari-separation.md for the changeover order:
#   1. tools\edari-read\sync-edari-bulletin-stock.ps1 -DryRun, as LOQ     2. this script
#   3. both tasks run together for one working day (same rule, same report, so no conflict)
#   4. Disable-ScheduledTask "TOBACCO Ameen Sync" (never deleted here)
# Before step 2 the installed gate-config.json needs the task name in pauseTasks (administrator).
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Bulletin Stock" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 1,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Bulletin Stock"
$scriptRel = "tools/edari-read/sync-edari-bulletin-stock.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 15) { throw "IntervalMinutes must be 1..15." }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`""
if ($WhatIf) {
    # Prints only: no host, account, launcher or existing-task requirement, nothing registered.
    Write-Host ("WHATIF {0}: every {1} min as {2} (S4U): powershell.exe {3}" -f $taskName, $IntervalMinutes, $UserId, $arg)
    exit 0
}

if ($scriptPath -like "*\.claude\worktrees\*") { throw "run this from the main repository copy, not a temporary worktree." }
if ($env:COMPUTERNAME -ne "OZK2026") { throw "this task belongs on OZK2026 only." }
if (($UserId -split '\\')[-1] -ne "LOQ") { throw "the task must run as LOQ." }
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "deploy-gate launcher not found: $Launcher" }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "task already exists: review it before replacing." }

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). TOBACCO Ameen Sync was not changed."
