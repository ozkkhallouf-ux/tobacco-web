# 80mm receipt: large USD/SYP amounts never wrap or get clipped (Edari previews use the live renderer).
#
# Renderer: ozk-print-bridge/live-renderer/OzkReceiptRenderer.psm1 (the design printed today + long-receipt fix).
# Fixtures: accounting-provider/__tests__/fixtures/receipt-previews/*.json (synthetic, no production data):
#   short USD, 7-digit SYP lines (the invoice 6994 case), very large SYP (billions, negative balance),
#   large USD, 40-line SYP.
#
# What is proven (Windows: GDI+ and Tahoma):
#   1) render-receipt-previews.ps1 turns every fixture into a 576 px PNG; no printer call exists in the script.
#   2) Every table number (total, unit price, quantity) fits its column on ONE line at a font >= 12 px,
#      measured exactly like Draw-OzkFittedNumber (same StringFormat, same columns 140/140/68).
#   3) Every totals-block value fits the 260 px value column on one line, measured like Draw-OzkFittedValue
#      (starts at its own font, 24 px or net 27 px, shrinks that value only, never below 12 px).
#   4) Acceptance amounts 123,456,789.12 / 1,234,567,890.12 / 12,345,678,901.12 / 123,456,789,012.34 (and
#      negative) fit both the table column and the totals column. Before the fix the net total was clipped
#      at 11 digits (12,345,678,901.1).
[CmdletBinding()]
param([string]$OutDir = "")

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$renderer = Join-Path $repoRoot "ozk-print-bridge\live-renderer\OzkReceiptRenderer.psm1"
$previewScript = Join-Path $repoRoot "accounting-provider\workers\render-receipt-previews.ps1"
$fixtures = Join-Path $repoRoot "accounting-provider\__tests__\fixtures\receipt-previews"

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
    if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
    else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$scriptText = [IO.File]::ReadAllText($previewScript)
$rendererText = [IO.File]::ReadAllText($renderer) -replace "`r`n", "`n"
Assert "preview script: uses live-renderer" ($scriptText -match 'live-renderer')
Assert "preview script: never calls the printer" (($scriptText -replace '(?m)^\s*#.*$', '') -notmatch 'Send-OzkReceiptToPrinter')
Assert "live renderer: table totals go through Draw-OzkFittedNumber (140 px)" ($rendererText -match 'Draw-OzkFittedNumber \$graphics \(Format-OzkAmount \$line\.Total\) \$tableNumberFont 20 \$y 140 \$rowHeight')
Assert "live renderer: totals values go through Draw-OzkFittedValue (260 px)" ($rendererText -match 'Draw-OzkFittedValue \$graphics \$valueText \$font 20 \$y 260 42')
Assert "live renderer: no totals value drawn with plain Draw-OzkText" ($rendererText -notmatch 'Draw-OzkText \$graphics \$valueText')
$fixtureFiles = @(Get-ChildItem -LiteralPath $fixtures -Filter "*.json" | Sort-Object Name)
Assert "fixtures: 5 synthetic receipts" ($fixtureFiles.Count -eq 5)

if ($env:OS -ne "Windows_NT") {
    Write-Host "SKIP rendering and measuring (GDI+ and Tahoma need Windows)"
    Write-Host ""; Write-Host "$($script:pass) passed, $($script:fail) failed"
    if ($script:fail -gt 0) { exit 1 }; exit 0
}

Add-Type -AssemblyName System.Drawing
$inv = [Globalization.CultureInfo]::InvariantCulture
function Fmt-Amount($v) { ([double]$v).ToString("#,##0.00", $inv) }
function Fmt-Qty($v) { ([double]$v).ToString("#,##0.0#", $inv) }

$bitmap = New-Object Drawing.Bitmap(576, 100)
$bitmap.SetResolution(203, 203)
$g = [Drawing.Graphics]::FromImage($bitmap)
$g.TextRenderingHint = [Drawing.Text.TextRenderingHint]::SingleBitPerPixelGridFit
function New-Format([string]$Align) {
    $f = New-Object Drawing.StringFormat
    $f.Trimming = [Drawing.StringTrimming]::Word
    $f.FormatFlags = [Drawing.StringFormatFlags]::LineLimit
    $f.Alignment = if ($Align -eq "Center") { [Drawing.StringAlignment]::Center } else { [Drawing.StringAlignment]::Near }
    $f.LineAlignment = [Drawing.StringAlignment]::Center
    return $f
}
$center = New-Format "Center"
$left = New-Format "Left"
function Width-At([string]$Text, [float]$Px, $Format) {
    $font = New-Object Drawing.Font("Tahoma", $Px, [Drawing.FontStyle]::Bold, [Drawing.GraphicsUnit]::Pixel)
    try { return $g.MeasureString($Text, $font, (New-Object Drawing.SizeF([float]10000, [float]60)), $Format).Width } finally { $font.Dispose() }
}
# Same loop as Draw-OzkFittedNumber: 19 px, then one px at a time down to 12 px.
function Fitted-Size([string]$Text, [float]$Column, [int]$From = 19, $Format = $center) {
    for ($px = $From; $px -ge 12; $px--) { if ((Width-At $Text $px $Format) -le $Column) { return $px } }
    return 0
}

try {
    foreach ($f in $fixtureFiles) {
        $r = [IO.File]::ReadAllText($f.FullName, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $worst = 19
        foreach ($l in @($r.Lines)) {
            foreach ($cell in @(@((Fmt-Amount $l.Total), 140), @((Fmt-Amount $l.UnitPrice), 140), @((Fmt-Qty $l.Quantity), 68))) {
                $size = Fitted-Size $cell[0] $cell[1]
                if ($size -eq 0) { Write-Host ("DIAG {0}: '{1}' does not fit {2} px even at 12 px" -f $f.Name, $cell[0], $cell[1]) }
                if ($size -lt $worst) { $worst = $size }
            }
        }
        Assert ("{0}: every table number on one line (smallest font {1} px)" -f $f.Name, $worst) ($worst -ge 12)
        $values = @($r.GrossTotal, $r.Discount, $r.Payment)
        if ($r.PSObject.Properties["Extra"]) { $values += $r.Extra }
        if ($r.BalanceFound) { $values += @($r.PreviousBalance, $r.CurrentBalance) }
        $tooWide = @($values | Where-Object { (Fitted-Size (Fmt-Amount $_) 260 24 $left) -eq 0 })
        $netSize = Fitted-Size (Fmt-Amount $r.NetTotal) 260 27 $left
        Assert ("{0}: totals block values on one line in 260 px (net at {1} px)" -f $f.Name, $netSize) ($tooWide.Count -eq 0 -and $netSize -ge 12)
    }
    foreach ($v in @(123456789.12, 1234567890.12, 12345678901.12, 123456789012.34, -123456789012.34)) {
        $t = Fmt-Amount $v
        $tableSize = Fitted-Size $t 140
        $netSize = Fitted-Size $t 260 27 $left
        Assert ("acceptance {0}: table column at {1} px, net total at {2} px (>= 12)" -f $t, $tableSize, $netSize) ($tableSize -ge 12 -and $netSize -ge 12)
    }
} finally {
    $center.Dispose(); $left.Dispose(); $g.Dispose(); $bitmap.Dispose()
}

# Customer phone (2026-12-03, Omar): one line under the customer name only when the card has a phone;
# no phone = the same receipt height as before (no empty line, no extra space).
Import-Module $renderer -Force -DisableNameChecking
$logoPath = Join-Path (Join-Path (Join-Path $repoRoot "ozk-print-bridge") "assets") "ozk-receipt-horse-logo.png"
function Receipt-Height($Receipt) { $b = New-OzkReceiptBitmap -Receipt $Receipt -LogoPath $logoPath; try { return $b.Height } finally { $b.Dispose() } }
$base = [IO.File]::ReadAllText($fixtureFiles[0].FullName, [Text.Encoding]::UTF8) | ConvertFrom-Json
$hNone = Receipt-Height $base
$withEmpty = $base.PSObject.Copy(); $withEmpty | Add-Member -NotePropertyName CustomerPhone -NotePropertyValue "  " -Force
$withPhone = $base.PSObject.Copy(); $withPhone | Add-Member -NotePropertyName CustomerPhone -NotePropertyValue "0944123456" -Force
Assert "customer phone: blank phone adds no space" ((Receipt-Height $withEmpty) -eq $hNone)
Assert "customer phone: one 43 px line when present" ((Receipt-Height $withPhone) -eq ($hNone + 43))
$oneUnit = $base.PSObject.Copy(); $oneUnit | Add-Member -NotePropertyName QuantityByUnit -NotePropertyValue @([pscustomobject]@{ Unit = "كرتونة"; Quantity = 6 }) -Force
$twoUnits = $base.PSObject.Copy(); $twoUnits | Add-Member -NotePropertyName QuantityByUnit -NotePropertyValue @([pscustomobject]@{ Unit = "كرتونة"; Quantity = 6 }, [pscustomobject]@{ Unit = "شرحة"; Quantity = 2 }) -Force
$threeUnits = $base.PSObject.Copy(); $threeUnits | Add-Member -NotePropertyName QuantityByUnit -NotePropertyValue @([pscustomobject]@{ Unit = "كرتونة"; Quantity = 6 }, [pscustomobject]@{ Unit = "شرحة"; Quantity = 2 }, [pscustomobject]@{ Unit = "علبة"; Quantity = 321 }) -Force
Assert "quantity by unit: a single unit keeps the one «الكمية:» line" ((Receipt-Height $oneUnit) -eq $hNone)
Assert "quantity by unit: two units replace the line with two 43 px lines" ((Receipt-Height $twoUnits) -eq ($hNone + 43))
Assert "quantity by unit: three units add two lines" ((Receipt-Height $threeUnits) -eq ($hNone + 86))

$work = if ($OutDir) { $OutDir } else { Join-Path ([IO.Path]::GetTempPath()) ("ozk-receipt-large-" + [guid]::NewGuid().ToString("N")) }
try {
    & $previewScript -InputDir $fixtures -OutDir $work | Out-Host
    foreach ($f in $fixtureFiles) {
        $png = Join-Path $work ([IO.Path]::ChangeExtension($f.Name, ".png"))
        $ok = Test-Path -LiteralPath $png
        if ($ok) { $img = [Drawing.Image]::FromFile($png); try { $ok = ($img.Width -eq 576 -and $img.Height -gt 600) } finally { $img.Dispose() } }
        Assert ("{0}: PNG rendered 576 px wide" -f $f.Name) $ok
    }
    Write-Host "PNG for review: $work"
} finally {
    if (-not $OutDir) { Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ""
Write-Host "$($script:pass) passed, $($script:fail) failed"
if ($script:fail -gt 0) { exit 1 }
