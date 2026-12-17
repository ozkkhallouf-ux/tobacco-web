# ============================================================
# register-edari-control-scan-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Registers the OZK control suite cycle (tools/edari-read/run-edari-control-scan.ps1).
# Run only with the owner's explicit approval, after:
#   - migrations 52-57 are applied (control_ingest_batch),
#   - this commit is released to windows-production through the deploy gate,
#   - the accounting worker env file exists on OZK2026 (outside the repo),
#   - C:\ProgramData\OZK\control\control-state.json exists from a verified manual --apply.
# Registering the task publishes nothing by itself: each cycle is a dry run unless
# control-apply-enabled.flag exists in the state directory. Use -WhatIf to print the
# task without registering it.
#
# Task: "TOBACCO Edari Control Scan", every 15 minutes by default (a cycle measured on
# OZK2026 on 2026-12-17: snapshot 12-14 s + scan and publish 3-8 s, about 21 s in all,
# 253 MB peak, ~11% CPU peak), LOQ S4U (no stored password), MultipleInstances IgnoreNew
# plus the wrapper's own control-scan.lock, 10 minute limit, through the deploy-gate
# launcher so deploying.flag applies.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Control Scan" -Confirm:$false
# Pause publishing without removing the task: delete control-apply-enabled.flag.
# ============================================================
param(
    [int]$IntervalMinutes = 15,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Control Scan"
$scriptRel = "tools/edari-read/run-edari-control-scan.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($IntervalMinutes -lt 5 -or $IntervalMinutes -gt 60) { throw "IntervalMinutes must be 5..60." }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`" -Apply"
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
    -ExecutionTimeLimit (New-TimeSpan -Minutes 10) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). Publishing stays off until control-apply-enabled.flag exists in C:\ProgramData\OZK\control."
