#Requires -Version 5.1
# ============================================================
# test-fiscal-year.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Is a company year ready to become the active one, or (with -After) did the switch really take effect on this
# device? READ ONLY: one 'cards' snapshot of that company, deleted at the end, plus local files. It activates nothing.
#   .\tools\edari-read\test-fiscal-year.ps1 -Year 2027          before
#   .\tools\edari-read\test-fiscal-year.ps1 -Year 2027 -After   after the Windows release
# Exit code: 0 ready, 2 a condition still waits, 1 failed. docs/ai/topics/fiscal-year-activation.md
# ============================================================
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][ValidateRange(2026, 2099)][int]$Year,
    [switch]$After,
    [string]$CardsDir = 'C:\ProgramData\OZK\control\year-cards',
    [string]$NoBalanceFile = 'C:\ProgramData\OZK-TOBACCO\EdariAutoPrint\no-balance-parties.json',
    [string[]]$ConfigFile = @('C:\ProgramData\OZK\ManualA4Print\app\tools\manual-a4-print\config.json', 'C:\ProgramData\OZK\CashierReprint\config.json', 'C:\ProgramData\OZK-TOBACCO\EdariAutoPrint\config.json'),
    [string]$NodeExe = 'node.exe'
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-fiscal-year-check.js'
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$company = @(Get-EdariFiscalYears | Where-Object { [int]$_.year -eq $Year })
if ($company.Count -ne 1) { throw ('fiscal year check: ' + $Year + ' is not in fiscal-years.json') }
$runDir = Join-Path ([IO.Path]::GetTempPath()) ('ozk-fy-check-' + [Guid]::NewGuid().ToString('N'))
$code = 1
try {
    $out = @(& (Join-Path $PSScriptRoot 'edari-snapshot.ps1') -Alias $company[0].alias -Profile cards -OutRoot $runDir)
    $nodeArgs = @($worker, '--year', [string]$Year, '--snapshot', [string]($out | Select-Object -Last 1), '--links', (Join-Path $CardsDir 'fiscal-links.json'),
        '--tail', (Join-Path $CardsDir 'previous-year-tail.json'), '--no-balance', $NoBalanceFile)
    foreach ($f in $ConfigFile) { $nodeArgs += @('--config', $f) }
    if ($After) { $nodeArgs += '--after' }
    $ErrorActionPreference = 'Continue'
    & $NodeExe @nodeArgs 2>&1 | ForEach-Object { [string]$_ }
    $code = $LASTEXITCODE
} finally {
    if (Test-Path -LiteralPath $runDir) { Remove-Item -LiteralPath $runDir -Recurse -Force }
}
exit $code
