# الرسّام المقيم لعامل الطباعة (Invoke-CashierEdariHostedPrint) تحت Windows PowerShell 5.1 الحقيقي: عملية فرعية واحدة
# تبقى حيّة وتطبع إيصالات متتالية، وتعلن بصمة البايتات التي حمّلتها، وتُرفض/تُقتل عند أي شك. الرسّام وهمي (لا طابعة):
# يكتب سطراً في ملف لكل «طباعة» ويحاكي خطأ الطابعة والتعليق والموت حسب حقل Mode في الإيصال.

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$toolDir = Join-Path $repoRoot "tools\cashier-reprint"
. (Join-Path $toolDir "cashier-reprint-lib.ps1")
. (Join-Path $toolDir "cashier-reprint-edari.ps1")

$script:pass = 0
$script:fail = 0
$script:last = $null
function Assert($Name, [bool]$Condition) {
    if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
    else {
        $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red
        if ($null -ne $script:last) { Write-Host ("  last run: " + ($script:last | ConvertTo-Json -Compress)) }
    }
}
function Run($Edari, [string]$Receipt) { $script:last = Invoke-CashierEdariHostedPrint $cfg $Edari $Receipt; return $script:last }

$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("cashier-renderer-host-test-" + [guid]::NewGuid().ToString("N"))
[void](New-Item -ItemType Directory -Path $tempRoot -Force)
$utf8Bom = New-Object Text.UTF8Encoding($true)
$utf8 = New-Object Text.UTF8Encoding($false)
$printLog = Join-Path $tempRoot "printed.log"
$logo = Join-Path $tempRoot "logo.png"
[IO.File]::WriteAllBytes($logo, [byte[]](1, 2, 3))

function Write-FakeRenderer([string]$Path, [int]$JobBase) {
    $log = $printLog.Replace("'", "''")
    $body = @"
Set-StrictMode -Version 2.0
`$ErrorActionPreference = "Stop"
if (-not ("OzkFakeRendererMarker" -as [type])) { Add-Type -TypeDefinition "public static class OzkFakeRendererMarker { public static int Loads; }" }
[OzkFakeRendererMarker]::Loads++
Add-Type -AssemblyName System.Drawing
`$script:CashierPrinterName = "XPRINTER XP-T80Q 80MM"
`$script:Count = 0
function Send-OzkReceiptToPrinter {
    [CmdletBinding()]
    param([Parameter(Mandatory = `$true)]`$Receipt, [Parameter(Mandatory = `$true)][string]`$LogoPath, [Parameter(Mandatory = `$true)][string]`$PrinterName, [switch]`$ConfirmPhysicalPrint)
    if (-not `$ConfirmPhysicalPrint) { throw "Physical printing requires -ConfirmPhysicalPrint." }
    if (`$PrinterName -cne `$script:CashierPrinterName) { throw "Cashier receipts are restricted to 'x'; refusing '`$PrinterName'." }
    switch ([string]`$Receipt.Mode) {
        "printer_missing" { throw "Printer queue not found or ambiguous: `$PrinterName" }
        "odd" { throw "شيء غير متوقع" }
        "hang" { Start-Sleep -Seconds 60 }
        "die" { [Environment]::Exit(3) }
    }
    `$script:Count++
    [IO.File]::AppendAllText('$log', ([string]`$Receipt.InvoiceNumber + " pid=" + `$PID + " loads=" + [OzkFakeRendererMarker]::Loads + [Environment]::NewLine))
    return [pscustomobject]@{ Submitted = `$true; JobId = ($JobBase + `$script:Count) }
}
Export-ModuleMember -Function Send-OzkReceiptToPrinter
"@
    [IO.File]::WriteAllText($Path, $body, $utf8Bom)
    return (Get-CashierFileSha256 $Path)
}

function New-Receipt([int]$Number, [string]$Mode = "ok") {
    $path = Join-Path $tempRoot ("receipt-" + [guid]::NewGuid().ToString("N") + ".json")
    [IO.File]::WriteAllText($path, ('{"InvoiceNumber":' + $Number + ',"Mode":"' + $Mode + '","CustomerName":"زبون سوري"}'), $utf8)
    return $path
}
function Get-Printed { if (Test-Path -LiteralPath $printLog) { return @(Get-Content -LiteralPath $printLog | Where-Object { $_ }) } return @() }

$renderer = Join-Path $tempRoot "OzkReceiptRenderer.psm1"
$sha = Write-FakeRenderer $renderer 40
$edari = [pscustomobject]@{ rendererPath = $renderer; expectedRendererSha256 = $sha; logoPath = $logo; printTimeoutSeconds = 30; rendererHost = "persistent" }
$cfg = [pscustomobject]@{ printerName = "XPRINTER XP-T80Q 80MM" }
$script:CashierEdariHostStartSeconds = 60

try {
    # إقلاع وتسخين: العملية تعلن بصمة ما حمّلته فعلاً.
    Assert "warm-up with no renderer configured starts nothing" ((Initialize-CashierEdariRendererHost -Root (Join-Path $tempRoot "no-config")) -eq $false)
    $h = Start-CashierEdariRendererHost $edari
    Assert "host announces the SHA-256 of the bytes it loaded" ($h.Sha -eq $sha)
    $hostPid = $h.Process.Id

    # إيصالان متتاليان في العملية نفسها، بلا تحميل ثانٍ للرسّام.
    $r1 = Run $edari (New-Receipt 7301)
    $r2 = Run $edari (New-Receipt 7302)
    $printed = @(Get-Printed)
    Assert "first receipt printed warm with its job id" ($r1.ExitCode -eq 0 -and $r1.Output -eq "JobId : 41" -and $r1.RendererHost -eq "warm" -and -not $r1.TimedOut)
    Assert "second receipt reuses the same process (no reload)" ($r2.Output -eq "JobId : 42" -and $script:CashierEdariHost.Process.Id -eq $hostPid -and $printed.Count -eq 2 -and $printed[1] -match ("pid=" + $hostPid + " loads=1$"))
    Assert "outcome classification is unchanged (printed + job)" ((Get-CashierBridgeOutcome $r2.ExitCode $r2.Output $r2.TimedOut).Outcome -eq "printed")

    # M3: رسم تجريبي قبل READY، بلا طابعة، وفشله لا يمنع الإقلاع.
    $warmLog = Join-Path $tempRoot "warm.log"
    $warmRenderer = Join-Path $tempRoot "WarmRenderer.psm1"
    $warmLogQ = $warmLog.Replace("'", "''")
    $warmBody = @"
Add-Type -AssemblyName System.Drawing
`$script:CashierPrinterName = "XPRINTER XP-T80Q 80MM"
function New-OzkReceiptBitmap { param(`$Receipt, `$LogoPath) [IO.File]::AppendAllText('$warmLogQ', ('warm lines=' + @(`$Receipt.Lines).Count + [Environment]::NewLine)); return (New-Object Drawing.Bitmap(2, 2)) }
function Send-OzkReceiptToPrinter { param(`$Receipt, `$LogoPath, `$PrinterName, [switch]`$ConfirmPhysicalPrint) [IO.File]::AppendAllText('$warmLogQ', 'PRINTED' + [Environment]::NewLine); return [pscustomobject]@{ JobId = 77 } }
Export-ModuleMember -Function New-OzkReceiptBitmap, Send-OzkReceiptToPrinter
"@
    Add-Type -AssemblyName System.Drawing
    [IO.File]::WriteAllText($warmRenderer, $warmBody, $utf8Bom)
    $warmEdari = [pscustomobject]@{ rendererPath = $warmRenderer; expectedRendererSha256 = (Get-CashierFileSha256 $warmRenderer); logoPath = $logo; printTimeoutSeconds = 30; rendererHost = "persistent" }
    $hw = Start-CashierEdariRendererHost $warmEdari
    $warmed = @(Get-Content -LiteralPath $warmLog -ErrorAction SilentlyContinue)
    Assert "warm render ran once before READY and never reached the printer" ($warmed.Count -eq 1 -and $warmed[0] -match '^warm lines=12' -and ($warmed -notcontains 'PRINTED'))
    Stop-CashierEdariRendererHost
    $h = Start-CashierEdariRendererHost $edari
    $hostPid = $h.Process.Id

    # خطأ طابعة قبل الطابور: لم يُطبع، والعملية تبقى صالحة.
    $pm = Run $edari (New-Receipt 7303 "printer_missing")
    Assert "pre-spool printer error ⇒ not_printed, host kept" ((Get-CashierBridgeOutcome $pm.ExitCode $pm.Output $pm.TimedOut).Outcome -eq "not_printed" -and $script:CashierEdariHost.Process.Id -eq $hostPid)
    $odd = Run $edari (New-Receipt 7304 "odd")
    Assert "unknown error keeps its Arabic text and stays uncertain" ($odd.Output -eq "شيء غير متوقع" -and (Get-CashierBridgeOutcome $odd.ExitCode $odd.Output $odd.TimedOut).Outcome -eq "uncertain")

    # الرسّام تغيّر على القرص والبصمة المعتمدة صارت الجديدة: العملية القديمة لا تُستعمل، تُبنى واحدة جديدة.
    $sha2 = Write-FakeRenderer $renderer 50
    $edari2 = [pscustomobject]@{ rendererPath = $renderer; expectedRendererSha256 = $sha2; logoPath = $logo; printTimeoutSeconds = 30; rendererHost = "persistent" }
    $r3 = Run $edari2 (New-Receipt 7305)
    Assert "new approved hash ⇒ fresh host, never the old loaded code" ($r3.Output -eq "JobId : 51" -and $r3.RendererHost -eq "started" -and $script:CashierEdariHost.Process.Id -ne $hostPid -and $script:CashierEdariHost.Sha -eq $sha2)

    # الملف على القرص لا يطابق البصمة المعتمدة: لا طباعة، ولا عملية تبقى.
    $before = (Get-Printed).Count
    $bad = Run $edari (New-Receipt 7306)
    Assert "loaded bytes differ from the approved hash ⇒ not_printed, nothing printed, no host left" ((Get-CashierBridgeOutcome $bad.ExitCode $bad.Output $bad.TimedOut).Outcome -eq "not_printed" -and $bad.RendererHost -eq "not_pinned" -and (Get-Printed).Count -eq $before -and $null -eq $script:CashierEdariHost)

    # تعليق: المهلة تقتل العملية والنتيجة غير مؤكدة (كالمسار القديم)، والإيصال التالي يبني عملية جديدة.
    $edariShort = [pscustomobject]@{ rendererPath = $renderer; expectedRendererSha256 = $sha2; logoPath = $logo; printTimeoutSeconds = 3; rendererHost = "persistent" }
    [void](Start-CashierEdariRendererHost $edariShort)
    $hungPid = $script:CashierEdariHost.Process.Id
    $hang = Run $edariShort (New-Receipt 7307 "hang")
    $hungGone = $null -eq (Get-Process -Id $hungPid -ErrorAction SilentlyContinue)
    Assert "hang ⇒ timeout (uncertain) and the stuck host is killed" ($hang.TimedOut -and (Get-CashierBridgeOutcome $hang.ExitCode $hang.Output $hang.TimedOut).Outcome -eq "uncertain" -and $hungGone -and $null -eq $script:CashierEdariHost)
    $after = Run $edari2 (New-Receipt 7308)
    Assert "next receipt after a hang starts a new host and prints" ($after.ExitCode -eq 0 -and $after.RendererHost -eq "started")

    # موت العملية أثناء الطلب ⇒ غير مؤكد؛ موتها قبل الطلب ⇒ عملية جديدة بلا أي غموض.
    $died = Run $edari2 (New-Receipt 7309 "die")
    Assert "host dies mid-request ⇒ uncertain, host dropped" ($died.TimedOut -and $null -eq $script:CashierEdariHost)
    [void](Start-CashierEdariRendererHost $edari2)
    $script:CashierEdariHost.Process.Kill(); [void]$script:CashierEdariHost.Process.WaitForExit(5000)
    $revived = Run $edari2 (New-Receipt 7310)
    Assert "host dead before the request ⇒ rebuilt, printed once" ($revived.ExitCode -eq 0 -and $revived.RendererHost -eq "started")

    # فشل الإقلاع (رسّام لا يُحمَّل) ⇒ not_printed.
    $broken = Join-Path $tempRoot "Broken.psm1"
    [IO.File]::WriteAllText($broken, "throw 'cannot load'", $utf8Bom)
    $edariBroken = [pscustomobject]@{ rendererPath = $broken; expectedRendererSha256 = (Get-CashierFileSha256 $broken); logoPath = $logo; printTimeoutSeconds = 30; rendererHost = "persistent" }
    $nb = Run $edariBroken (New-Receipt 7311)
    Assert "renderer that cannot load ⇒ not_printed (start failed)" ($nb.RendererHost -eq "start_failed" -and (Get-CashierBridgeOutcome $nb.ExitCode $nb.Output $nb.TimedOut).Outcome -eq "not_printed")

    # الإعداد: الافتراضي persistent، وprocess للرجوع، وغيرهما خطأ.
    $root = Join-Path $tempRoot "root"
    [void](New-Item -ItemType Directory -Path $root -Force)
    [IO.File]::WriteAllText((Join-Path $root "config.json"), '{"edari":{"ledgerMode":"off"}}', $utf8)
    Assert "rendererHost defaults to persistent" ((Read-CashierEdariConfig $root).rendererHost -eq "persistent")
    [IO.File]::WriteAllText((Join-Path $root "config.json"), '{"edari":{"rendererHost":"Process"}}', $utf8)
    Assert "rendererHost process is accepted (rollback switch)" ((Read-CashierEdariConfig $root).rendererHost -eq "process")
    [IO.File]::WriteAllText((Join-Path $root "config.json"), '{"edari":{"rendererHost":"fast"}}', $utf8)
    Assert "unknown rendererHost is a config error" ((Read-CashierEdariConfig $root).Error -ne "")

    # العامل يستعمل المقيم، وstop ينهي العملية.
    $agentSrc = [IO.File]::ReadAllText((Join-Path $toolDir "cashier-reprint.ps1"))
    Assert "agent warms the host, runs tickets through it, and stops it on exit" ($agentSrc.Contains("Initialize-CashierEdariRendererHost") -and $agentSrc.Contains("Invoke-CashierEdariAgentRunner") -and $agentSrc.Contains("Stop-CashierEdariRendererHost"))
    $h = Start-CashierEdariRendererHost $edari2
    $lastPid = $h.Process.Id
    Stop-CashierEdariRendererHost
    Assert "stop kills the host" ($null -eq $script:CashierEdariHost -and $null -eq (Get-Process -Id $lastPid -ErrorAction SilentlyContinue))
} finally {
    Stop-CashierEdariRendererHost
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Passed: $($script:pass)  Failed: $($script:fail)"
if ($script:fail -gt 0) { exit 1 }
exit 0
