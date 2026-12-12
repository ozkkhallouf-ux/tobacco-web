#Requires -Version 5.1
# Broker action "deploy-gate": runs the INSTALLED deploy gate (never the repo copy).
# All release checks, backups, rollback records and task guards live in the gate itself.
param(
    [Parameter(Mandatory = $true)][string]$Mode,
    [string]$To = '',
    [string]$Component = ''
)
$ErrorActionPreference = 'Stop'
$gate = Join-Path $env:ProgramData 'OZK-TOBACCO\DeployGate\deploy-gate.ps1'
if (-not (Test-Path -LiteralPath $gate)) { Write-Output 'deploy gate is not installed'; exit 2 }
if ($Mode -eq 'Rollback' -and -not $To) { Write-Output 'Rollback needs -To <sha>'; exit 2 }
if ($Mode -eq 'AckRestart' -and -not $Component) { Write-Output 'AckRestart needs -Component'; exit 2 }
$splat = @{ Mode = $Mode }
if ($To) { $splat['To'] = $To }
if ($Component) { $splat['Components'] = @($Component) }
& $gate @splat
if ($LASTEXITCODE) { exit $LASTEXITCODE }
exit 0
