# ============================================================
# register-edari-report-publisher-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED (Phase A of the Ameen -> Edari cutover, 2026-12-05).
# Run only with the owner's explicit approval, after:
#   - migration 37 is applied (accounting_edari_publish_report, guard = 14 paths),
#   - Edari read access is registered as verified (repo + Supabase),
#   - the owner's reference files exist under the publisher state directory,
#   - this commit is released to windows-production through the deploy gate,
#   - the accounting worker env file exists on OZK2026 (outside the repo).
# Registering the task does NOT switch any report to Edari: the publisher stays
# idle until a report domain (stock, receivables, invoices, supabase_sync,
# reports_profit) has primary = edari, and publishes only while
# publish-enabled.flag exists in the state directory. Use -WhatIf to print the
# task without registering it.
#
# Task: "TOBACCO Edari Report Publisher", every minute by default (owner,
# 2026-12-12: customer invoices from Edari every minute; a cycle is ~18 s),
# LOQ S4U (no stored password), MultipleInstances IgnoreNew plus the wrapper's
# own publisher.lock, 4 minute limit, through the deploy-gate launcher so
# deploying.flag and the writer allowlist apply. A cycle without a change in
# Edari publishes nothing; it only moves the last-successful-sync indicator.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Report Publisher" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 1,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Report Publisher"
$scriptRel = "tools/edari-read/run-edari-report-publisher.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 60) { throw "IntervalMinutes must be 1..60." }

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
    -ExecutionTimeLimit (New-TimeSpan -Minutes 4) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). Publishing stays off until publish-enabled.flag exists and a report domain = edari."
