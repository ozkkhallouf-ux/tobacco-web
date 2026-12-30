# إعادة طباعة إيصال كاشير من الإداري (المرحلة A، مسودة) — يُحمَّل بجانب cashier-reprint-lib.ps1.
#
# متى يعمل: فقط حين يوجد ملف أوضاع المحاسبة (ProgramData\OZK-TOBACCO\AccountingProvider\modes.json) ويقول إن
# مجال reprint على الإداري. ملف غائب ⇒ مسار الأمين كما هو حرفياً (لا node ولا قراءة إداري ولا أي فرق).
#
# المسار: لقطة إداري موجّهة للقراءة فقط (edari-snapshot.ps1 بالاستعلامات القائمة وحدها، نافذة lookbackDays)
#   ← عامل node (edari-reprint.js): حسم الرقم، رفض المنقول من الأمين وما قبل التحويل، إذن accounting_reprint_authorize
#     حين يُضبط الدفتر، ثم ملف إيصال JSON
#   ← الرسّام الحي نفسه (live-renderer\OzkReceiptRenderer.psm1، مثبّت ببصمته) في عملية فرعية، بعد نافذة التأكيد القائمة.
# كل ما عدا ذلك من الأداة نفسها: حجز معرّف الطلب، قفل الفاتورة، تصنيف النتيجة، مراقبة الطابور، والسجل.
#
# متوافق مع Windows PowerShell 5.1.

$script:CashierEdariWorkerDefault = Join-Path $PSScriptRoot "..\..\accounting-provider\workers\edari-reprint.js"
$script:CashierEdariRemoteWorkerDefault = Join-Path $PSScriptRoot "..\..\accounting-provider\workers\edari-reprint-remote.js"
$script:CashierEdariSnapshotDefault = Join-Path $PSScriptRoot "..\edari-read\edari-snapshot.ps1"
$script:CashierEdariQueries = @("lines_watermark", "invoice_heads_changed", "invoice_lines_changed", "items_raw", "accounts_raw")

function Get-CashierEdariDefaultModesPath {
    return (Join-Path ([Environment]::GetFolderPath("CommonApplicationData")) "OZK-TOBACCO\AccountingProvider\modes.json")
}

# القسم "edari" في config.json (اختياري). لا يرمي: الخطأ يُعاد نصاً كي يبقى غياب ملف الأوضاع هو الحاكم الأول.
function Read-CashierEdariConfig([string]$Root) {
    $cfg = [ordered]@{
        modesPath = Get-CashierEdariDefaultModesPath
        nodePath = "node"
        workerScript = $script:CashierEdariWorkerDefault
        snapshotScript = $script:CashierEdariSnapshotDefault
        # فارغ أو اسم سنة ⇒ السنة النشطة من fiscal-years.json (أو سنة التاريخ المطلوب)؛ اسم آخر (مختبر) كما هو.
        alias = ""
        port = 16000
        lookbackDays = 3
        mappingPath = ""
        noBalancePartiesPath = ""
        rendererPath = ""
        expectedRendererSha256 = ""
        logoPath = ""
        ledgerMode = "off"
        rendererHost = "persistent"
        remoteUrl = ""
        remoteTokenFile = ""
        remoteCertFile = ""
        nodeTimeoutSeconds = 120
        printTimeoutSeconds = 120
        Error = ""
    }
    try {
        $path = Join-Path $Root "config.json"
        $section = $null
        if (Test-Path -LiteralPath $path -PathType Leaf) {
            $raw = Get-Content -Raw -LiteralPath $path -Encoding UTF8 | ConvertFrom-Json
            if ($null -ne $raw.PSObject.Properties["edari"]) { $section = $raw.edari }
        }
        if ($null -ne $section) {
            foreach ($name in @("modesPath", "nodePath", "workerScript", "snapshotScript", "alias", "mappingPath", "noBalancePartiesPath", "rendererPath", "expectedRendererSha256", "logoPath", "ledgerMode", "rendererHost", "remoteUrl", "remoteTokenFile", "remoteCertFile")) {
                if ($null -ne $section.PSObject.Properties[$name]) { $cfg[$name] = [Environment]::ExpandEnvironmentVariables(([string]$section.$name).Trim()) }
            }
            foreach ($name in @("port", "lookbackDays", "nodeTimeoutSeconds", "printTimeoutSeconds")) {
                if ($null -ne $section.PSObject.Properties[$name]) { $cfg[$name] = [int]$section.$name }
            }
        }
        # جهاز المحاسب بلا workerScript صريح ⇒ العامل البعيد (by_number عبر OZK2026) لا عامل اللقطة المحلية.
        if ($cfg.remoteUrl -and ($null -eq $section -or $null -eq $section.PSObject.Properties["workerScript"])) { $cfg.workerScript = $script:CashierEdariRemoteWorkerDefault }
        $cfg.ledgerMode = $cfg.ledgerMode.ToLowerInvariant()
        $cfg.rendererHost = $cfg.rendererHost.ToLowerInvariant()
        if (@("persistent", "process") -notcontains $cfg.rendererHost) { throw "edari.rendererHost يجب أن يكون persistent أو process." }
        $cfg.expectedRendererSha256 = $cfg.expectedRendererSha256.ToLowerInvariant()
        if (@("off", "observe", "enforce") -notcontains $cfg.ledgerMode) { throw "edari.ledgerMode يجب أن يكون off أو observe أو enforce." }
        if ($cfg.alias -and $cfg.alias -notmatch '^[A-Za-z0-9_]{1,64}$') { throw "edari.alias غير صالح." }
        if ($cfg.remoteUrl) {
            # جهاز المحاسب: الإداري عبر مستمع OZK2026 وحده (https بعنوان ومنفذ فقط)، وملفا الرمز والشهادة مطلوبان.
            if ($cfg.remoteUrl -notmatch '^https://[A-Za-z0-9.\-]+:\d{1,5}/?$') { throw "edari.remoteUrl يجب أن يكون https://<عنوان>:<منفذ> فقط." }
            if (-not $cfg.remoteTokenFile -or -not $cfg.remoteCertFile) { throw "edari.remoteTokenFile وedari.remoteCertFile مطلوبان مع edari.remoteUrl." }
        }
        if ($cfg.lookbackDays -lt 1 -or $cfg.lookbackDays -gt 31) { throw "edari.lookbackDays خارج المدى 1–31." }
        if ($cfg.nodeTimeoutSeconds -lt 10 -or $cfg.nodeTimeoutSeconds -gt 600) { throw "edari.nodeTimeoutSeconds خارج المدى 10–600." }
        if ($cfg.printTimeoutSeconds -lt 30 -or $cfg.printTimeoutSeconds -gt 600) { throw "edari.printTimeoutSeconds خارج المدى 30–600." }
    } catch {
        $cfg.Error = [string]$_.Exception.Message
    }
    return [pscustomobject]$cfg
}

# وسيط سطر أوامر لعملية فرعية: نص بسيط كما هو، وغيره بين علامتي تنصيص.
function ConvertTo-CashierEdariArg([string]$Value) {
    if ($Value -match '^[A-Za-z0-9_.:\\/=-]+$') { return $Value }
    return ('"' + ($Value -replace '"', '\"') + '"')
}

# عامل node بعملية مستقلة: سطر JSON واحد بمحارف ASCII (العربية \uXXXX) فلا يتشوّه بصفحة ترميز الطرفية.
function Invoke-CashierEdariNode($EdariConfig, [string[]]$Arguments) {
    if (-not (Test-Path -LiteralPath $EdariConfig.workerScript -PathType Leaf)) { throw "عامل إعادة طباعة الإداري غير موجود: $($EdariConfig.workerScript)" }
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $EdariConfig.nodePath
    $info.Arguments = (@(@($EdariConfig.workerScript) + $Arguments | ForEach-Object { ConvertTo-CashierEdariArg ([string]$_) }) -join " ")
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    [void]$process.StandardError.ReadToEndAsync()
    if (-not $process.WaitForExit($EdariConfig.nodeTimeoutSeconds * 1000)) {
        try { $process.Kill() } catch { $null = $_ }
        throw "انتهت مهلة عامل إعادة طباعة الإداري."
    }
    $line = @($stdoutTask.Result -split "`r?`n" | Where-Object { $_.Trim().StartsWith("{") } | Select-Object -Last 1)
    if ($line.Count -eq 0) { throw "عامل إعادة طباعة الإداري لم يُرجع نتيجة مفهومة." }
    return ($line[0] | ConvertFrom-Json)
}

# مصدر إعادة الطباعة: ameen | edari | off | unknown. لا ملف أوضاع ⇒ ameen فوراً بلا تشغيل أي شيء.
# edari.remoteUrl مضبوط (جهاز المحاسب) ⇒ الإداري عن بُعد دائماً، بلا ملف أوضاع محلي وبلا أي رجوع إلى الأمين:
# ملف أوضاع OZK2026 هو المرجع، ويفرضه المستمع هناك مع كل قراءة (مصدر غير الإداري ⇒ رفض، لا طباعة).
function Get-CashierReprintProvider($EdariConfig, [scriptblock]$Node = { param($e, $a) Invoke-CashierEdariNode $e $a }) {
    if ($EdariConfig.remoteUrl) {
        if ($EdariConfig.Error) { return "unknown" }
        return "edari"
    }
    if (-not (Test-Path -LiteralPath $EdariConfig.modesPath -PathType Leaf)) { return "ameen" }
    if ($EdariConfig.Error) { return "unknown" }
    try { $r = & $Node $EdariConfig @("role", "--modes", $EdariConfig.modesPath) } catch { return "unknown" }
    if ($null -eq $r -or [string]$r.Status -ne "ok") { return "unknown" }
    if (@("ameen", "edari", "off") -contains [string]$r.Provider) { return [string]$r.Provider }
    return "unknown"
}

function Get-CashierReprintRoute([string]$Root, [scriptblock]$Node = { param($e, $a) Invoke-CashierEdariNode $e $a }) {
    $edari = Read-CashierEdariConfig $Root
    return [pscustomobject]@{ Provider = (Get-CashierReprintProvider $edari $Node); Edari = $edari }
}

# مسار غير الأمين لا يُكمل إلا على الإداري. off أو تعذّر الحسم ⇒ لا طباعة إطلاقاً.
function Get-CashierRouteRefusal($Route) {
    if ($Route.Provider -eq "off") { return [pscustomobject]@{ Status = "blocked"; Message = "إعادة طباعة فواتير الكاشير موقوفة الآن في ملف أوضاع المحاسبة. لم يُطبع شيء." } }
    if ($Route.Provider -ne "edari") {
        $detail = ""
        if ($Route.Edari.Error) { $detail = " ($($Route.Edari.Error))" }
        return [pscustomobject]@{ Status = "blocked"; Message = "تعذّر تحديد مصدر الفواتير (الأمين أو الإداري) من ملف الأوضاع$detail. لم يُطبع شيء." }
    }
    return $null
}

# لقطة موجّهة: الفواتير التي تغيّرت أسطرها خلال lookbackDays + المواد والحسابات. قراءة فقط، استعلامات قائمة وحدها.
function New-CashierEdariSnapshot($EdariConfig, [string]$Root, [string]$Date = "") {
    # عن بُعد: العامل يجلب لقطة by_number من OZK2026 بنفسه، فلا لقطة محلية (لا خادم إداري على هذا الجهاز).
    if ($EdariConfig.remoteUrl) { return "" }
    if (-not (Test-Path -LiteralPath $EdariConfig.snapshotScript -PathType Leaf)) { throw "أداة لقطة الإداري غير موجودة: $($EdariConfig.snapshotScript)" }
    $outRoot = Join-Path $Root "edari\snapshots"
    if (Test-Path -LiteralPath $outRoot -PathType Container) {
        # لقطات أقدم من يومين لا يحتاجها أحد (كل طلب يأخذ لقطته الحديثة).
        Get-ChildItem -LiteralPath $outRoot -Directory | Where-Object { $_.Name -match '^\d{8}T\d{6}Z$' -and $_.LastWriteTime -lt (Get-Date).AddDays(-2) } |
            ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue }
    }
    $since = (Get-Date).AddDays(-$EdariConfig.lookbackDays)
    . (Join-Path (Split-Path -Parent $EdariConfig.snapshotScript) "edari-fiscal-year.ps1")
    $alias = Resolve-EdariDocumentAlias -Alias $EdariConfig.alias -Date $Date
    $out = @(& $EdariConfig.snapshotScript -Alias $alias -Profile incremental -Query $script:CashierEdariQueries -Since $since -OutRoot $outRoot -Port $EdariConfig.port)
    $dir = [string]$out[$out.Count - 1]
    if (-not (Test-Path -LiteralPath (Join-Path $dir "manifest.json") -PathType Leaf)) { throw "لقطة الإداري لم تكتمل." }
    return $dir
}

function Get-CashierEdariNodeArgs($EdariConfig, [string]$Verb, [string]$SnapshotDir, [int]$Number, [string]$Date) {
    if ($EdariConfig.remoteUrl) {
        $list = @($Verb, "--remote-url", $EdariConfig.remoteUrl, "--remote-token-file", $EdariConfig.remoteTokenFile, "--remote-cert-file", $EdariConfig.remoteCertFile, "--number", [string]$Number)
    } else {
        $list = @($Verb, "--snap", $SnapshotDir, "--number", [string]$Number, "--modes", $EdariConfig.modesPath)
    }
    if ($Date) { $list += @("--date", $Date) }
    if ($EdariConfig.mappingPath) { $list += @("--mapping", $EdariConfig.mappingPath) }
    if ($EdariConfig.noBalancePartiesPath) { $list += @("--no-balance-parties", $EdariConfig.noBalancePartiesPath) }
    return $list
}

# حسم الرقم من الإداري بالشكل الذي تعرضه الواجهة لفاتورة الأمين (Invoice: Number/Date/Total/Customer/AgeSeconds).
function Get-CashierEdariResolveResult {
    param(
        $Config, $Route, [string]$Root, [int]$Number, [string]$Date = "",
        [scriptblock]$Snapshot = { param($e, $r, $d) New-CashierEdariSnapshot $e $r $d },
        [scriptblock]$Node = { param($e, $a) Invoke-CashierEdariNode $e $a }
    )
    $refusal = Get-CashierRouteRefusal $Route
    if ($null -ne $refusal) { return $refusal }
    if ($Number -le 0) { return [pscustomobject]@{ Status = "invalid_input"; Message = "أدخل رقم فاتورة صحيحاً."; Provider = "edari" } }
    try { $snap = [string](& $Snapshot $Route.Edari $Root $Date) }
    catch { return [pscustomobject]@{ Status = "connection_failed"; Message = "تعذّرت قراءة الإداري من $($env:COMPUTERNAME). لم يُطبع شيء. تحقق من خادم الإداري ثم أعد المحاولة."; Provider = "edari" } }
    try { $r = & $Node $Route.Edari (Get-CashierEdariNodeArgs $Route.Edari "resolve" $snap $Number $Date) }
    catch { return [pscustomobject]@{ Status = "error"; Message = [string]$_.Exception.Message; Provider = "edari" } }
    $result = [ordered]@{ Status = [string]$r.Status; Message = [string]$r.Message; Provider = "edari" }
    if ($result.Status -eq "ok") {
        $inv = $r.Invoice
        $result.Invoice = [ordered]@{ Number = $inv.Number; Date = [string]$inv.Date; Total = $inv.Total; Customer = [string]$inv.Customer; AgeSeconds = $inv.AgeSeconds }
        $last = Get-CashierLastReprint $Root ("edari:" + [string]$inv.DocId)
        if ($null -ne $last) { $result.LastReprintAt = [string]$last.at; $result.LastReprintFrom = [string]$last.requestedFrom }
        $result.NewInvoiceWarningSeconds = $Config.newInvoiceWarningSeconds
    }
    if ($result.Status -eq "ambiguous") { $result.Dates = @($r.Dates) }
    return [pscustomobject]$result
}

# الرسّام الحي نفسه، مثبّتاً ببصمته: نسخة غير معتمدة ⇒ لا طباعة.
function Assert-CashierEdariRendererPinned($EdariConfig) {
    $path = [string]$EdariConfig.rendererPath
    if (-not $path -or -not [IO.Path]::IsPathRooted($path) -or $path.StartsWith("\\") -or [IO.Path]::GetExtension($path) -ine ".psm1") {
        throw "edari.rendererPath يجب أن يكون مساراً محلياً مطلقاً لرسّام الإيصال الحي (.psm1)."
    }
    if ($EdariConfig.expectedRendererSha256 -notmatch '^[0-9a-f]{64}$') { throw "edari.expectedRendererSha256 مطلوب (بصمة الرسّام المعتمد)." }
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "رسّام الإيصال غير موجود على هذا الجهاز: $path" }
    if (-not $EdariConfig.logoPath -or -not (Test-Path -LiteralPath $EdariConfig.logoPath -PathType Leaf)) { throw "شعار الإيصال غير موجود: $($EdariConfig.logoPath)" }
    $actual = Get-CashierFileSha256 $path
    if ($actual -ne $EdariConfig.expectedRendererSha256) {
        throw "نسخة رسّام الإيصال على هذا الجهاز تغيّرت (البصمة $($actual.Substring(0,12))…) ولم تُعتمد لإعادة الطباعة. لن تُطبع أي فاتورة."
    }
    return $actual
}

# الطباعة الفعلية: عملية powershell.exe فرعية تستورد الرسّام الحي وترسم الإيصال من ملف JSON وترسله إلى طابعة
# الكاشير الوحيدة. الخرج «JobId : N» بصيغة الجسر نفسها، فيصنّفه Get-CashierBridgeOutcome كما يصنّف الجسر.
function Invoke-CashierEdariPrintProcess($Config, $EdariConfig, [string]$ReceiptPath) {
    $q = { param($s) "'" + ([string]$s).Replace("'", "''") + "'" }
    $command = "`$ErrorActionPreference = 'Stop'; Import-Module -Force -DisableNameChecking " + (& $q $EdariConfig.rendererPath) + "; " +
        "`$receipt = [IO.File]::ReadAllText(" + (& $q $ReceiptPath) + ", [Text.Encoding]::UTF8) | ConvertFrom-Json; " +
        "`$sent = Send-OzkReceiptToPrinter -Receipt `$receipt -LogoPath " + (& $q $EdariConfig.logoPath) + " -PrinterName " + (& $q $script:CashierPrinterName) + " -ConfirmPhysicalPrint; " +
        "'JobId : ' + `$sent.JobId"
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe"
    $info.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($command))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    $stdoutTask = $process.StandardOutput.ReadToEndAsync()
    $stderrTask = $process.StandardError.ReadToEndAsync()
    $timedOut = -not $process.WaitForExit($EdariConfig.printTimeoutSeconds * 1000)
    if ($timedOut) {
        try { $process.Kill() } catch { $null = $_ }
        [void]$process.WaitForExit(5000)
    }
    $exitCode = -1
    if (-not $timedOut) { $exitCode = $process.ExitCode }
    $output = ""
    try { $output = $stdoutTask.Result + [Environment]::NewLine + $stderrTask.Result } catch { $null = $_ }
    return [pscustomobject]@{ ExitCode = $exitCode; Output = $output; TimedOut = $timedOut }
}

# ── الرسّام المقيم (عامل الطباعة وحده، طلب المالك 2026-12-12 بعد نافذة 7238) ──────────────────────────────
# كان كل إيصال يشغّل powershell.exe جديداً يستورد الرسّام ويترجم كود الطابعة (Add-Type) من الصفر: نحو 5 ثوانٍ.
# الآن عملية فرعية واحدة تبقى حيّة بجانب العامل وتستقبل الإيصالات سطراً سطراً على stdin. العزل نفسه باقٍ (عملية
# منفصلة تُقتل عند المهلة)، والتثبيت أقوى: العملية تحسب بصمة البايتات نفسها التي حمّلتها (لا قراءة ثانية للملف)
# وترسلها مع كل رد، والعامل يرفض أي بصمة غير المعتمدة. أي شك ⇒ تُقتل العملية وتُبنى من جديد عند الإيصال التالي.
# الرجوع للسلوك القديم بلا كود: edari.rendererHost = "process" في config.json.
$script:CashierEdariHost = $null
$script:CashierEdariHostStartSeconds = 60

# M3: رسم تجريبي في الذاكرة قبل READY كي لا تدفع أول فاتورة حقيقية كلفة التحميل البارد (~0.6-1 s).
# بلا طابعة ولا spooler ولا inbox ولا jobId؛ أي فشل فيه يُتجاهل ولا يغيّر شيئاً من التحقق ببصمة المُصيِّر.
function Get-CashierEdariHostCommand([string]$RendererPath, [string]$LogoPath = "") {
    $q = "'" + $RendererPath.Replace("'", "''") + "'"
    $logo = "'" + ([string]$LogoPath).Replace("'", "''") + "'"
    return @"
`$ErrorActionPreference = 'Stop'
function Out-Line([string]`$s) { [Console]::Out.WriteLine([regex]::Replace(`$s, '[^\x00-\x7F]', { param(`$m) '\u{0:x4}' -f [int][char]`$m.Value })); [Console]::Out.Flush() }
try {
    `$bytes = [IO.File]::ReadAllBytes($q)
    `$hasher = [Security.Cryptography.SHA256]::Create()
    `$sha = ([BitConverter]::ToString(`$hasher.ComputeHash(`$bytes))).Replace('-', '').ToLowerInvariant()
    `$text = (New-Object Text.UTF8Encoding(`$false)).GetString(`$bytes).TrimStart([char]0xFEFF)
    `$null = New-Module -Name OzkReceiptRenderer -ScriptBlock ([scriptblock]::Create(`$text))
} catch { Out-Line ('FAILED ' + ([string]`$_.Exception.Message -replace '\s+', ' ')); exit 1 }
`$warmMs = -1
try {
    if (`$null -ne (Get-Command New-OzkReceiptBitmap -ErrorAction SilentlyContinue) -and $logo -ne "''" -and (Test-Path -LiteralPath $logo -PathType Leaf)) {
        `$clock = [Diagnostics.Stopwatch]::StartNew()
        `$name = -join ([char[]](0x645, 0x627, 0x62F, 0x629))
        `$warmLines = @(1..12 | ForEach-Object { [pscustomobject]@{ Name = ('warm ' + `$name + ' ' + `$_); Quantity = 2; UnitPrice = 1500; Total = 3000 } })
        `$warm = [pscustomobject]@{ InvoiceNumber = 1; Lines = `$warmLines; NetTotal = 36000; GrossTotal = 36000; Discount = 0; ItemCount = 12; TotalQuantity = 24; Date = '2000-01-01'; Time = '00:00'; CustomerName = `$name; MerchantName = `$name; Description = `$name; Payment = 0 }
        `$bmp = New-OzkReceiptBitmap -Receipt `$warm -LogoPath $logo
        if (`$null -ne `$bmp) { `$bmp.Dispose() }
        `$warmMs = [int]`$clock.ElapsedMilliseconds
    }
} catch { `$warmMs = -2 }
# stdin الخام لا [Console]::In: مضيف powershell.exe يحجز stdin المحوَّل لنفسه فلا يصل السطر (مثل Read-CashierServeReceipt).
`$stdin = New-Object IO.StreamReader([Console]::OpenStandardInput(), (New-Object Text.UTF8Encoding(`$false)))
Out-Line ('READY ' + `$sha)
while (`$true) {
    `$line = `$stdin.ReadLine()
    if (`$null -eq `$line) { break }
    try {
        `$req = `$line | ConvertFrom-Json
        `$receipt = [IO.File]::ReadAllText([string]`$req.receipt, [Text.Encoding]::UTF8) | ConvertFrom-Json
        `$sent = Send-OzkReceiptToPrinter -Receipt `$receipt -LogoPath ([string]`$req.logo) -PrinterName ([string]`$req.printer) -ConfirmPhysicalPrint
        `$out = [ordered]@{ id = [string]`$req.id; ok = `$true; jobId = [int]`$sent.JobId; sha = `$sha; warmMs = `$warmMs }
    } catch {
        `$out = [ordered]@{ id = [string]`$req.id; ok = `$false; error = [string]`$_.Exception.Message; sha = `$sha }
    }
    Out-Line (([pscustomobject]`$out) | ConvertTo-Json -Compress)
}
"@
}

# سطر واحد من العملية خلال المهلة. $null ⇒ انتهت المهلة أو أُغلق الخرج (ماتت العملية).
function Read-CashierEdariHostLine($Process, [int]$TimeoutMs) {
    $task = $Process.StandardOutput.ReadLineAsync()
    if (-not $task.Wait($TimeoutMs)) { return $null }
    return $task.Result
}

function Stop-CashierEdariRendererHost {
    $h = $script:CashierEdariHost
    $script:CashierEdariHost = $null
    if ($null -eq $h) { return }
    try { if (-not $h.Process.HasExited) { $h.Process.Kill(); [void]$h.Process.WaitForExit(5000) } } catch { $null = $_ }
    try { $h.Process.Dispose() } catch { $null = $_ }
}

# يبني العملية المقيمة. ينجح فقط إن أعلنت جاهزيتها ببصمة ما حمّلته فعلاً.
function Start-CashierEdariRendererHost($EdariConfig, [string]$PowerShellPath = (Join-Path $env:SystemRoot "System32\WindowsPowerShell\v1.0\powershell.exe")) {
    Stop-CashierEdariRendererHost
    $info = New-Object Diagnostics.ProcessStartInfo
    $info.FileName = $PowerShellPath
    $info.Arguments = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -EncodedCommand " + [Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes((Get-CashierEdariHostCommand ([string]$EdariConfig.rendererPath) ([string]$EdariConfig.logoPath))))
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardInput = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $process = [Diagnostics.Process]::Start($info)
    [void]$process.StandardError.ReadToEndAsync()
    $line = Read-CashierEdariHostLine $process ($script:CashierEdariHostStartSeconds * 1000)
    if ($null -eq $line -or $line -notmatch '^READY ([0-9a-f]{64})$') {
        try { if (-not $process.HasExited) { $process.Kill() } } catch { $null = $_ }
        throw ("Receipt renderer host not started: " + [string]$line)
    }
    $script:CashierEdariHost = [pscustomobject]@{ Process = $process; Sha = $Matches[1]; Path = [string]$EdariConfig.rendererPath; Prints = 0 }
    return $script:CashierEdariHost
}

# مُنفِّذ العامل: بصيغة Invoke-CashierEdariPrintProcess نفسها ({ExitCode, Output, TimedOut}) فيصنّفها
# Get-CashierBridgeOutcome كما هي. كل فشل قبل وصول الطلب للعملية نصّه من CashierPreSpoolErrorPatterns
# (لم يُطبع يقيناً)؛ مهلة أو موت العملية بعد وصول الطلب ⇒ TimedOut (غير مؤكد) كما في المسار القديم.
function Invoke-CashierEdariHostedPrint($Config, $EdariConfig, [string]$ReceiptPath, [scriptblock]$Start = { param($e) Start-CashierEdariRendererHost $e }) {
    $want = [string]$EdariConfig.expectedRendererSha256
    $h = $script:CashierEdariHost
    $started = $false
    $reuse = ($null -ne $h -and -not $h.Process.HasExited -and $h.Sha -eq $want -and $h.Path -eq [string]$EdariConfig.rendererPath)
    if (-not $reuse) {
        try { $h = & $Start $EdariConfig; $started = $true }
        catch { return [pscustomobject]@{ ExitCode = 1; Output = [string]$_.Exception.Message; TimedOut = $false; RendererHost = "start_failed" } }
        if ($h.Sha -ne $want) {
            Stop-CashierEdariRendererHost
            return [pscustomobject]@{ ExitCode = 1; Output = "Receipt renderer host not pinned: loaded $($h.Sha.Substring(0, 12))"; TimedOut = $false; RendererHost = "not_pinned" }
        }
    }
    $mode = $(if ($started) { "started" } else { "warm" })
    $id = [guid]::NewGuid().ToString("N")
    # ASCII فقط (\uXXXX) كي لا يتشوّه أي مسار بصفحة ترميز الأنبوب.
    $request = ConvertTo-CashierAsciiJson ([pscustomobject]@{ id = $id; receipt = $ReceiptPath; logo = [string]$EdariConfig.logoPath; printer = $script:CashierPrinterName })
    try {
        $h.Process.StandardInput.WriteLine($request)
        $h.Process.StandardInput.Flush()
    } catch {
        # الأنبوب مغلق: العملية ميتة قبل أن تقرأ الطلب ⇒ لم يصل أي شيء للطابعة.
        Stop-CashierEdariRendererHost
        return [pscustomobject]@{ ExitCode = 1; Output = "Receipt renderer host not reachable"; TimedOut = $false; RendererHost = $mode }
    }
    $line = Read-CashierEdariHostLine $h.Process ($EdariConfig.printTimeoutSeconds * 1000)
    $reply = $null
    if ($null -ne $line) { try { $reply = $line | ConvertFrom-Json } catch { $reply = $null } }
    if ($null -eq $reply -or [string]$reply.id -ne $id -or [string]$reply.sha -ne $want) {
        Stop-CashierEdariRendererHost
        return [pscustomobject]@{ ExitCode = -1; Output = ""; TimedOut = $true; RendererHost = $mode }
    }
    $h.Prints++
    if ($reply.ok -eq $true) { return [pscustomobject]@{ ExitCode = 0; Output = "JobId : " + [int]$reply.jobId; TimedOut = $false; RendererHost = $mode } }
    return [pscustomobject]@{ ExitCode = 1; Output = [string]$reply.error; TimedOut = $false; RendererHost = $mode }
}

# ما يستعمله العامل لكل تذكرة: المقيم افتراضياً، والقديم إن طُلب في config.json.
function Invoke-CashierEdariAgentRunner($Config, $EdariConfig, [string]$ReceiptPath) {
    if ($EdariConfig.rendererHost -eq "process") { return (Invoke-CashierEdariPrintProcess $Config $EdariConfig $ReceiptPath) }
    return (Invoke-CashierEdariHostedPrint $Config $EdariConfig $ReceiptPath)
}

# تسخين عند إقلاع العامل: الإيصال الأول لا ينتظر بناء العملية. أي فشل يُترك للإيصال نفسه ليحسمه.
function Initialize-CashierEdariRendererHost([string]$Root) {
    try {
        $edari = Read-CashierEdariConfig $Root
        if ($edari.Error -or $edari.rendererHost -ne "persistent" -or -not $edari.rendererPath) { return $false }
        [void](Assert-CashierEdariRendererPinned $edari)
        $h = Start-CashierEdariRendererHost $edari
        if ($h.Sha -ne $edari.expectedRendererSha256) { Stop-CashierEdariRendererHost; return $false }
        return $true
    } catch { return $false }
}

# إرسال الإيصال المرسوم للطابعة وتصنيف النتيجة (مشترك بين إعادة الطباعة وتذكرة الإيصال الجاهز).
# $Extra يُكمَّل بتفاصيل الإرسال. «sent» يعني أن المهمة أُرسلت فقط، والتأكيد الفعلي في confirmation.
function Invoke-CashierEdariPrintRun {
    param($Config, $EdariConfig, [string]$ReceiptPath, [string]$RendererHash, [hashtable]$Extra, [scriptblock]$Runner, [scriptblock]$JobWatcher, [int]$Number, [string]$InvoiceDate)
    $renderClock = [Diagnostics.Stopwatch]::StartNew()
    $run = & $Runner $Config $EdariConfig $ReceiptPath
    $Extra.renderMs = $renderClock.ElapsedMilliseconds
    if ($null -ne $run.PSObject.Properties["RendererHost"]) { $Extra.rendererHost = [string]$run.RendererHost }
    $outcome = Get-CashierBridgeOutcome $run.ExitCode $run.Output $run.TimedOut
    $Extra.rendererSha256 = $RendererHash
    $Extra.exitCode = $run.ExitCode
    $Extra.reason = $outcome.Reason
    $Extra.printer = $script:CashierPrinterName
    $Extra.transport = "raw"
    if ($outcome.Outcome -eq "printed") {
        $Extra.jobId = $outcome.JobId
        $watchClock = [Diagnostics.Stopwatch]::StartNew()
        $confirmation = [string](& $JobWatcher $Config $outcome.JobId)
        $Extra.watchMs = $watchClock.ElapsedMilliseconds
        $Extra.confirmation = $confirmation
        $head = "أُرسلت فاتورة الإداري رقم $Number ($InvoiceDate) إلى طابعة الكاشير على $($env:COMPUTERNAME)."
        switch ($confirmation) {
            "spooler_completed" { $tail = "سلّمها Windows للطابعة. تأكد من خروج الورقة." }
            "printer_error" { $tail = "لكن الطابعة أبلغت عن خطأ (ورق أو غطاء أو اتصال). افحصها قبل أي محاولة جديدة." }
            "queued" { $tail = "ما زالت في طابور الطابعة؛ قد تتأخر. لا تُعد الطلب قبل فحص الطابعة." }
            default { $tail = "تعذّر التحقق من طابور الطابعة؛ تأكد من خروج الورقة." }
        }
        return [pscustomobject]@{ Status = "sent"; Message = "$head $tail" }
    }
    if ($outcome.Outcome -eq "not_printed") {
        return [pscustomobject]@{ Status = "failed"; Message = "تعذّرت الطباعة ولم تُرسل أي ورقة ($($outcome.Reason)). يمكنك إعادة المحاولة بأمان." }
    }
    return [pscustomobject]@{ Status = "uncertain"; Message = "لم يتأكد خروج الورقة (قد تكون طُبعت). افحص الطابعة قبل أي محاولة جديدة." }
}

# تذكرة «إيصال إداري جاهز» من OZK2026 (الطباعة التلقائية أو إعادة الطباعة هناك): العامل يطبع النموذج كما وصل
# بالرسّام المعتمد المثبّت ببصمته (القسم edari في config.json)، مرة واحدة لكل معرّف طلب. لا قراءة للإداري هنا،
# ولا ملف أوضاع: قرار الطباعة (المصدر، الدفتر، الترحيل، منع التكرار) اتُّخذ على OZK2026 قبل الإرسال.
function Invoke-CashierEdariReceiptTicket {
    param(
        $Config, [string]$Root, $Ticket,
        [scriptblock]$RendererCheck = { param($e) Assert-CashierEdariRendererPinned $e },
        [scriptblock]$Runner = { param($c, $e, $p) Invoke-CashierEdariPrintProcess $c $e $p },
        [scriptblock]$JobWatcher = { param($c, $j) Watch-CashierPrintJob $c $j }
    )
    $number = [int]$Ticket.InvoiceNumber
    $base = [ordered]@{ provider = "edari"; kind = "edari_receipt"; requestId = $Ticket.RequestId; requestedFrom = $Ticket.RequestedFrom; invoiceNumber = $number; invoiceDate = "" }
    function Complete([string]$Status, [string]$Message, $Extra) {
        $entry = [ordered]@{ event = "reprint_$Status" }
        foreach ($k in $base.Keys) { $entry[$k] = $base[$k] }
        if ($null -ne $Extra) { foreach ($k in $Extra.Keys) { $entry[$k] = $Extra[$k] } }
        [void](Write-CashierReprintLog $Root ([pscustomobject]$entry))
        $timing = $null
        if ($entry.Contains("renderMs")) { $timing = [pscustomobject]@{ renderMs = $entry["renderMs"]; watchMs = $(if ($entry.Contains("watchMs")) { $entry["watchMs"] } else { $null }) } }
        return [pscustomobject]@{ Status = $Status; Message = $Message; Confirmation = [string]$entry["confirmation"]; Timing = $timing }
    }
    if (-not (Register-CashierReprintRequest $Root $Ticket.RequestId $number "")) {
        return (Complete "duplicate_request" "هذا الطلب نُفّذ سابقاً. لم تُرسل طباعة ثانية." $null)
    }
    $edari = Read-CashierEdariConfig $Root
    if ($edari.Error) { return (Complete "blocked" ([string]$edari.Error) @{ reason = "edari_config" }) }
    try { $rendererHash = & $RendererCheck $edari }
    catch { return (Complete "blocked" ([string]$_.Exception.Message) @{ reason = "renderer_not_pinned" }) }

    # كتابة النموذج قبل أي اتصال بالطابعة: فشلها (صلاحية المجلد مثلاً، 2026-12-10) يعني يقيناً أن لا ورقة خرجت،
    # فيُحسم failed بسببه المسجَّل بدل أن يصير «غير مؤكد» في العامل، ويُعاد لاحقاً بمعرّف جديد بأمان.
    try {
        $receiptDir = Join-Path $Root "edari\receipts"
        if (-not (Test-Path -LiteralPath $receiptDir -PathType Container)) { [void](New-Item -ItemType Directory -Path $receiptDir -Force) }
        $receiptPath = Join-Path $receiptDir (([guid]$Ticket.RequestId).ToString("N") + ".json")
        [IO.File]::WriteAllText($receiptPath, [string]$Ticket.ReceiptJson, (New-Object Text.UTF8Encoding($false)))
    } catch {
        return (Complete "failed" "تعذّر تجهيز الإيصال على جهاز الطابعة، ولم تُرسل أي ورقة. يمكن إعادة المحاولة بأمان بعد الإصلاح." @{ reason = "receipt_write_failed"; errorType = $_.Exception.GetType().FullName })
    }

    $extra = @{}
    $lock = Enter-CashierInvoiceLock $Root ("edari-receipt-" + [string]$number)
    if ($null -eq $lock) { return (Complete "busy" "هذه الفاتورة قيد الطباعة الآن من طلب آخر. انتظر انتهاءه." $extra) }
    try {
        $verdict = Invoke-CashierEdariPrintRun -Config $Config -EdariConfig $edari -ReceiptPath $receiptPath -RendererHash $rendererHash -Extra $extra -Runner $Runner -JobWatcher $JobWatcher -Number $number -InvoiceDate ""
        return (Complete $verdict.Status $verdict.Message $extra)
    } finally {
        $lock.Dispose()
    }
}

# تدفق الطباعة من الإداري — نفس مراحل Invoke-CashierReprint وضماناته، بمصدر الإداري ورسّامه.
function Invoke-CashierEdariReprint {
    param(
        $Config, $Route, [string]$Root, [int]$Number, [string]$Date = "", [string]$RequestId,
        [string]$RequestedFrom = $env:COMPUTERNAME,
        [scriptblock]$Snapshot = { param($e, $r, $d) New-CashierEdariSnapshot $e $r $d },
        [scriptblock]$Node = { param($e, $a) Invoke-CashierEdariNode $e $a },
        [scriptblock]$RendererCheck = { param($e) Assert-CashierEdariRendererPinned $e },
        [scriptblock]$Runner = { param($c, $e, $p) Invoke-CashierEdariPrintProcess $c $e $p },
        [scriptblock]$JobWatcher = { param($c, $j) Watch-CashierPrintJob $c $j }
    )
    $base = [ordered]@{ provider = "edari"; requestId = $RequestId; requestedFrom = $RequestedFrom; invoiceNumber = $Number; invoiceDate = $Date }
    function Complete([string]$Status, [string]$Message, $Extra) {
        $entry = [ordered]@{ event = "reprint_$Status" }
        foreach ($k in $base.Keys) { $entry[$k] = $base[$k] }
        if ($null -ne $Extra) { foreach ($k in $Extra.Keys) { $entry[$k] = $Extra[$k] } }
        [void](Write-CashierReprintLog $Root ([pscustomobject]$entry))
        return [pscustomobject]@{ Status = $Status; Message = $Message; Details = [pscustomobject]$entry }
    }

    $refusal = Get-CashierRouteRefusal $Route
    if ($null -ne $refusal) { return (Complete $refusal.Status $refusal.Message @{ reason = "provider_" + $Route.Provider }) }
    if (-not (Register-CashierReprintRequest $Root $RequestId $Number $Date)) {
        return (Complete "duplicate_request" "هذا الطلب نُفّذ سابقاً (إعادة محاولة تقنية). لم تُرسل طباعة ثانية. لطباعة نسخة جديدة اضغط «طباعة» من جديد." $null)
    }
    try { $rendererHash = & $RendererCheck $Route.Edari }
    catch { return (Complete "blocked" ([string]$_.Exception.Message) @{ reason = "renderer_not_pinned" }) }

    try { $snap = [string](& $Snapshot $Route.Edari $Root $Date) }
    catch { return (Complete "connection_failed" "تعذّرت قراءة الإداري. لم تُطبع أي فاتورة. تحقق من خادم الإداري ثم أعد المحاولة." @{ errorType = $_.Exception.GetType().FullName }) }

    $receiptDir = Join-Path $Root "edari\receipts"
    if (-not (Test-Path -LiteralPath $receiptDir -PathType Container)) { [void](New-Item -ItemType Directory -Path $receiptDir -Force) }
    $receiptPath = Join-Path $receiptDir (([guid]$RequestId).ToString("N") + ".json")
    $nodeArgs = @(Get-CashierEdariNodeArgs $Route.Edari "prepare" $snap $Number $Date) + @("--request-id", ([guid]$RequestId).ToString(), "--out", $receiptPath, "--ledger", $Route.Edari.ledgerMode)
    try { $prepared = & $Node $Route.Edari $nodeArgs }
    catch { return (Complete "error" ([string]$_.Exception.Message) @{ reason = "edari_worker_failed" }) }

    $extra = @{ ledgerMode = $Route.Edari.ledgerMode }
    if ($null -ne $prepared.Decision) { $extra.decision = [string]$prepared.Decision }
    if ($null -ne $prepared.Authorization) { $extra.authorization = [string]$prepared.Authorization.reason }
    if ($null -ne $prepared.Invoice) {
        $base.invoiceDate = [string]$prepared.Invoice.Date
        $base.invoiceGuid = "edari:" + [string]$prepared.Invoice.DocId
    }
    if ([string]$prepared.Status -ne "ready") { return (Complete ([string]$prepared.Status) ([string]$prepared.Message) $extra) }

    $lock = Enter-CashierInvoiceLock $Root ("edari-" + ([string]$prepared.Invoice.DocId).Replace(":", "-"))
    if ($null -eq $lock) { return (Complete "busy" "هذه الفاتورة قيد الطباعة الآن من طلب آخر. انتظر انتهاءه." $extra) }
    try {
        $verdict = Invoke-CashierEdariPrintRun -Config $Config -EdariConfig $Route.Edari -ReceiptPath ([string]$prepared.ReceiptPath) -RendererHash $rendererHash -Extra $extra -Runner $Runner -JobWatcher $JobWatcher -Number $Number -InvoiceDate $base.invoiceDate
        return (Complete $verdict.Status $verdict.Message $extra)
    } finally {
        $lock.Dispose()
    }
}
