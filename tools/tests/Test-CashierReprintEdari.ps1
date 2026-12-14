# اختبار إعادة طباعة الكاشير من الإداري (tools/cashier-reprint/cashier-reprint-edari.ps1) تحت Windows PowerShell 5.1
# وPowerShell 7. بلا إداري ولا node ولا Supabase ولا طابعة: اللقطة والعامل والطباعة كلها دوال وهمية، والملفات في مجلد مؤقت.
# قرار المصدر والرفض (منقول، قبل التحويل، الإذن) يختبره عامل node نفسه باختباراته؛ هنا التوجيه والتدفق والسجل.

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$toolDir = Join-Path $repoRoot "tools\cashier-reprint"
if (-not (Test-Path -LiteralPath $toolDir)) { $toolDir = Join-Path $repoRoot "tools/cashier-reprint" }
. (Join-Path $toolDir "cashier-reprint-lib.ps1")
. (Join-Path $toolDir "cashier-reprint-edari.ps1")

if ([string]::IsNullOrWhiteSpace($env:COMPUTERNAME)) { $env:COMPUTERNAME = "TESTHOST" }
if ([string]::IsNullOrWhiteSpace($env:SystemRoot)) { $env:SystemRoot = [IO.Path]::GetTempPath() }

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
    if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
    else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$tempRoot = Join-Path ([IO.Path]::GetTempPath()) ("cashier-reprint-edari-test-" + [guid]::NewGuid().ToString("N"))
[void](New-Item -ItemType Directory -Path $tempRoot -Force)
$utf8 = New-Object Text.UTF8Encoding($false)
$fakeBridge = Join-Path $tempRoot "fake-bridge.ps1"
[IO.File]::WriteAllText($fakeBridge, "param() 'fake'", (New-Object Text.UTF8Encoding($true)))
$fakeHash = Get-CashierFileSha256 $fakeBridge
$okOutput = "`r`nJobId : 91`r`n"

# جذر أداة كامل: config.json (بقسم edari اختياري) وملف أوضاع اختياري.
function New-EdariRoot([bool]$WithModes = $true, $EdariSection = $null) {
    $root = Join-Path $tempRoot ("root-" + [guid]::NewGuid().ToString("N"))
    [void](New-Item -ItemType Directory -Path $root -Force)
    $modes = Join-Path $root "modes.json"
    if ($WithModes) { [IO.File]::WriteAllText($modes, '{"version":2}', $utf8) }
    $section = [ordered]@{ modesPath = $modes; ledgerMode = "enforce" }
    if ($null -ne $EdariSection) { foreach ($k in $EdariSection.Keys) { $section[$k] = $EdariSection[$k] } }
    $json = [pscustomobject]@{ bridgeScriptPath = $fakeBridge; expectedBridgeSha256 = $fakeHash; printerName = "XPRINTER XP-T80Q 80MM"; edari = [pscustomobject]$section } | ConvertTo-Json -Depth 4
    [IO.File]::WriteAllText((Join-Path $root "config.json"), $json, $utf8)
    return $root
}

# عامل node وهمي: role ثم resolve/prepare بإجابات معدّة؛ يسجّل كل نداء.
$script:nodeCalls = New-Object System.Collections.Generic.List[object]
function New-FakeNode([string]$Provider = "edari", $Resolve = $null, $Prepare = $null) {
    $p = $Provider; $res = $Resolve; $prep = $Prepare; $calls = $script:nodeCalls
    return {
        param($e, $a)
        $calls.Add(@($a))
        switch ([string]$a[0]) {
            "role" { return [pscustomobject]@{ Status = "ok"; Provider = $p } }
            "resolve" { return $res }
            "prepare" {
                $out = $a[[array]::IndexOf($a, "--out") + 1]
                if ($prep.Status -eq "ready") { [IO.File]::WriteAllText($out, '{"InvoiceNumber":42}', (New-Object Text.UTF8Encoding($false))) }
                $copy = $prep.PSObject.Copy(); $copy | Add-Member -NotePropertyName ReceiptPath -NotePropertyValue $out -Force
                return $copy
            }
        }
    }.GetNewClosure()
}
$okInvoice = [pscustomobject]@{ Number = 42; Date = "2026-12-05"; Total = 620; Customer = "زبون تجريبي"; AgeSeconds = 9000; DocId = "1"; CreatedAt = "2026-12-05T09:15:00+03:00" }
$resolveOk = [pscustomobject]@{ Status = "ok"; Message = ""; Provider = "edari"; Decision = "emit"; Invoice = $okInvoice }
$prepareOk = [pscustomobject]@{ Status = "ready"; Message = ""; Provider = "edari"; Decision = "emit"; Invoice = $okInvoice; Authorization = [pscustomobject]@{ mode = "enforce"; go = $true; reason = "reprint_authorized" } }

$script:snapshots = 0
$fakeSnapshot = { param($e, $r) $script:snapshots++; return "C:\fake\snap" }
$script:prints = New-Object System.Collections.Generic.List[object]
function New-FakeRunner([int]$ExitCode = 0, [string]$Output = $okOutput) {
    $code = $ExitCode; $o = $Output; $list = $script:prints
    return { param($c, $e, $p) $list.Add($p); return [pscustomobject]@{ ExitCode = $code; Output = $o; TimedOut = $false } }.GetNewClosure()
}
$noRenderer = { param($e) return "f" * 64 }
$watcher = { param($c, $j) "spooler_completed" }

function Invoke-EdariPrint($Root, $Node, $Runner = (New-FakeRunner), [string]$RequestId = ([guid]::NewGuid().ToString()), $RendererCheck = $noRenderer) {
    $config = Read-CashierReprintConfig (Join-Path $Root "config.json")
    $route = Get-CashierReprintRoute $Root $Node
    return (Invoke-CashierEdariReprint -Config $config -Route $route -Root $Root -Number 42 -RequestId $RequestId -Snapshot $fakeSnapshot -Node $Node -RendererCheck $RendererCheck -Runner $Runner -JobWatcher $watcher)
}

try {
    # ── التوجيه: لا ملف أوضاع ⇒ الأمين فوراً، بلا node ──────────────────────
    $script:nodeCalls.Clear()
    $rootNoModes = New-EdariRoot $false
    $route = Get-CashierReprintRoute $rootNoModes (New-FakeNode "edari")
    Assert "no modes file => ameen path" ($route.Provider -eq "ameen")
    Assert "no modes file => node never started" ($script:nodeCalls.Count -eq 0)
    # قسم edari تالف بلا ملف أوضاع: لا يغيّر شيئاً
    $rootBadNoModes = New-EdariRoot $false @{ ledgerMode = "sometimes" }
    Assert "invalid edari section without modes file => still ameen" ((Get-CashierReprintRoute $rootBadNoModes (New-FakeNode "edari")).Provider -eq "ameen")

    $rootEdari = New-EdariRoot
    Assert "modes say edari => edari" ((Get-CashierReprintRoute $rootEdari (New-FakeNode "edari")).Provider -eq "edari")
    Assert "modes say ameen => ameen" ((Get-CashierReprintRoute $rootEdari (New-FakeNode "ameen")).Provider -eq "ameen")
    Assert "node failure with a modes file => unknown (no print)" ((Get-CashierReprintRoute $rootEdari { param($e, $a) throw "node missing" }).Provider -eq "unknown")
    $rootBad = New-EdariRoot $true @{ ledgerMode = "sometimes" }
    Assert "invalid edari section with modes file => unknown" ((Get-CashierReprintRoute $rootBad (New-FakeNode "edari")).Provider -eq "unknown")

    # ── الحسم ───────────────────────────────────────────────────────────────
    $config = Read-CashierReprintConfig (Join-Path $rootEdari "config.json")
    $node = New-FakeNode "edari" $resolveOk $prepareOk
    $r = Get-CashierEdariResolveResult -Config $config -Route (Get-CashierReprintRoute $rootEdari $node) -Root $rootEdari -Number 42 -Snapshot $fakeSnapshot -Node $node
    Assert "resolve ok carries the UI invoice summary" ($r.Status -eq "ok" -and $r.Invoice.Number -eq 42 -and $r.Invoice.Total -eq 620 -and $r.Provider -eq "edari")
    $resolveArgs = @($script:nodeCalls | Where-Object { $_[0] -eq "resolve" })[0]
    Assert "resolve passes snapshot, number and modes" (($resolveArgs -join " ") -match "--snap C:\\fake\\snap --number 42 --modes ")

    $migrated = [pscustomobject]@{ Status = "refused_migrated"; Message = "الفاتورة رقم 42 منقولة من الأمين (أرشيف تاريخي) ولا تُعاد طباعتها من الإداري."; Provider = "edari" }
    $r = Get-CashierEdariResolveResult -Config $config -Route (Get-CashierReprintRoute $rootEdari $node) -Root $rootEdari -Number 42 -Snapshot $fakeSnapshot -Node (New-FakeNode "edari" $migrated $null)
    Assert "migrated receipt: clear Arabic refusal reaches the UI" ($r.Status -eq "refused_migrated" -and $r.Message -match "منقولة من الأمين")

    $offRoute = Get-CashierReprintRoute $rootEdari (New-FakeNode "off")
    $snapsBefore = $script:snapshots
    $r = Get-CashierEdariResolveResult -Config $config -Route $offRoute -Root $rootEdari -Number 42 -Snapshot $fakeSnapshot -Node $node
    Assert "reprint off => blocked without reading Edari" ($r.Status -eq "blocked" -and $script:snapshots -eq $snapsBefore)
    $r = Get-CashierEdariResolveResult -Config $config -Route (Get-CashierReprintRoute $rootEdari $node) -Root $rootEdari -Number 42 -Snapshot { param($e, $r) throw "odbc down" } -Node $node
    Assert "Edari unreachable => connection_failed" ($r.Status -eq "connection_failed")

    # ── الطباعة ─────────────────────────────────────────────────────────────
    $script:prints.Clear()
    $rid = [guid]::NewGuid().ToString()
    $sent = Invoke-EdariPrint $rootEdari $node (New-FakeRunner) $rid
    Assert "print: sent through the live renderer runner once" ($sent.Status -eq "sent" -and $script:prints.Count -eq 1 -and $sent.Details.confirmation -eq "spooler_completed")
    Assert "print: runner receives the receipt JSON written by the worker" (Test-Path -LiteralPath $script:prints[0] -PathType Leaf)
    $prepareArgs = (@($script:nodeCalls | Where-Object { $_[0] -eq "prepare" })[0]) -join " "
    Assert "print: request id and ledger mode reach the worker" ($prepareArgs -match ("--request-id " + $rid) -and $prepareArgs -match "--ledger enforce")
    $log = @(Read-CashierReprintLog $rootEdari | Where-Object { $_.event -eq "reprint_sent" })
    Assert "print: logged with provider, Edari doc id and authorization" ($log.Count -eq 1 -and $log[0].provider -eq "edari" -and $log[0].invoiceGuid -eq "edari:1" -and $log[0].authorization -eq "reprint_authorized" -and $log[0].jobId -eq 91)
    Assert "print: log has no customer name" (-not ((Get-Content -Raw -LiteralPath (Join-Path $rootEdari "logs\manual-reprints.jsonl") -Encoding UTF8) -match "زبون"))

    $dup = Invoke-EdariPrint $rootEdari $node (New-FakeRunner) $rid
    Assert "same request id again => duplicate_request, nothing printed" ($dup.Status -eq "duplicate_request" -and $script:prints.Count -eq 1)
    $again = Invoke-EdariPrint $rootEdari $node
    Assert "new explicit request prints again (reprint is an operator action)" ($again.Status -eq "sent" -and $script:prints.Count -eq 2)
    $last = Get-CashierEdariResolveResult -Config $config -Route (Get-CashierReprintRoute $rootEdari $node) -Root $rootEdari -Number 42 -Snapshot $fakeSnapshot -Node $node
    Assert "confirmation shows the last manual reprint of this Edari invoice" (-not [string]::IsNullOrEmpty([string]$last.LastReprintAt))

    foreach ($refusal in @(
            [pscustomobject]@{ Status = "refused_migrated"; Message = "منقولة"; Provider = "edari"; Decision = "suppress_migrated" },
            [pscustomobject]@{ Status = "refused_before_cutover"; Message = "قبل التحويل"; Provider = "edari"; Decision = "suppress_before_cutover" },
            [pscustomobject]@{ Status = "authorization_refused"; Message = "رفض"; Provider = "edari"; Decision = "emit"; Authorization = [pscustomobject]@{ reason = "emitter_off" } })) {
        $before = $script:prints.Count
        $res = Invoke-EdariPrint $rootEdari (New-FakeNode "edari" $resolveOk $refusal)
        Assert "refusal $($refusal.Status) => nothing printed, logged" ($res.Status -eq $refusal.Status -and $script:prints.Count -eq $before -and $res.Details.event -eq ("reprint_" + $refusal.Status))
    }

    $blocked = Invoke-EdariPrint $rootEdari $node (New-FakeRunner) ([guid]::NewGuid().ToString()) { param($e) throw "renderer changed" }
    Assert "unpinned renderer => blocked before reading Edari" ($blocked.Status -eq "blocked" -and $blocked.Details.reason -eq "renderer_not_pinned")

    $failed = Invoke-EdariPrint $rootEdari $node (New-FakeRunner 1 "Printer queue not found or ambiguous: XPRINTER XP-T80Q 80MM")
    Assert "pre-spool printer error => failed (safe retry)" ($failed.Status -eq "failed")
    $unsure = Invoke-EdariPrint $rootEdari $node (New-FakeRunner 1 "something odd")
    Assert "unclassified error => uncertain" ($unsure.Status -eq "uncertain")

    $offPrint = Invoke-EdariPrint $rootEdari (New-FakeNode "off" $resolveOk $prepareOk)
    Assert "reprint off => blocked print, no request reserved" ($offPrint.Status -eq "blocked")

    # ── الإعداد ─────────────────────────────────────────────────────────────
    $defaults = Read-CashierEdariConfig $rootNoModes
    Assert "defaults: ledger off unless configured, 3-day lookback" ((Read-CashierEdariConfig (Join-Path $tempRoot "nowhere")).ledgerMode -eq "off" -and $defaults.lookbackDays -eq 3)
    Assert "edari section errors are reported, not thrown" ((Read-CashierEdariConfig $rootBad).Error -ne "")
    Assert "renderer pin required" ($(try { Assert-CashierEdariRendererPinned (Read-CashierEdariConfig $rootEdari); $false } catch { $true }))
    Assert "argument quoting keeps paths with spaces whole" ((ConvertTo-CashierEdariArg "C:\a b\c.json") -eq '"C:\a b\c.json"' -and (ConvertTo-CashierEdariArg "--number") -eq "--number")

    # ── جهاز المحاسب: الإداري عن بُعد عبر مستمع OZK2026 (edari.remoteUrl) ─────────────
    $remoteSection = @{ remoteUrl = "https://192.168.1.200:47617"; remoteTokenFile = "C:\ProgramData\OZK\ManualA4Print\edari-remote.token"; remoteCertFile = "C:\ProgramData\OZK\ManualA4Print\edari-remote.cert.pem"; ledgerMode = "off" }
    $rootRemote = New-EdariRoot $false $remoteSection
    $remoteCfg = Read-CashierEdariConfig $rootRemote
    Assert "remote: config reads without error" ($remoteCfg.Error -eq "")
    Assert "remote: no modes file and still Edari (never Ameen)" ((Get-CashierReprintProvider $remoteCfg { param($e, $a) throw "node must not run for role" }) -eq "edari")
    Assert "remote: default worker is the remote worker" ($remoteCfg.workerScript -like "*edari-reprint-remote.js")
    Assert "remote: no local Edari snapshot is taken" ((New-CashierEdariSnapshot $remoteCfg $rootRemote) -eq "")
    $remoteArgs = @(Get-CashierEdariNodeArgs $remoteCfg "resolve" "" 7294 "")
    Assert "remote: node args carry url/token/cert/number, no --snap/--modes" (($remoteArgs -join " ") -eq "resolve --remote-url https://192.168.1.200:47617 --remote-token-file C:\ProgramData\OZK\ManualA4Print\edari-remote.token --remote-cert-file C:\ProgramData\OZK\ManualA4Print\edari-remote.cert.pem --number 7294")
    $script:nodeCalls.Clear()
    $remoteResolve = Get-CashierEdariResolveResult -Config $config -Route (Get-CashierReprintRoute $rootRemote) -Root $rootRemote -Number 42 `
        -Snapshot { param($e, $r) New-CashierEdariSnapshot $e $r } -Node (New-FakeNode "edari" $resolveOk $prepareOk)
    Assert "remote: resolve goes through the remote worker" ($remoteResolve.Status -eq "ok" -and $remoteResolve.Provider -eq "edari" -and $script:nodeCalls.Count -eq 1 -and $script:nodeCalls[0][1] -eq "--remote-url")
    $rootRemoteBad = New-EdariRoot $false @{ remoteUrl = "http://192.168.1.200:47617"; remoteTokenFile = "t"; remoteCertFile = "c" }
    $badRemote = Read-CashierEdariConfig $rootRemoteBad
    Assert "remote: http url rejected, provider unknown (no Ameen fallback)" ($badRemote.Error -ne "" -and (Get-CashierReprintProvider $badRemote) -eq "unknown")
    $rootRemoteNoToken = New-EdariRoot $false @{ remoteUrl = "https://192.168.1.200:47617" }
    Assert "remote: token and cert files required" ((Read-CashierEdariConfig $rootRemoteNoToken).Error -ne "")
} finally {
    Remove-Item -LiteralPath $tempRoot -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host "Passed: $($script:pass)  Failed: $($script:fail)"
if ($script:fail -gt 0) { exit 1 }
exit 0
