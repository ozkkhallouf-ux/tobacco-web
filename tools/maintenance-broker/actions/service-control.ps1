#Requires -Version 5.1
# Broker action "service-control": Start/Stop/Restart ONE Windows service whose exact
# name is in the catalogue enum. It never changes start type, account or binary path.
param(
    [Parameter(Mandatory = $true)][string]$Name,
    [Parameter(Mandatory = $true)][string]$Operation
)
$ErrorActionPreference = 'Stop'
$svc = Get-Service -Name $Name -ErrorAction SilentlyContinue
if ($null -eq $svc -or $svc.Name -ne $Name) { Write-Output ('service not found: ' + $Name); exit 2 }
Write-Output ('before: ' + $svc.Status)
switch ($Operation) {
    'Start'   { Start-Service -Name $Name }
    'Stop'    { Stop-Service -Name $Name }
    'Restart' { Restart-Service -Name $Name }
    default   { Write-Output ('unknown operation ' + $Operation); exit 2 }
}
$svc.Refresh()
Write-Output ('after: ' + $svc.Status)
exit 0
