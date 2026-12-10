#Requires -Version 5.1
# ============================================================
# xprinter-network.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. Lets the Edari autoprint worker on OZK2026 print 80mm cashier receipts on the
# XPRINTER that is plugged (USB) into the accountant PC, WITHOUT touching the cashier renderer:
# ozk-print-bridge\live-renderer\OzkReceiptRenderer.psm1 only accepts a LOCAL queue named exactly
# 'XPRINTER XP-T80Q 80MM'. So:
#   host   (accountant PC): the existing XPRINTER queue is shared as OZK-XP80 (nothing else changes);
#   client (OZK2026)      : a local queue with that exact name is added on a Local Port '\\<host>\OZK-XP80'
#                           with the 'Generic / Text Only' driver. RAW ESC/POS jobs pass through unchanged.
#
# Modes:
#   Probe       (default, read-only, any machine): printers, ports, shares, spooler/server services,
#               file-and-printer-sharing firewall group, and (with -HostName) TCP 445 reachability.
#   Plan        read-only: prints exactly what -Apply would change for -Role Host|Client, and refuses
#               if a precondition fails. Nothing is changed.
#   Apply       elevated, OWNER ONLY, AFTER WORKING HOURS (owner rule 2026-12-10: no staff-setting change
#               during work hours). Requires -Role and -ConfirmOwnerApproval. Never deletes or renames a
#               printer; refuses if the client queue name already exists.
#
# Rollback:
#   host  : Set-Printer -Name 'XPRINTER XP-T80Q 80MM' -Shared $false
#   client: Remove-Printer -Name 'XPRINTER XP-T80Q 80MM'; Remove-PrinterPort -Name '\\<host>\OZK-XP80'
#           (client only: the host's own XPRINTER queue is never removed by this script)
#
# Unproven until the after-hours test: whether the OZK2026 spooler can open \\<host>\OZK-XP80 with the
# account the worker runs as (workgroup machines; no stored credential is created here). Probe reports it;
# a failing test means this path stops and the owner decides (no password is ever typed by this script).
# ============================================================
[CmdletBinding()]
param(
    [ValidateSet('Probe', 'Plan', 'Apply')][string]$Mode = 'Probe',
    [ValidateSet('', 'Host', 'Client')][string]$Role = '',
    [string]$HostName = '',
    [string]$ShareName = 'OZK-XP80',
    [switch]$ConfirmOwnerApproval
)

$ErrorActionPreference = 'Stop'
$CashierQueue = 'XPRINTER XP-T80Q 80MM'
$ClientDriver = 'Generic / Text Only'

function Get-OzkPrinterRows {
    @(Get-Printer -ErrorAction SilentlyContinue | ForEach-Object {
        [pscustomobject]@{ Name = $_.Name; Driver = $_.DriverName; Port = $_.PortName; Shared = $_.Shared; ShareName = $_.ShareName; Type = "$($_.Type)"; Status = "$($_.PrinterStatus)" }
    })
}

function Get-OzkProbe {
    $printers = Get-OzkPrinterRows
    $cashier = @($printers | Where-Object { $_.Name -eq $CashierQueue })
    $port = $null
    if ($cashier.Count -eq 1) { $port = Get-PrinterPort -Name $cashier[0].Port -ErrorAction SilentlyContinue }
    $fw = @(Get-NetFirewallRule -DisplayGroup 'File and Printer Sharing' -ErrorAction SilentlyContinue | Where-Object { $_.Direction -eq 'Inbound' })
    $reach = $null
    if ($HostName) {
        $t = Test-NetConnection -ComputerName $HostName -Port 445 -WarningAction SilentlyContinue
        $share = $null
        if ($t.TcpTestSucceeded) { $share = Test-Path -LiteralPath ('\\{0}\{1}' -f $HostName, $ShareName) -ErrorAction SilentlyContinue }
        $reach = [pscustomobject]@{ Host = $HostName; Tcp445 = [bool]$t.TcpTestSucceeded; ShareVisibleToThisUser = $share }
    }
    [pscustomobject]@{
        Computer       = $env:COMPUTERNAME
        User           = [Security.Principal.WindowsIdentity]::GetCurrent().Name
        Elevated       = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
        Spooler        = "$((Get-Service Spooler -ErrorAction SilentlyContinue).Status)"
        LanmanServer   = "$((Get-Service LanmanServer -ErrorAction SilentlyContinue).Status)"
        FileSharingFw  = @($fw | ForEach-Object { '{0}={1}/{2}' -f $_.DisplayName, $_.Enabled, $_.Profile })
        CashierQueue   = $(if ($cashier.Count -eq 1) { $cashier[0] } else { "count=$($cashier.Count)" })
        CashierPort    = $(if ($port) { [pscustomobject]@{ Name = $port.Name; Description = $port.Description; HostAddress = $port.PrinterHostAddress } } else { $null })
        GenericTextDrv = [bool](Get-PrinterDriver -Name $ClientDriver -ErrorAction SilentlyContinue)
        Reach          = $reach
        Printers       = $printers
    }
}

function Get-OzkPlan {
    if (-not $Role) { throw 'Plan/Apply need -Role Host|Client' }
    $p = Get-OzkProbe
    $steps = New-Object System.Collections.Generic.List[string]
    $stop = New-Object System.Collections.Generic.List[string]
    if ($Role -eq 'Host') {
        if ($p.CashierQueue -is [string]) { $stop.Add("host has no single local queue '$CashierQueue' ($($p.CashierQueue))") }
        elseif ($p.CashierQueue.Shared -and $p.CashierQueue.ShareName -eq $ShareName) { $steps.Add("already shared as $ShareName - nothing to do") }
        elseif ($p.CashierQueue.Shared) { $stop.Add("queue already shared under another name '$($p.CashierQueue.ShareName)' - owner decides") }
        else { $steps.Add("Set-Printer -Name '$CashierQueue' -Shared `$true -ShareName '$ShareName'") }
        if ($p.LanmanServer -ne 'Running') { $stop.Add("LanmanServer is '$($p.LanmanServer)' - sharing cannot work") }
    } else {
        if (-not $HostName) { $stop.Add('client needs -HostName <accountant PC name or IP>') }
        if (-not ($p.CashierQueue -is [string]) -or $p.CashierQueue -ne 'count=0') { $stop.Add("a queue named '$CashierQueue' already exists here - refusing to add a second one") }
        if (-not $p.GenericTextDrv) { $steps.Add("Add-PrinterDriver -Name '$ClientDriver'") }
        if ($p.Reach -and -not $p.Reach.Tcp445) { $stop.Add("TCP 445 to $HostName unreachable") }
        $unc = '\\{0}\{1}' -f $HostName, $ShareName
        if (-not (Get-PrinterPort -Name $unc -ErrorAction SilentlyContinue)) { $steps.Add("Add-PrinterPort -Name '$unc'") }
        $steps.Add("Add-Printer -Name '$CashierQueue' -DriverName '$ClientDriver' -PortName '$unc'")
    }
    [pscustomobject]@{ Role = $Role; Computer = $p.Computer; Steps = @($steps); Stop = @($stop); Probe = $p }
}

switch ($Mode) {
    'Probe' { Get-OzkProbe | ConvertTo-Json -Depth 5; break }
    'Plan'  { Get-OzkPlan | ConvertTo-Json -Depth 5; break }
    'Apply' {
        if (-not $ConfirmOwnerApproval) { throw 'Apply changes printer settings: owner approval (-ConfirmOwnerApproval) after working hours only.' }
        $plan = Get-OzkPlan
        if (-not $plan.Probe.Elevated) { throw 'Apply needs an elevated PowerShell.' }
        if ($plan.Stop.Count) { $plan | ConvertTo-Json -Depth 5; throw ('refused: ' + ($plan.Stop -join '; ')) }
        if ($Role -eq 'Host') {
            if ($plan.Steps -notcontains "already shared as $ShareName - nothing to do") {
                Set-Printer -Name $CashierQueue -Shared $true -ShareName $ShareName
            }
        } else {
            $unc = '\\{0}\{1}' -f $HostName, $ShareName
            if (-not (Get-PrinterDriver -Name $ClientDriver -ErrorAction SilentlyContinue)) { Add-PrinterDriver -Name $ClientDriver }
            if (-not (Get-PrinterPort -Name $unc -ErrorAction SilentlyContinue)) { Add-PrinterPort -Name $unc }
            Add-Printer -Name $CashierQueue -DriverName $ClientDriver -PortName $unc
        }
        Write-Output ('APPLIED role={0}; nothing was printed. Next: one receipt with print-edari-receipt.ps1 -WhatIf, then one real receipt with owner approval.' -f $Role)
        Get-OzkProbe | ConvertTo-Json -Depth 5
    }
}
