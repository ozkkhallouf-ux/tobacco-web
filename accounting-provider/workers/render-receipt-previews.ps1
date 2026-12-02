# Edari 80mm receipt previews -> PNG files. Files only: no printer, no network, no database.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File accounting-provider\workers\render-receipt-previews.ps1 `
#       -InputDir <folder of receipt\*.json from edari-print-preview.js> -OutDir <folder>
#
# Renders with ozk-print-bridge\live-renderer\OzkReceiptRenderer.psm1: the design printed today on the
# cashier (golden f7806b56) plus the long-receipt fix. NOT the older ozk-print-bridge\OzkReceiptRenderer.psm1,
# whose 118 px total column wraps 7-digit SYP line totals onto a second line (preview of invoice 6994).
# In the live design every table number goes through Draw-OzkFittedNumber (140 px, the font shrinks for
# that cell only, never wraps); totals-block values go through Draw-OzkFittedValue (260 px, same rule).
#
# Only Save-OzkReceiptPreview is called. Send-OzkReceiptToPrinter is never referenced by this script.
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$InputDir,
    [Parameter(Mandatory = $true)][string]$OutDir
)

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$bridgeDir = Join-Path $repoRoot "ozk-print-bridge"
$rendererPath = Join-Path (Join-Path $bridgeDir "live-renderer") "OzkReceiptRenderer.psm1"
$logoPath = Join-Path (Join-Path $bridgeDir "assets") "ozk-receipt-horse-logo.png"
foreach ($p in @($rendererPath, $logoPath)) {
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing: $p" }
}
if (-not (Test-Path -LiteralPath $InputDir -PathType Container)) { throw "InputDir not found: $InputDir" }
if (-not (Test-Path -LiteralPath $OutDir -PathType Container)) { [void](New-Item -ItemType Directory -Path $OutDir -Force) }

Import-Module $rendererPath -Force -DisableNameChecking

$results = @()
$files = @(Get-ChildItem -LiteralPath $InputDir -Filter "*.json" | Sort-Object Name)
if ($files.Count -eq 0) { throw "No receipt JSON files in $InputDir" }
foreach ($f in $files) {
    $receipt = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($null -eq $receipt.Lines -or $null -eq $receipt.NetTotal) { throw "$($f.Name): not a receipt model (Lines/NetTotal missing)" }
    $png = Join-Path $OutDir ([IO.Path]::ChangeExtension($f.Name, ".png"))
    $saved = Save-OzkReceiptPreview -Receipt $receipt -LogoPath $logoPath -Path $png
    $results += [pscustomobject]@{ Receipt = $f.Name; Png = $saved; Lines = @($receipt.Lines).Count; Currency = [string]$receipt.CurrencyIso; PhysicalPrintSubmitted = $false }
}
$results | Format-Table -AutoSize | Out-String -Width 220
