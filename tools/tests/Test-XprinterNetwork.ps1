#Requires -Version 5.1
# ============================================================
# Test-XprinterNetwork.ps1  (ASCII only)
#
# Behavioural test for tools/edari-read/xprinter-network.ps1 on Windows PowerShell 5.1:
# the script parses, Probe is read-only JSON, Plan/Apply refuse without a role, and Apply refuses
# without -ConfirmOwnerApproval BEFORE touching any printer. No printer, port or share is changed.
# ============================================================
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script = Join-Path (Join-Path $repoRoot 'tools') (Join-Path 'edari-read' 'xprinter-network.ps1')
$psExe = (Get-Process -Id $PID).Path
$failures = New-Object System.Collections.ArrayList
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { Write-Host "  ok  : $Message" } else { [void]$failures.Add($Message); Write-Host "  FAIL: $Message" }
}
function Invoke-Xp([string[]]$ArgList) {
    # 5.1 wraps a child's stderr in ErrorRecords; under 'Stop' the first one would abort the test itself.
    $ErrorActionPreference = 'Continue'
    $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File $script @ArgList 2>&1
    [pscustomobject]@{ Code = $LASTEXITCODE; Text = (($out | ForEach-Object { "$_" }) -join "`n") }
}

$errs = $null
[void][System.Management.Automation.Language.Parser]::ParseFile($script, [ref]$null, [ref]$errs)
Assert-True (@($errs).Count -eq 0) 'script parses under 5.1'

$before = @(Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.PortName, $_.Shared }) -join ';'

$r = Invoke-Xp @('-Mode', 'Probe')
Assert-True ($r.Code -eq 0) 'Probe exits 0'
$j = $null
try { $j = $r.Text | ConvertFrom-Json } catch { $j = $null }
Assert-True ($null -ne $j -and $j.Computer -eq $env:COMPUTERNAME) 'Probe prints JSON with this computer name'

$r = Invoke-Xp @('-Mode', 'Plan')
Assert-True ($r.Code -ne 0 -and $r.Text -match 'need -Role') 'Plan without -Role is refused'

$r = Invoke-Xp @('-Mode', 'Apply', '-Role', 'Client', '-HostName', 'ozk-test-host')
Assert-True ($r.Code -ne 0 -and $r.Text -match 'ConfirmOwnerApproval') 'Apply without -ConfirmOwnerApproval is refused'

$r = Invoke-Xp @('-Mode', 'Plan', '-Role', 'Client')
Assert-True ($r.Code -eq 0 -and $r.Text -match 'client needs -HostName') 'Client plan without -HostName lists a stop reason'

$after = @(Get-Printer -ErrorAction SilentlyContinue | ForEach-Object { '{0}|{1}|{2}' -f $_.Name, $_.PortName, $_.Shared }) -join ';'
Assert-True ($before -eq $after) 'no printer changed'

if ($failures.Count) { Write-Host ("{0} failure(s)" -f $failures.Count); exit 1 }
Write-Host 'xprinter-network: all checks passed'
