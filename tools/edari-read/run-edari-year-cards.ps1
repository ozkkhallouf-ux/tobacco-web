#Requires -Version 5.1
# ============================================================
# run-edari-year-cards.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Owner request 2026-12-30: fills the year-linking page (migration 75) with the item, customer/supplier, cash box
# and warehouse cards of two Edari company years (older first), the last payment/invoice/movement of the older year
# and both years' stock quantities. READ ONLY on Edari: a 'closing' and a 'cards' snapshot, then
# the edari-year-cards worker. It links nothing; only the owner approves links on the page.
#
# Without -Apply: dry run (counts only, no sign-in, no network). By hand, or by run-edari-control-scan.ps1 while
# its year-cards-enabled.flag exists.
# The worker identity is read from -EnvFile only with -Apply, into this process only, and cleared at the end.
# The snapshots hold names, phones and balances: they are deleted at the end of every run.
# ============================================================
[CmdletBinding()]
param(
    [string[]]$Alias = @(),
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$StateDir = 'C:\ProgramData\OZK\control\year-cards',
    [string]$NodeExe = 'node.exe',
    [switch]$Apply
)
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-year-cards.js'
$snapshotScript = Join-Path $PSScriptRoot 'edari-snapshot.ps1'
# Default: the two newest company years of fiscal-years.json, older first.
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
if (-not $Alias) { $Alias = @(Get-EdariFiscalYears | Sort-Object year | Select-Object -Last 2 | ForEach-Object { $_.alias }) }
$Alias = @($Alias | ForEach-Object { $_ -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ })
if ($Alias.Count -ne 2) { throw 'edari year cards: exactly two company aliases' }

$keys = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
$runDir = Join-Path $StateDir ('run-' + [Guid]::NewGuid().ToString('N'))
$code = 1
try {
    $nodeArgs = @($worker)
    foreach ($a in $Alias) {
        $snapProfile = $(if ($a -eq $Alias[0]) { 'closing' } else { 'cards' })
        $out = @(& $snapshotScript -Alias $a -Profile $snapProfile -OutRoot (Join-Path $runDir $a))
        $nodeArgs += @('--snapshot', [string]($out | Select-Object -Last 1))
    }
    if ($Apply) {
        $nodeArgs += @('--apply', '--links-out', (Join-Path $StateDir 'fiscal-links.json'))
        foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
            $i = $raw.IndexOf('=')
            if ($i -lt 1) { continue }
            $k = $raw.Substring(0, $i).Trim()
            if ($keys -contains $k) { [Environment]::SetEnvironmentVariable($k, $raw.Substring($i + 1).Trim().Trim('"'), 'Process') }
        }
    }
    # 5.1: native stderr under Stop becomes a terminating error; the exit code is what counts here.
    $ErrorActionPreference = 'Continue'
    & $NodeExe @nodeArgs 2>&1 | ForEach-Object { [string]$_ }
    $code = $LASTEXITCODE
} finally {
    foreach ($k in $keys) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
    if (Test-Path -LiteralPath $runDir) { Remove-Item -LiteralPath $runDir -Recurse -Force }
}
exit $code
