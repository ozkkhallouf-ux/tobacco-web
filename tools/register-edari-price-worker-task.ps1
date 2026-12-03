# ============================================================
# register-edari-price-worker-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED. Run only with the owner's explicit approval, after:
#   - migrations 35 and 36 are applied,
#   - Edari access is registered as verified (repo + Supabase),
#   - this commit is released to windows-production through the deploy gate,
#   - the accounting worker env file exists on OZK2026 (outside the repo).
# Registering the task does NOT switch prices to Edari: the worker stays idle
# until prices_write primary = edari, and writes only while apply-enabled.flag
# exists in the state directory.
#
# Task: "TOBACCO Edari Price Worker", every 5 minutes, LOQ S4U (no stored
# password), MultipleInstances IgnoreNew, 4 minute limit, through the
# deploy-gate launcher so deploying.flag and the writer allowlist apply.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Price Worker" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 5,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Price Worker"
$scriptRel = "tools/edari-write/run-edari-price-worker.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($scriptPath -like "*\.claude\worktrees\*") { throw "run this from the main repository copy, not a temporary worktree." }
if ($env:COMPUTERNAME -ne "OZK2026") { throw "this task belongs on OZK2026 only." }
if (($UserId -split '\\')[-1] -ne "LOQ") { throw "the task must run as LOQ." }
if ($IntervalMinutes -lt 5) { throw "IntervalMinutes must be 5 or more." }
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "deploy-gate launcher not found: $Launcher" }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "task already exists: review it before replacing." }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`" -Apply"
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited

if ($WhatIf) {
    Write-Host ("WHATIF {0}: every {1} min as {2} (S4U): powershell.exe {3}" -f $taskName, $IntervalMinutes, $UserId, $arg)
    exit 0
}
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). Writes stay off until apply-enabled.flag exists and prices_write = edari."
