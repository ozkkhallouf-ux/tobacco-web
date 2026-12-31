# إعادة طباعة فاتورة كاشير — سطر الأوامر الذي تستدعيه الواجهة. يكتب نتيجة JSON واحدة (ASCII) على stdout.
#
#   -Mode Resolve -InvoiceNumber 1234 [-InvoiceDate 2026-10-24]       قراءة فقط: حسم الرقم، بلا طباعة
#   -Mode Print   -InvoiceNumber 1234 -InvoiceDate ... -RequestId <guid>   طلب طباعة نسخة واحدة
#   -Mode Status  -RequestId <guid>                                    حالة طلب سابق، بلا طباعة
#   -Mode Health                                                       فحص الإعداد والمسار، بلا طباعة
#   -Mode History -InvoiceNumber 1234 [-PrintId <guid>]                النسخ المؤرشفة لهذا الرقم (قراءة فقط)، ومع
#        -PrintId نصّ نسخة تاريخية موسومة «لا تمثّل الفاتورة الحالية» — للعرض فقط، بلا أي طباعة.
#   -Mode Serve                                                        على جهاز الطابعة فقط: يُشغَّل كأمر
#        مفروض لمفتاح ssh المقيَّد، ويقرأ الطلب من SSH_ORIGINAL_COMMAND بصيغة ضيقة.
#        مع printDispatch=agent لا يطبع: يكتب تذكرة للعامل المحلي وينتظر نتيجتها.
#   -Mode SendReceipt -ReceiptPath <json> -RequestId <guid>            على جهاز بلا طابعة (mode=remote): يرسل نموذج
#        إيصال إداري مرسوماً جاهزاً (الطباعة التلقائية على OZK2026) إلى عامل جهاز الطابعة ليطبعه مرة واحدة.
#   -Mode Agent [-Once]                                                على جهاز الطابعة فقط: العامل المحلي
#        (مهمة مجدولة بهوية الكاشير التفاعلية) يلتقط تذاكر Serve ويطبع كل واحدة مرة واحدة.
#
# config.json: mode=local (جهاز الطابعة: OZKUSER) أو mode=remote (جهاز بلا طابعة: OZK2026، يرسل
# الطلب عبر ssh إلى OZKUSER). لا يلمس جسر الطباعة التلقائية ولا state.json ولا مهمته.
[CmdletBinding()]
param(
    [ValidateSet("Resolve", "Print", "Status", "Health", "Serve", "Agent", "History", "SendReceipt")]
    [string]$Mode = "Health",
    [int]$InvoiceNumber = 0,
    [string]$InvoiceDate = "",
    [string]$RequestId = "",
    [string]$Root = "",
    [string]$PrintId = "",
    [string]$ReceiptPath = "",
    [switch]$Once
)

$ErrorActionPreference = "Stop"
. (Join-Path $PSScriptRoot "cashier-reprint-lib.ps1")
. (Join-Path $PSScriptRoot "cashier-reprint-edari.ps1")
if ($Mode -eq "Agent" -and (Test-Path -LiteralPath (Join-Path $PSScriptRoot "cashier-receipt-link.ps1"))) { . (Join-Path $PSScriptRoot "cashier-receipt-link.ps1") }

function Out-Result($Object, [int]$Code = 0) {
    $Object | Add-Member -NotePropertyName Host -NotePropertyValue $env:COMPUTERNAME -Force
    [Console]::Out.WriteLine((ConvertTo-CashierAsciiJson $Object))
    exit $Code
}

# رد سطر JSON واحد على القناة المقيمة، يُفرَّغ فوراً (بلا exit).
function Write-CashierStreamReply($Object) {
    $Object | Add-Member -NotePropertyName Host -NotePropertyValue $env:COMPUTERNAME -Force
    [Console]::Out.WriteLine((ConvertTo-CashierAsciiJson $Object))
    [Console]::Out.Flush()
}

function Get-LocalResolveResult($Config, [string]$CashierRoot, [scriptblock]$Lookup, [int]$Number, [string]$Date) {
    # مزوّد المحاسبة: بلا ملف أوضاع يبقى مسار الأمين أدناه كما هو حرفياً. ملف يقول «الإداري» ⇒ مسار الإداري وحده.
    $route = Get-CashierReprintRoute $CashierRoot
    if ($route.Provider -ne "ameen") { return (Get-CashierEdariResolveResult -Config $Config -Route $route -Root $CashierRoot -Number $Number -Date $Date) }
    try { $rows = @(& $Lookup $Number) }
    catch {
        return [pscustomobject]@{ Status = "connection_failed"; Message = "تعذّر الاتصال بقاعدة الأمين أو قراءتها من $($env:COMPUTERNAME). لم يُطبع شيء. تحقق من الشبكة ثم أعد المحاولة." }
    }
    $resolved = Resolve-CashierInvoice $rows $Number $Date
    $result = [ordered]@{ Status = $resolved.Status; Message = $resolved.Message }
    if ($resolved.Status -eq "ok") {
        $inv = $resolved.Invoice
        $age = $null
        if ($null -ne $inv.CreateDate) { $age = [int]((Get-Date) - $inv.CreateDate).TotalSeconds }
        $result.Invoice = [ordered]@{ Number = $inv.InvoiceNumber; Date = $inv.InvoiceDate; Total = $inv.Total; Customer = $inv.CustomerName; AgeSeconds = $age }
        $last = Get-CashierLastReprint $CashierRoot $inv.InvoiceGuid
        if ($null -ne $last) { $result.LastReprintAt = [string]$last.at; $result.LastReprintFrom = [string]$last.requestedFrom }
        $result.NewInvoiceWarningSeconds = $Config.newInvoiceWarningSeconds
        # ما طُبع سابقاً لهذه الفاتورة (بالـGUID) وهل تغيّرت بعده، ومن طُبع بالرقم نفسه لفاتورة أخرى.
        try { $result.Archive = Get-CashierArchiveInsight $Config.receiptArchiveRoot $inv }
        catch { $result.Archive = [pscustomobject]@{ Unavailable = $true } }
    }
    if ($resolved.Status -eq "ambiguous") { $result.Dates = @($resolved.Choices | ForEach-Object { $_.InvoiceDate }) }
    return [pscustomobject]$result
}

function Invoke-LocalPrint($Config, [string]$CashierRoot, [scriptblock]$Lookup, [int]$Number, [string]$Date, [string]$Id, [string]$From) {
    $route = Get-CashierReprintRoute $CashierRoot
    if ($route.Provider -ne "ameen") {
        $edariResult = Invoke-CashierEdariReprint -Config $Config -Route $route -Root $CashierRoot -Number $Number -Date $Date -RequestId $Id -RequestedFrom $From
        return [pscustomobject]@{ Status = $edariResult.Status; Message = $edariResult.Message; Confirmation = [string]$edariResult.Details.confirmation }
    }
    # tool-secret: اتصال القراءة للجسر من sql.secret نفسه، لحساب خدمة بلا متغيّر AMEEN_SQL_CONNECTION_STRING.
    $secretFile = Join-Path $CashierRoot "sql.secret"
    $bridgeSql = { param($c) "" }
    if ($Config.bridgeSqlSource -eq "tool-secret") { $bridgeSql = { param($c) Get-CashierBridgeSqlConnectionString (Read-CashierSqlSecret $secretFile) }.GetNewClosure() }
    $result = Invoke-CashierReprint -Config $Config -Root $CashierRoot -Number $Number -Date $Date -RequestId $Id -RequestedFrom $From `
        -Lookup $Lookup -BridgeSql $bridgeSql -Runner { param($c, $n, $d, $s, $g) Invoke-CashierBridgeProcess $c $n $d $s $g }
    return [pscustomobject]@{ Status = $result.Status; Message = $result.Message; Confirmation = [string]$result.Details.confirmation }
}

# stdin لأمر receipt: الطول المعلن بالضبط وبصمته، وإلا رفض بلا تذكرة. لا يُقرأ أكثر من الطول + 1.
function Read-CashierServeReceipt($Request) {
    $stream = [Console]::OpenStandardInput()
    $buffer = New-Object byte[] ($Request.Length + 1)
    $read = 0
    while ($read -lt $buffer.Length) {
        $n = $stream.Read($buffer, $read, $buffer.Length - $read)
        if ($n -le 0) { break }
        $read += $n
    }
    if ($read -ne $Request.Length) { throw "طول الإيصال المستلم لا يطابق المعلن." }
    $bytes = New-Object byte[] $read
    [Array]::Copy($buffer, $bytes, $read)
    $sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace("-", "").ToLowerInvariant()
    if ($sha -ne $Request.Sha256) { throw "بصمة الإيصال المستلم لا تطابق المعلنة." }
    return (New-Object Text.UTF8Encoding($false, $true)).GetString($bytes)
}

function Get-StatusResult([string]$CashierRoot, [string]$Id) {
    $s = Get-CashierRequestStatus $CashierRoot $Id
    return [pscustomobject]@{ Status = $s.Status; Confirmation = $s.Confirmation; At = $s.At; Message = "" }
}

try {
    if ([string]::IsNullOrWhiteSpace($Root)) { $Root = Get-CashierDefaultRoot }
    $config = Read-CashierReprintConfig (Join-Path $Root "config.json")
    if (-not [string]::IsNullOrWhiteSpace($InvoiceDate) -and $InvoiceDate -notmatch '^\d{4}-\d{2}-\d{2}$') {
        Out-Result ([pscustomobject]@{ Status = "invalid_input"; Message = "صيغة التاريخ يجب أن تكون yyyy-MM-dd." }) 2
    }
    $secretPath = Join-Path $Root "sql.secret"
    $lookup = {
        param([int]$Number)
        $connection = Open-CashierReadOnlyConnection (Read-CashierSqlSecret $secretPath)
        try { return (Invoke-CashierInvoiceLookup $connection $Number) }
        finally { $connection.Dispose() }
    }

    if ($Mode -eq "History") {
        if ($config.mode -ne "local") { Out-Result ([pscustomobject]@{ Status = "not_supported"; Message = "النسخ المؤرشفة تُقرأ على جهاز الطابعة نفسه." }) 1 }
        if ($InvoiceNumber -le 0) { Out-Result ([pscustomobject]@{ Status = "invalid_input"; Message = "أدخل رقم فاتورة صحيحاً." }) 1 }
        $prints = @(Read-CashierArchivePrints $config.receiptArchiveRoot | Where-Object { $_.ReachedSpooler -and $_.InvoiceNumber -eq $InvoiceNumber })
        $currentGuid = $null
        try {
            $resolvedNow = Resolve-CashierInvoice @(& $lookup $InvoiceNumber) $InvoiceNumber $InvoiceDate
            if ($resolvedNow.Status -eq "ok") { $currentGuid = $resolvedNow.Invoice.InvoiceGuid }
        } catch { $currentGuid = $null }
        $items = @($prints | ForEach-Object {
            [ordered]@{
                PrintId = $_.PrintId; PrintedAt = [string]$_.PreparedAt; Source = $_.Source; PrintedNet = $_.PrintedNet; Stages = @($_.Stages)
                InvoiceGuidSuffix = $_.InvoiceGuid.Substring($_.InvoiceGuid.Length - 8)
                # «historical» دائماً: النسخة المؤرشفة سجلّ لما طُبع، لا الفاتورة الحالية — حتى لو كانت لنفس الـGUID.
                Kind = "historical"
                SameInvoiceAsCurrent = ($null -ne $currentGuid -and $_.InvoiceGuid -eq $currentGuid)
            }
        })
        $out = [ordered]@{ Status = "ok"; InvoiceNumber = $InvoiceNumber; CurrentInvoiceResolved = ($null -ne $currentGuid); Prints = $items }
        if ($PrintId) {
            $chosen = @($prints | Where-Object { $_.PrintId -eq $PrintId.ToLowerInvariant() })
            if ($chosen.Count -ne 1) { Out-Result ([pscustomobject]@{ Status = "not_found"; Message = "لا توجد نسخة مؤرشفة بهذا المعرّف لهذا الرقم." }) 1 }
            try { $out.HistoricalText = Format-CashierHistoricalReceipt (Read-CashierArchivedReceipt $config.receiptArchiveRoot $chosen[0]) $chosen[0] }
            catch { Out-Result ([pscustomobject]@{ Status = "archive_integrity_failed"; Message = [string]$_.Exception.Message }) 1 }
        }
        Out-Result ([pscustomobject]$out) 0
    }

    if ($Mode -eq "Serve") {
        if ($config.mode -ne "local") { throw "وضع Serve يعمل على جهاز الطابعة فقط (mode=local)." }
        $request = ConvertFrom-CashierRemoteCommand ([string]$env:SSH_ORIGINAL_COMMAND)
        switch ($request.Verb) {
            "resolve" { $r = Get-LocalResolveResult $config $Root $lookup $request.Number $request.Date; Out-Result $r $(if ($r.Status -eq "ok") { 0 } else { 1 }) }
            "print" {
                if ($config.printDispatch -eq "agent") { $r = Submit-CashierAgentPrint -Config $config -Root $Root -Number $request.Number -Date $request.Date -RequestId $request.RequestId -RequestedFrom $request.From }
                else { $r = Invoke-LocalPrint $config $Root $lookup $request.Number $request.Date $request.RequestId $request.From }
                Out-Result $r $(if ($r.Status -eq "sent") { 0 } else { 1 })
            }
            "status" { Out-Result (Get-StatusResult $Root $request.RequestId) 0 }
            "stream" {
                # قناة مقيمة (M2): تخدم إيصالات متتالية دون إعادة تشغيل PowerShell لكل فاتورة.
                # كل إطار يمر بنفس فحوص الأمر الفردي (صيغة ضيقة، بصمة وطول، رفض المعرّف المكرر في Submit-CashierAgentPrint).
                # أي إطار مشوّه ⇒ رد rejected ثم إغلاق القناة (ضاع الترتيب فلا يُكمَل). EOF ⇒ خروج هادئ.
                if ($config.printDispatch -ne "agent") { Out-Result ([pscustomobject]@{ Status = "not_supported"; Message = "قناة الإيصالات تعمل عبر عامل الطباعة فقط (printDispatch=agent)." }) 1 }
                $in = [Console]::OpenStandardInput()
                Write-CashierStreamReply ([pscustomobject]@{ Status = "stream_ready"; Message = "" })
                while ($true) {
                    $frame = $null
                    try {
                        $line = Read-CashierStreamLine $in
                        if ($null -eq $line) { break }
                        $frame = ConvertFrom-CashierRemoteCommand $line
                        if ($frame.Verb -eq "status") { Write-CashierStreamReply (Get-StatusResult $Root $frame.RequestId); continue }
                        if ($frame.Verb -ne "receipt") { throw "أمر غير مسموح داخل القناة." }
                        $json = ConvertFrom-CashierStreamPayload $frame (Read-CashierStreamBytes $in $frame.Length)
                    } catch {
                        Write-CashierStreamReply ([pscustomobject]@{ Status = "rejected"; Message = [string]$_.Exception.Message })
                        break
                    }
                    try { $r = Submit-CashierAgentPrint -Config $config -Root $Root -Number 0 -Date "" -RequestId $frame.RequestId -RequestedFrom $frame.From -ReceiptJson $json }
                    catch { $r = [pscustomobject]@{ Status = "error"; Message = [string]$_.Exception.Message; Confirmation = "" } }
                    Write-CashierStreamReply $r
                }
                exit 0
            }
            "receipt" {
                if ($config.printDispatch -ne "agent") { Out-Result ([pscustomobject]@{ Status = "not_supported"; Message = "الإيصال الجاهز يُطبع عبر عامل الطباعة فقط (printDispatch=agent)." }) 1 }
                try { $json = Read-CashierServeReceipt $request }
                catch { Out-Result ([pscustomobject]@{ Status = "rejected"; Message = [string]$_.Exception.Message }) 1 }
                $r = Submit-CashierAgentPrint -Config $config -Root $Root -Number 0 -Date "" -RequestId $request.RequestId -RequestedFrom $request.From -ReceiptJson $json
                Out-Result $r $(if ($r.Status -eq "sent") { 0 } else { 1 })
            }
        }
    }

    if ($Mode -eq "Agent") {
        if ($config.mode -ne "local" -or $config.printDispatch -ne "agent") { throw "وضع Agent يتطلب mode=local وprintDispatch=agent." }
        # نسخة واحدة فقط من العامل على الجهاز: نسخة ثانية تخرج فوراً بلا أي معالجة.
        $agentLock = Open-CashierAgentLock $Root
        if ($null -eq $agentLock) { Out-Result ([pscustomobject]@{ Status = "agent_already_running"; Message = "" }) 1 }
        try {
            $paths = Initialize-CashierAgentFolders $Root
            Write-CashierAgentHeartbeat $Root
            $recovered = @(Restore-CashierAgentState $Root)
            $print = { param($n, $d, $id, $from) Invoke-LocalPrint $config $Root $lookup $n $d $id $from }
            # الرسّام المقيم: يُسخَّن هنا مرة، ويُعاد بناؤه تلقائياً عند أي شك (cashier-reprint-edari.ps1).
            [void](Initialize-CashierEdariRendererHost $Root)
            $printReceipt = { param($ticket) Invoke-CashierEdariReceiptTicket -Config $config -Root $Root -Ticket $ticket -Runner { param($c, $e, $p) Invoke-CashierEdariAgentRunner $c $e $p } }
            # القناة الدائمة إلى OZK2026 (cashier-receipt-link.ps1): بلا link.json لا قناة، والحلقة كما كانت.
            $link = $null
            if (-not $Once -and (Get-Command New-CashierLink -ErrorAction SilentlyContinue)) { $link = New-CashierLink $Root }
            $printLinkReceipt = { param($ticket, $onSpooled)
                $script:linkOnSpooled = $onSpooled
                Invoke-CashierEdariReceiptTicket -Config $config -Root $Root -Ticket $ticket -Runner { param($c, $e, $p) Invoke-CashierEdariAgentRunner $c $e $p } `
                    -JobWatcher { param($c, $j) & $script:linkOnSpooled $j; Watch-CashierPrintJob $c $j }
            }
            $handled = 0
            $beat = [Diagnostics.Stopwatch]::StartNew()
            Write-CashierAgentHeartbeat $Root
            while ($true) {
                if ($beat.ElapsedMilliseconds -ge 1000) { Write-CashierAgentHeartbeat $Root; $beat.Restart() }
                $handled += @(Invoke-CashierAgentPass -Config $config -Root $Root -Print $print -PrintReceipt $printReceipt).Count
                if ($Once) { break }
                # 200 ms (كان 1000): التقاط التذكرة أسرع (قراءة قائمة inbox فقط)؛ النبضة تبقى مرة في الثانية تقريباً.
                if ($null -ne $link) { $handled += Step-CashierLink $config $link $printLinkReceipt 200 } else { Start-Sleep -Milliseconds 200 }
            }
            Out-Result ([pscustomobject]@{ Status = "ok"; Handled = $handled; Recovered = $recovered.Count; Inbox = $paths.Inbox }) 0
        } finally {
            if ($null -ne $link) { Close-CashierLink $link }
            Stop-CashierEdariRendererHost
            $agentLock.Dispose()
        }
    }

    if ($Mode -eq "Health") {
        $checks = [ordered]@{ Mode = $config.mode; User = $env:USERNAME }
        if ($config.mode -eq "local") {
            try { $checks.BridgeSha256 = Assert-CashierBridgePinned $config; $checks.Bridge = "ok" } catch { $checks.Bridge = [string]$_.Exception.Message }
            if ($config.expectedRendererSha256 -ne "") {
                try { $checks.RendererSha256 = Assert-CashierRendererPinned $config; $checks.Renderer = "ok" } catch { $checks.Renderer = [string]$_.Exception.Message }
            }
            try {
                $printer = Get-CashierPrinterInfo $config.printerName
                $checks.Printer = "ok"; $checks.PrinterPort = $printer.PortName; $checks.PrinterStatus = $printer.StatusText
            } catch { $checks.Printer = "غير موجودة: $($config.printerName)" }
            try { $connection = Open-CashierReadOnlyConnection (Read-CashierSqlSecret $secretPath); $connection.Dispose(); $checks.Sql = "ok" }
            catch { $checks.Sql = [string]$_.Exception.Message }
            # مصدر اتصال الجسر: متغيّر User للحساب الحالي (السلوك الأصلي) أو سرّ الأداة.
            $checks.BridgeSqlSource = $config.bridgeSqlSource
            if ($config.bridgeSqlSource -eq "tool-secret") {
                try { [void](Get-CashierBridgeSqlConnectionString (Read-CashierSqlSecret $secretPath)); $checks.BridgeSql = "ok" }
                catch { $checks.BridgeSql = [string]$_.Exception.Message }
            } elseif ([string]::IsNullOrEmpty([Environment]::GetEnvironmentVariable("AMEEN_SQL_CONNECTION_STRING", "User"))) {
                $checks.BridgeSql = "متغيّر AMEEN_SQL_CONNECTION_STRING غير موجود لحساب $($env:USERNAME)"
            } else { $checks.BridgeSql = "ok" }
            # كتابة غير موثوقة على ما يُنفَّذ: تُعرض دائماً، وتمنع الطباعة حين enforceProtectedPaths=true.
            $checks.EnforceProtectedPaths = $config.enforceProtectedPaths
            try {
                $risks = @(Get-CashierPathWriteRisks (Get-CashierProtectedPaths $config $Root))
                if ($risks.Count -eq 0) { $checks.ProtectedPaths = "ok" } else { $checks.ProtectedPaths = @($risks | Select-Object -First 10) }
            } catch { $checks.ProtectedPaths = @([string]$_.Exception.Message) }
            # مصدر إعادة الطباعة الفعلي (ameen | edari | off | unknown). على الإداري لا تُشترط قاعدة الأمين ولا جسرها:
            # يبقيان معروضين للعلم فقط، لأن الأمين مجمّد ولا يُقرأ منه شيء في هذا المسار.
            $route = Get-CashierReprintRoute $Root
            $checks.ReprintProvider = $route.Provider
            if ($route.Edari.remoteUrl) { $checks.EdariRemote = $route.Edari.remoteUrl }
            $ameenRequired = ($route.Provider -eq "ameen")
            $healthy = ($checks.Printer -eq "ok" -and @("ameen", "edari") -contains $route.Provider)
            if ($ameenRequired -and ($checks.Bridge -ne "ok" -or $checks.Sql -ne "ok")) { $healthy = $false }
            if ($ameenRequired -and $config.bridgeSqlSource -eq "tool-secret" -and $checks.BridgeSql -ne "ok") { $healthy = $false }
            if ($config.enforceProtectedPaths -and $checks.ProtectedPaths -ne "ok") { $healthy = $false }
            if ($config.expectedRendererSha256 -ne "" -and $checks.Renderer -ne "ok") { $healthy = $false }
            # مسار التسليم للطابعة: raw (ESC/POS مباشرة) أو driver (تعريف Windows)، ودعم الرسّام له.
            $checks.PrintTransport = $config.printTransport
            if ($config.printTransport -eq "driver") {
                try { Assert-CashierRendererSupportsTransport $config; $checks.Transport = "ok" } catch { $checks.Transport = [string]$_.Exception.Message; $healthy = $false }
            }
            $checks.PrintDispatch = $config.printDispatch
            if ($config.printDispatch -eq "agent") {
                $age = Get-CashierAgentHeartbeatAge $Root
                $checks.AgentHeartbeatAgeSeconds = $age
                if ($age -ge 0 -and $age -le $config.agentHeartbeatMaxAgeSeconds) { $checks.Agent = "ok" } else { $checks.Agent = "عامل الطباعة لا يعمل" }
                if ($checks.Agent -ne "ok") { $healthy = $false }
            }
        } else {
            # فحص بعيد بلا طباعة: حالة معرّف عشوائي جديد يجب أن تكون not_received من جهاز الطابعة المتوقع.
            try {
                $probe = Invoke-CashierRemoteCommand $config ("status " + [guid]::NewGuid().ToString())
                $reply = Get-CashierRemoteJson $probe.Output
                if ($null -ne $reply -and $reply.Status -eq "not_received" -and $reply.Host -eq $config.remoteExpectedHostName) { $checks.Remote = "ok" }
                else { $checks.Remote = "رد غير متوقع (exit $($probe.ExitCode))" }
            } catch { $checks.Remote = [string]$_.Exception.Message }
            $healthy = ($checks.Remote -eq "ok")
        }
        $checks.Status = "unhealthy"
        if ($healthy) { $checks.Status = "ok" }
        Out-Result ([pscustomobject]$checks) $(if ($healthy) { 0 } else { 1 })
    }

    if ($Mode -eq "Status") {
        if ($config.mode -eq "local") { Out-Result (Get-StatusResult $Root $RequestId) 0 }
        $probe = Invoke-CashierRemoteCommand $config ("status " + ([guid]$RequestId).ToString())
        $reply = Get-CashierRemoteJson $probe.Output
        if ($null -eq $reply) { Out-Result ([pscustomobject]@{ Status = "unknown"; Message = "تعذّر الاتصال بجهاز الطابعة." }) 1 }
        Out-Result $reply 0
    }

    if ($Mode -eq "Resolve") {
        if ($config.mode -eq "local") {
            $r = Get-LocalResolveResult $config $Root $lookup $InvoiceNumber $InvoiceDate
            Out-Result $r $(if ($r.Status -eq "ok") { 0 } else { 1 })
        }
        if ($InvoiceNumber -le 0) { Out-Result ([pscustomobject]@{ Status = "invalid_input"; Message = "أدخل رقم فاتورة صحيحاً." }) 1 }
        $command = "resolve $InvoiceNumber"
        if ($InvoiceDate) { $command += " $InvoiceDate" }
        try { $run = Invoke-CashierRemoteCommand $config $command } catch { $run = $null }
        $reply = $null
        if ($null -ne $run) { $reply = Get-CashierRemoteJson $run.Output }
        if ($null -eq $reply -or ($reply.Host -and $reply.Host -ne $config.remoteExpectedHostName)) {
            Out-Result ([pscustomobject]@{ Status = "remote_unreachable"; Message = "تعذّر الاتصال بجهاز الطابعة $($config.remoteExpectedHostName). لم يُرسل أي طلب طباعة." }) 1
        }
        Out-Result $reply $(if ($reply.Status -eq "ok") { 0 } else { 1 })
    }

    if ($Mode -eq "SendReceipt") {
        if ($config.mode -ne "remote") { Out-Result ([pscustomobject]@{ Status = "not_supported"; Message = "SendReceipt يعمل على الجهاز الذي يرسل إلى جهاز الطابعة (mode=remote)." }) 1 }
        if ([string]::IsNullOrWhiteSpace($RequestId)) { throw "SendReceipt يتطلب -RequestId." }
        if (-not (Test-Path -LiteralPath $ReceiptPath -PathType Leaf)) { throw "ملف الإيصال غير موجود: $ReceiptPath" }
        $json = [IO.File]::ReadAllText($ReceiptPath, (New-Object Text.UTF8Encoding($false, $true))).TrimStart([char]0xFEFF)
        $r = Invoke-CashierRemotePrint -Config $config -Root $Root -Number 0 -Date "" -RequestId $RequestId -ReceiptJson $json
        Out-Result $r $(if ($r.Status -eq "sent") { 0 } else { 1 })
    }

    # Print
    if ([string]::IsNullOrWhiteSpace($RequestId)) { throw "الطباعة تتطلب -RequestId." }
    if ($config.mode -eq "local") {
        $r = Invoke-LocalPrint $config $Root $lookup $InvoiceNumber $InvoiceDate $RequestId $env:COMPUTERNAME
        Out-Result $r $(if ($r.Status -eq "sent") { 0 } else { 1 })
    }
    $r = Invoke-CashierRemotePrint -Config $config -Root $Root -Number $InvoiceNumber -Date $InvoiceDate -RequestId $RequestId
    Out-Result $r $(if ($r.Status -eq "sent") { 0 } else { 1 })
} catch {
    Out-Result ([pscustomobject]@{ Status = "error"; Message = [string]$_.Exception.Message }) 1
}
