#Requires -Version 5.1
# Broker action "install-component": runs a component installer FROM THE APPROVED
# windows-production TREE ONLY. Trust root = the Omar-approved Windows release:
#   - repo HEAD must equal DeployGate state.json lastDeployedSha (no drift),
#   - the working tree must be clean (no local edits to the installer),
#   - the installer path is fixed here per component (the request cannot name a path).
# Each installer keeps its own backup/verify/rollback (e.g. manual-a4-print/install-or-update.ps1).
param(
    [Parameter(Mandatory = $true)][string]$Component,
    [Parameter(Mandatory = $true)][string]$Mode,
    [string]$BackupId = ''
)
$ErrorActionPreference = 'Stop'
$installers = @{
    'ManualA4Print' = 'tools/manual-a4-print/install-or-update.ps1'
}
if (-not $installers.ContainsKey($Component)) { Write-Output ('unknown component ' + $Component); exit 2 }
$gateDir = Join-Path $env:ProgramData 'OZK-TOBACCO\DeployGate'
$config = Get-Content -LiteralPath (Join-Path $gateDir 'gate-config.json') -Raw | ConvertFrom-Json
$state = Get-Content -LiteralPath (Join-Path $gateDir 'state.json') -Raw | ConvertFrom-Json
$repo = [string]$config.repoPath
$git = @('-c', ('safe.directory=' + ($repo -replace '\\', '/')), '-C', $repo)
$head = (& git @git rev-parse HEAD).Trim()
if ($head -ne [string]$state.lastDeployedSha) { Write-Output ('HEAD ' + $head + ' is not the approved release ' + $state.lastDeployedSha); exit 3 }
$dirty = @(& git @git status --porcelain --untracked-files=no)
if ($dirty.Count -gt 0) { Write-Output 'working tree has local changes; refusing'; exit 3 }
$installer = Join-Path $repo ($installers[$Component] -replace '/', '\')
Write-Output ('component=' + $Component + ' mode=' + $Mode + ' release=' + $head)
switch ($Mode) {
    'DryRun'          { & $installer -DryRun }
    'Apply'           { & $installer }
    'ApplyStopServer' { & $installer -StopServer }
    'Rollback'        { if (-not $BackupId) { Write-Output 'Rollback needs -BackupId'; exit 2 }; & $installer -Rollback $BackupId }
    default           { Write-Output ('unknown mode ' + $Mode); exit 2 }
}
if ($LASTEXITCODE) { exit $LASTEXITCODE }
exit 0
