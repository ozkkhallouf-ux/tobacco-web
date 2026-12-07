# ============================================================
# register-edari-shadow-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED. Run only with the owner's explicit approval, after:
#   - Edari read access is registered as verified (repo edari.constants.json
#     access.read + Supabase accounting_provider_edari_access.read_verified),
#   - this commit is released to windows-production through the deploy gate,
#   - the accounting worker env file exists on OZK2026 (outside the repo),
#   - the signed identity map is placed at
#     C:\ProgramData\OZK-TOBACCO\EdariShadow\identity-map.json.
# Registering the task does NOT start the official shadow: each cycle is a
# dry run (local report only, no sign-in) until the owner switches the read
# domains to shadow_provider = edari (supabase/proposed/shadow-start-read-domains.sql)
# and the local modes file says the same.
#
# Task: "TOBACCO Edari Shadow", every 30 minutes, LOQ S4U (no stored
# password), MultipleInstances IgnoreNew, 20 minute limit, through the
# deploy-gate launcher so deploying.flag and the writer allowlist apply.
#
# Preview:  .\tools\register-edari-shadow-task.ps1 -WhatIf
# Remove:   Unregister-ScheduledTask -TaskName "TOBACCO Edari Shadow" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 30,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Shadow"
$scriptRel = "tools/edari-read/run-edari-shadow.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($scriptPath -like "*\.claude\worktrees\*") { throw "run this from the main repository copy, not a temporary worktree." }
if ($env:COMPUTERNAME -ne "OZK2026") { throw "this task belongs on OZK2026 only." }
if (($UserId -split '\\')[-1] -ne "LOQ") { throw "the task must run as LOQ." }
if ($IntervalMinutes -lt 30) { throw "IntervalMinutes must be 30 or more (the snapshot may be at most 30 minutes old)." }
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "deploy-gate launcher not found: $Launcher" }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "task already exists: review it before replacing." }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`""
$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit (New-TimeSpan -Minutes 20) `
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
Write-Host "Registered $taskName (not started). Cycles stay dry runs until the read domains are in shadow_provider = edari."
