# ============================================================
# register-edari-autoprint-task.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT REGISTERED. Run only with the owner's explicit approval, after:
#   - the mapping print section is approved after a paper test,
#   - the emitter ledger migration is applied and the worker env file exists,
#   - this commit is released to windows-production through the deploy gate,
#   - C:\ProgramData\OZK-TOBACCO\EdariAutoPrint\config.json is written from
#     tools/edari-read/edari-autoprint.config.example.json.
# Registering the task does NOT switch printing to Edari: the worker stays idle
# until print_auto primary = edari, and prints only while print-enabled.flag
# exists in the state directory (otherwise dry run: rendered files only).
#
# Task: "TOBACCO Edari AutoPrint", every minute, LOQ S4U (no stored password),
# each run loops a cycle every -LoopSeconds (default 10) for 50 seconds, so a receipt
# comes out seconds after the invoice is posted (owner 2026-12-10 11:06Z); 0 = one cycle,
# MultipleInstances IgnoreNew, 4 minute limit, through the deploy-gate launcher
# so deploying.flag and the writer allowlist apply.
# -Watch (owner 2026-12-10 13:26Z, instant print): the task instead starts the resident
# watcher (run-edari-autoprint.ps1 -Watch, one open read-only connection, 1 s probe) at boot
# and every 5 minutes if it is not running; each run lives up to 24 h, then the next start
# takes over. Same launcher, flag, ledger and gates.
#
# Remove:  Unregister-ScheduledTask -TaskName "TOBACCO Edari AutoPrint" -Confirm:$false
# ============================================================
param(
    [int]$IntervalMinutes = 1,
    [ValidateRange(0, 60)][int]$LoopSeconds = 10,
    [switch]$Watch,
    [string]$Launcher = "C:\ProgramData\OZK-TOBACCO\DeployGate\run-repo-task.ps1",
    [string]$UserId = "$env:USERDOMAIN\$env:USERNAME",
    [switch]$WhatIf
)

$ErrorActionPreference = "Stop"
$taskName = "TOBACCO Edari AutoPrint"
$scriptRel = "tools/edari-read/run-edari-autoprint.ps1"
$scriptPath = Join-Path (Split-Path -Parent $PSScriptRoot) $scriptRel
if (-not (Test-Path -LiteralPath $scriptPath -PathType Leaf)) { throw "missing $scriptPath" }
if ($IntervalMinutes -lt 1) { throw "IntervalMinutes must be 1 or more." }
$arg = "-NoProfile -ExecutionPolicy Bypass -File `"$Launcher`" -Script `"$scriptRel`" -Print"
if ($Watch) { $arg += " -Watch -WatchMinutes 1440" }
elseif ($LoopSeconds -gt 0) { $arg += " -LoopSeconds $LoopSeconds -LoopBudgetSeconds 50" }
if ($WhatIf) {
    Write-Host ("WHATIF {0}: every {1} min{4} as {2} (S4U): powershell.exe {3}" -f $taskName, $IntervalMinutes, $UserId, $arg, $(if ($Watch) { ' + at boot (watcher)' } else { '' }))
    exit 0
}

if ($scriptPath -like "*\.claude\worktrees\*") { throw "run this from the main repository copy, not a temporary worktree." }
if ($env:COMPUTERNAME -ne "OZK2026") { throw "this task belongs on OZK2026 only." }
if (($UserId -split '\\')[-1] -ne "LOQ") { throw "the task must run as LOQ." }
if (-not (Test-Path -LiteralPath $Launcher -PathType Leaf)) { throw "deploy-gate launcher not found: $Launcher" }
if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) { throw "task already exists: review it before replacing." }

$action = New-ScheduledTaskAction -Execute "powershell.exe" -Argument $arg
$limit = New-TimeSpan -Minutes 4
if ($Watch) {
    if ($IntervalMinutes -lt 5) { $IntervalMinutes = 5 }
    $limit = New-TimeSpan -Hours 25
    $trigger = @(
        (New-ScheduledTaskTrigger -AtStartup),
        (New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes))
    )
} else {
    $trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(2) -RepetitionInterval (New-TimeSpan -Minutes $IntervalMinutes)
}
$settings = New-ScheduledTaskSettingsSet `
    -ExecutionTimeLimit $limit `
    -MultipleInstances IgnoreNew `
    -StartWhenAvailable `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries
$principal = New-ScheduledTaskPrincipal -UserId $UserId -LogonType S4U -RunLevel Limited
Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal | Out-Null
Write-Host "Registered $taskName (not started). Paper stays off until print-enabled.flag exists and print_auto = edari."
