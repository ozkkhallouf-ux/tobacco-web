# ============================================================
# register-edari-archive-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED (owner request 2026-12-12: Edari invoices and
# vouchers as PDF on Telegram). Run only with the owner's explicit approval,
# after:
#   - this commit is released to windows-production through the deploy gate,
#   - migration 42 is applied and document-archive-notify is redeployed,
#   - C:\ProgramData\OZK-TOBACCO\EdariArchive exists with LOQ Modify and its
#     config.json (noBalancePartiesPath, mode, ledgerMode, edgeUrl),
#   - the worker baseline is taken (edari-archive.js --baseline),
#   - the local modes file has archive (and telegram) = edari.
# Registering the task does NOT send anything: the wrapper stays idle until the
# archive domain is on Edari, and uploads/sends only while
# archive-enabled.flag exists. Use -WhatIf to print the task only.
#
# Task: "TOBACCO Edari Archive", every 2 minutes by default (a full snapshot
# takes ~12 s), LOQ S4U (no stored password), MultipleInstances IgnoreNew plus
# the wrapper's own runner.lock, 6 minute limit, through the deploy-gate
# launcher so deploying.flag applies. The 6 minute limit stops only the
# launcher, not its children (incident 2026-12-18: an orphaned cycle held
# runner.lock ~16 hours); the wrapper therefore bounds its own node calls
# (-CycleTimeoutSeconds 300, below this limit) and stops stuck holders of the
# lock older than -StaleLockMinutes itself. Starts again after a reboot or a network
# outage by itself: queued documents wait in the local store and are sent on
# the next cycle that reaches the network.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari Archive" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 2,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari Archive"
$scriptRel = "tools/edari-read/run-edari-archive.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($IntervalMinutes -lt 1 -or $IntervalMinutes -gt 60) { throw "IntervalMinutes must be 1..60." }

$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`""
if ($WhatIf) {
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
    -ExecutionTimeLimit (New-TimeSpan -Minutes 6) `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). Sending stays off until archive-enabled.flag exists and archive = edari."
