#Requires -Version 5.1
# ============================================================
# sync-edari-bulletin-stock.ps1  (ASCII only: Windows PowerShell 5.1)
#
# One cycle: copies the latest published Edari stock report (inventory_reports, summary.provider = edari) into
# approved_price_items.stock_qty, which the price bulletin, the site and the shortage alerts read. This is the live
# half of the old "TOBACCO Ameen Sync" task, with nothing of Al-Ameen in it: no SQL connection, no query file.
#
# The matching rule and the full-unit rule are the same functions as before (tools/lib/bulletin-stock.ps1). The report
# must be under 30 minutes old, or confirmed by the publisher in the last 30 minutes as still current. It only writes rows whose full units or availability changed, so running next to the
# old task during the changeover gives the same result and never two different values.
#
# Safety: works only while the stock domain is on Edari (fail closed); one Supabase session per cycle, always closed;
# -DryRun reads everything and reports how many rows would change, writing nothing.
# Exit 0: done, or nothing to do. Exit 1: failed (the reason is in the log, never a secret).
# ============================================================
[CmdletBinding()]
param(
    [string]$LogPath = '',
    [switch]$DryRun
)

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
[Net.ServicePointManager]::Expect100Continue = $false

$toolsDir = Split-Path -Parent $PSScriptRoot
if (-not $LogPath) { $LogPath = Join-Path (Split-Path -Parent $toolsDir) 'logs\edari-bulletin-stock.log' }
. (Join-Path $toolsDir 'lib\accounting-domain-gate.ps1')
. (Join-Path $toolsDir 'lib\bulletin-stock.ps1')

function Write-AgentLog($Message) {
    $line = '{0} {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $Message
    Write-Host $line
    $dir = Split-Path -Parent $LogPath
    if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Add-Content -LiteralPath $LogPath -Value $line -Encoding UTF8
}

function Get-RequiredSetting([string]$Name) {
    $value = Get-OzkDomainGateSetting $Name
    if (-not $value) { throw "Missing environment variable: $Name" }
    return $value
}

function Invoke-BulletinStockCycle {
    $url = (Get-RequiredSetting 'TOBACCO_SUPABASE_URL').TrimEnd('/')
    $key = Get-RequiredSetting 'TOBACCO_SUPABASE_PUBLIC_KEY'
    $session = Get-SupabaseSession -Url $url -ApiKey $key -Email (Get-RequiredSetting 'TOBACCO_SYNC_EMAIL') -Password (Get-RequiredSetting 'TOBACCO_SYNC_PASSWORD')
    try {
        if (-not (Test-OzkEdariDomainActive -Domain 'stock' -ModesReader { Read-OzkAccountingModesLive -AccessToken $session.access_token })) {
            Write-AgentLog 'Bulletin stock: idle, the stock domain is not on Edari (or could not be read).'
            return
        }
        $edari = Get-LatestEdariStockReport -SupabaseUrl $url -ApiKey $key -Session $session -CatchUp:$DryRun
        if (-not $edari.Report) {
            Write-AgentLog ('Bulletin stock: skipped - ' + $edari.Reason)
            return
        }
        $changed = Sync-PriceListStockOnFullUnitChange -SupabaseUrl $url -ApiKey $key -Session $session -Report $edari.Report -DryRun:$DryRun
        Write-AgentLog ('Bulletin stock: {0} items in the Edari report, {1} rows {2}.' -f $edari.Report.Items.Count, $changed, $(if ($DryRun) { 'would change (dry run, nothing written)' } else { 'updated' }))
    } finally {
        Close-OzkSupabaseSession -Url $url -ApiKey $key -AccessToken $session.access_token
    }
}

if ($MyInvocation.InvocationName -ne '.') {
    try { Invoke-BulletinStockCycle; exit 0 }
    catch { Write-AgentLog ('Bulletin stock: FAILED - {0}' -f $_.Exception.Message); exit 1 }
}
