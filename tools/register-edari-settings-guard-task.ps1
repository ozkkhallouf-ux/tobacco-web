# ============================================================
# register-edari-settings-guard-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Task: "TOBACCO Edari Settings Guard" on OZK2026, every 5 minutes, LOQ S4U (no stored
# password), through the deploy-gate launcher. Runs tools/edari-read/run-edari-settings-guard.ps1
# -Notify: read-only checks of the base SYP rate, the daily SYP rate and the per-user
# "last price" option, with Telegram alerts. Nothing is written to Edari.
# Register only with the owner's approval, after this commit is released through the gate.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Settings Guard" -Confirm:$false
# ============================================================
param(
    [ValidateRange(1, 60)][int]$IntervalMinutes = 5,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    # COMPUTERNAME, not USERDOMAIN: in an elevated session USERDOMAIN can be WORKGROUP (lesson 2026-12-13).
    [string]$UserId = "$env:COMPUTERNAME\LOQ",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Settings Guard"
$scriptRel = "tools/edari-read/run-edari-settings-guard.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`" -Notify"
if ($WhatIf) {
    Write-Host ("WHATIF {0}: every {1} min as {2} (S4U): powershell.exe {3}" -f $taskName, $IntervalMinutes, $UserId, $arg)
    exit 0
}

if ($scriptPath -like "*\.claude\worktrees\*") { throw "run this from the main repository copy, not a temporary worktree." }
if ($env:COMPUTERNAME -ne "OZK2026") { throw "this task belongs on OZK2026 only." }
if (($UserId -split '\\')[-1] -ne "LOQ") { throw "the task must run as LOQ." }
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "deploy-gate launcher not found: $Launcher" }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "task already exists: review it before replacing." }
# Resolve the account to a SID first: a wrong name fails here, not inside Register-ScheduledTask.
$null = (New-Object System.Security.Principal.NTAccount($UserId)).Translate([System.Security.Principal.SecurityIdentifier])

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = @(
    (New-ScheduledTaskTrigger -AtStartup),
    (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes))
)
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 3) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (every $IntervalMinutes min, read-only, Telegram alerts)."
