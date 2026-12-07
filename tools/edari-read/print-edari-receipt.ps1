#Requires -Version 5.1
# ============================================================
# print-edari-receipt.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. Prints ONE 80mm cashier receipt (receipt model JSON written by the
# Edari autoprint worker) with the live cashier renderer:
#   ozk-print-bridge\live-renderer\OzkReceiptRenderer.psm1 -> Send-OzkReceiptToPrinter
# No new drawing or printing code: the module itself restricts the queue to the cashier printer
# and refuses without -ConfirmPhysicalPrint. The worker calls this script only when --print is
# passed, print-enabled.flag exists and the emitter ledger is enforced.
#
#   -WhatIf : render a PNG preview next to the JSON (Save-OzkReceiptPreview) and print nothing.
# ============================================================
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ReceiptPath,
    [Parameter(Mandatory = $true)][string]$PrinterName,
    [switch]$ConfirmPhysicalPrint,
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$bridgeDir = Join-Path $repoRoot 'ozk-print-bridge'
$rendererPath = Join-Path (Join-Path $bridgeDir 'live-renderer') 'OzkReceiptRenderer.psm1'
$logoPath = Join-Path (Join-Path $bridgeDir 'assets') 'ozk-receipt-horse-logo.png'
foreach ($p in @($rendererPath, $logoPath, $ReceiptPath)) {
    if (-not (Test-Path -LiteralPath $p -PathType Leaf)) { throw "Missing: $p" }
}
$receipt = [IO.File]::ReadAllText($ReceiptPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
if ($null -eq $receipt.Lines -or $null -eq $receipt.NetTotal -or $null -eq $receipt.InvoiceNumber) { throw 'not a receipt model (Lines/NetTotal/InvoiceNumber missing)' }

Import-Module $rendererPath -Force -DisableNameChecking
if ($WhatIf) {
    $png = Save-OzkReceiptPreview -Receipt $receipt -LogoPath $logoPath -Path ([IO.Path]::ChangeExtension($ReceiptPath, '.png'))
    Write-Output ('WHATIF preview {0}; nothing sent to {1}' -f $png, $PrinterName)
    exit 0
}
if (-not $ConfirmPhysicalPrint) { throw 'Physical printing requires -ConfirmPhysicalPrint.' }
$r = Send-OzkReceiptToPrinter -Receipt $receipt -LogoPath $logoPath -PrinterName $PrinterName -ConfirmPhysicalPrint
Write-Output ('submitted invoice {0} job {1} to {2}' -f $receipt.InvoiceNumber, $r.JobId, $r.PrinterName)
