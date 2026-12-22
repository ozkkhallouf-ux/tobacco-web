# ============================================================
# sync-approved-prices-to-ameen.ps1
# يسحب الأسعار من Supabase ويطبّقها على قاعدة بيانات الأمين
#
# نبض المزامنة (2026-10-18): كل تشغيل ينشر صفاً في price_sync_heartbeats (proposed/16) عبر
# publish-price-sync-heartbeat.ps1 — نجاحاً أو فشلاً — كي لا يتقادم آخر «ok» بصمت.
# النبض best-effort: لا يغيّر رموز الخروج ولا تنبيهات تيليغرام ولا ameen_price_sync_status.
# التوثيق: docs/ai/topics/price-sync-heartbeat.md
# ============================================================

param(
    [switch]$Apply,
    [string]$EnvFile = "$PSScriptRoot\.env",
    [string]$CsvFile = "$PSScriptRoot\..\reports\prices\tobacco-approved-prices.csv",
    [string]$LogFile = "$PSScriptRoot\logs\approved-prices-sync.log"
)

# الأمين متقاعد: لا كتابة أسعار عليه ولا نبض ولا تنبيه (tools/lib/ameen-retired.ps1). الأسعار تُكتب على الإداري.
$ameenRetiredLib = Join-Path $PSScriptRoot 'lib\ameen-retired.ps1'
if ($MyInvocation.InvocationName -ne '.' -and (Test-Path -LiteralPath $ameenRetiredLib)) {
    . $ameenRetiredLib
    if (Test-OzkAmeenRetired -ScriptName 'sync-approved-prices-to-ameen') { exit 0 }
}

$attemptStartedAt = (Get-Date).ToUniversalTime().ToString("o")
$heartbeat = @{
    AttemptStartedAt = $attemptStartedAt
    EnvFile = $EnvFile
}

function Send-PriceSyncHeartbeat([hashtable]$Fields) {
    try {
        $arguments = $heartbeat.Clone()
        foreach ($key in $Fields.Keys) { $arguments[$key] = $Fields[$key] }
        & "$PSScriptRoot\publish-price-sync-heartbeat.ps1" -Mode Attempt @arguments | ForEach-Object { Write-Host $_ }
    } catch {
        Write-Host "PRICE-SYNC-HEARTBEAT FAILED: $($_.Exception.Message)" -ForegroundColor Yellow
    }
}

# عدد الأسعار المسحوبة وبصمتها السعرية (بلا updated_at، لأنه يتغيّر مع تحديث المخزون أيضاً).
function Get-PricesSnapshot([string]$Path) {
    try {
        if (-not (Test-Path -LiteralPath $Path)) { return $null }
        $rows = @(Import-Csv -LiteralPath $Path -Encoding UTF8)
        $lines = @($rows | ForEach-Object {
            "{0}|{1}|{2}|{3}|{4}|{5}" -f $_.item_key, $_.sale_price, $_.unit1_price, $_.unit2_price, $_.unit2_factor, $_.retail_carton_usd
        } | Sort-Object)
        $sha = [Security.Cryptography.SHA256]::Create()
        try {
            $bytes = [Text.Encoding]::UTF8.GetBytes(($lines -join "`n"))
            $hash = ([BitConverter]::ToString($sha.ComputeHash($bytes)) -replace '-', '').ToLowerInvariant()
        } finally { $sha.Dispose() }
        return @{ Count = $rows.Count; Fingerprint = $hash }
    } catch { return $null }
}

# الخطوة 1: سحب الأسعار من Supabase
Write-Host "الخطوة 1: سحب الأسعار من Supabase..." -ForegroundColor Cyan
& "$PSScriptRoot\pull-approved-prices.ps1" -EnvFile $EnvFile -OutputCsv $CsvFile -LogFile $LogFile
if ($LASTEXITCODE -ne 0) {
    Write-Host "فشل سحب الأسعار!" -ForegroundColor Red
    Send-PriceSyncHeartbeat @{ Outcome = "pull_failed"; StageFailed = "pull"; Message = "pull-approved-prices exit $LASTEXITCODE" }
    exit 1
}

$snapshot = Get-PricesSnapshot $CsvFile
if ($snapshot) {
    $heartbeat.SentCount = [int]$snapshot.Count
    $heartbeat.PricesFingerprint = [string]$snapshot.Fingerprint
}

if (-not $Apply) {
    Write-Host "وضع المعاينة — لم يتم التطبيق على الأمين. استخدم -Apply للتطبيق الفعلي." -ForegroundColor Yellow
    Send-PriceSyncHeartbeat @{ Outcome = "preview_only"; StageFailed = "apply"; Message = "registered without -Apply" }
    exit 0
}

# الخطوة 1.5: كاتب واحد للأسعار (2026-12-02). الأمين يكتب فقط وهو يحمل قفل prices_write (الهجرة 35):
# الحجز يُرفض إن لم يكن الأمين الهدف، والتبديل يُرفض ما دام القفل قائماً، فلا تتداخل الدورة مع القطع.
# الدوال غير مطبَّقة بعد (legacy) ⇒ السلوك القديم. رفض أو تعذّر الحجز ⇒ لا كتابة في هذه الدورة.
$leaseToken = "ameen-price-" + [guid]::NewGuid().ToString('N')
$leaseLine = [string](@(& "$PSScriptRoot\get-prices-write-target.ps1" -EnvFile $EnvFile -Action acquire -Token $leaseToken) | Where-Object { $_ -match '^PRICES_LEASE=' } | Select-Object -Last 1)
$leaseState = if ($leaseLine -match '^PRICES_LEASE=(\w+)') { $Matches[1] } else { 'error' }
if ($leaseState -notin @('granted', 'legacy')) {
    Write-Host "تخطّي الكتابة على الأمين: قفل كتابة الأسعار غير متاح ($leaseLine)" -ForegroundColor Yellow
    Send-PriceSyncHeartbeat @{ Outcome = "preview_only"; StageFailed = "apply"; Message = "skipped: prices_write lease $leaseState" }
    exit 0
}

# الخطوة 2: تطبيق الأسعار على الأمين
Write-Host "الخطوة 2: تطبيق الأسعار على الأمين..." -ForegroundColor Cyan
# بالقفل: مهلة كتابة 120 ث، أقل بكثير من مهلة القفل (900 ث) ومن مهلة المهمة؛ القفل لا يُجدَّد، فلا تبقى
# كتابة جارية بعد انتهائه حتى لو تعلّق الأمين أو بقيت العملية يتيمة. (legacy بلا مهلة كالسابق.)
$applyDeadline = if ($leaseState -eq 'granted') { 120 } else { 0 }
$applyOutput = @(& "$PSScriptRoot\apply-approved-prices-to-ameen.ps1" -CsvFile $CsvFile -EnvFile $EnvFile -LogFile $LogFile -DeadlineSeconds $applyDeadline)
$applyExitCode = $LASTEXITCODE
# الكتابة انتهت (نجحت أو فشلت): يُحرَّر القفل فوراً كي لا يحجب التبديل. فشل التحرير لا يغيّر النتيجة؛
# القفل ينتهي وحده بعد مهلته، وحجز الأمين التالي يحلّ محله.
if ($leaseState -eq 'granted') {
    $releaseLine = [string](@(& "$PSScriptRoot\get-prices-write-target.ps1" -EnvFile $EnvFile -Action release -Token $leaseToken) | Where-Object { $_ -match '^PRICES_LEASE=' } | Select-Object -Last 1)
    if ($releaseLine -ne 'PRICES_LEASE=released') { Write-Host "تنبيه: لم يُحرَّر قفل الأسعار ($releaseLine)؛ ينتهي وحده بعد مهلته." -ForegroundColor Yellow }
}
$applyOutput | ForEach-Object { Write-Output $_ }
$applyResult = [regex]::Match(($applyOutput -join "`n"), 'PRICE_APPLY jumla=(\d+) retail=(\d+) skipped=(\d+) notfound=(\d+) conflict=(\d+)')
if ($applyResult.Success) {
    $heartbeat.AmeenContact = $true
    $heartbeat.AppliedWholesale = [int]$applyResult.Groups[1].Value
    $heartbeat.AppliedRetail = [int]$applyResult.Groups[2].Value
    $heartbeat.Skipped = [int]$applyResult.Groups[3].Value
    $heartbeat.NotInAmeen = [int]$applyResult.Groups[4].Value
    $heartbeat.ConflictCount = [int]$applyResult.Groups[5].Value
}
if ($applyExitCode -ne 0) {
    Write-Host "فشل تطبيق الأسعار على الأمين!" -ForegroundColor Red
    # نميّز تعذّر الاتصال بالأمين عن فشل التطبيق نفسه من آخر سطر AMEEN ERROR في السجل.
    $ameenError = ""
    try {
        if (Test-Path -LiteralPath $LogFile) {
            $ameenError = [string](Get-Content -LiteralPath $LogFile -Tail 20 -Encoding UTF8 | Where-Object { $_ -match 'AMEEN ERROR' } | Select-Object -Last 1)
        }
    } catch { }
    $unreachable = $ameenError -match '(?i)network-related|instance-specific|could not open a connection|login failed|server was not found|timeout expired|actively refused|transport-level'
    $failure = if ($unreachable) { "ameen_unreachable" } else { "apply_failed" }
    $stage = if ($unreachable) { "connect" } else { "apply" }
    Send-PriceSyncHeartbeat @{ Outcome = $failure; StageFailed = $stage; Message = ($ameenError -replace '^\[[^\]]*\]\s*', '') }
    # إشعار تيليغرام عند الفشل (مرة كل ساعة كحد أقصى لنفس العطل)
    try {
        & "$PSScriptRoot\send-telegram-notification.ps1" `
            -Message "🚨 فشل تطبيق الأسعار على قاعدة الأمين (sync-approved-prices-to-ameen)" `
            -EventType "sync_failure" -DedupeKey "winfail:apply-to-ameen" -DedupeMinutes 60 `
            -EnvFile $EnvFile
    } catch { }
    exit 1
}

Write-Host "تمت المزامنة الكاملة بنجاح ✓" -ForegroundColor Green

# فحص مستقل بعد الكتابة، ثم نشر النتيجة للبوت. لا نكتفي بعدّ الصفوف التي حاولنا تحديثها.
$verificationFile = [IO.Path]::GetTempFileName()
& "$PSScriptRoot\verify-prices.ps1" -ResultFile $verificationFile *> $null
$verification = if (Test-Path $verificationFile) { [IO.File]::ReadAllText($verificationFile, [Text.Encoding]::ASCII) } else { "" }
Remove-Item -LiteralPath $verificationFile -Force -ErrorAction SilentlyContinue
$machineResult = [regex]::Match($verification, 'PRICE_VERIFY wholesale=(\d+) retail=(\d+) mismatches=(\d+) missing=(\d+)')
if ($machineResult.Success) {
    $wholesaleMatched = [int]$machineResult.Groups[1].Value
    $retailMatched = [int]$machineResult.Groups[2].Value
    $mismatchCount = [int]$machineResult.Groups[3].Value
    $missingCount = [int]$machineResult.Groups[4].Value
    $status = if (($mismatchCount + $missingCount) -eq 0) { "ok" } else { "mismatch" }
    $heartbeat.AmeenContact = $true   # الفحص قرأ القائمتين من الأمين فعلاً
    $heartbeat.WholesaleMatched = $wholesaleMatched
    $heartbeat.RetailMatched = $retailMatched
    $heartbeat.Mismatches = $mismatchCount
    $heartbeat.Missing = $missingCount
    $partial = ([int]$heartbeat['ConflictCount'] -gt 0) -or ([int]$heartbeat['NotInAmeen'] -gt 0)
    # تطبيق بلا سطر PRICE_APPLY مقروء لا يُعدّ وصولاً مثبتاً للأسعار.
    $heartbeatOutcome = if ($status -ne "ok") { "verify_mismatch" } elseif (-not $applyResult.Success) { "apply_failed" } elseif ($partial) { "applied_with_conflicts" } else { "applied" }
    Send-PriceSyncHeartbeat @{ Outcome = $heartbeatOutcome }
    & "$PSScriptRoot\publish-price-sync-status.ps1" -Status $status `
        -WholesaleMatched $wholesaleMatched -RetailMatched $retailMatched `
        -MismatchCount $mismatchCount -MissingCount $missingCount
    if ($status -ne "ok") {
        & "$PSScriptRoot\send-telegram-notification.ps1" `
            -Message "⚠️ مزامنة الأسعار ليست مكتملة`nفروقات: $mismatchCount — مواد ناقصة: $missingCount" `
            -EventType "price_sync_mismatch" -DedupeKey "price-sync:mismatch" -DedupeMinutes 30 -EnvFile $EnvFile
        exit 2
    }
} else {
    Send-PriceSyncHeartbeat @{ Outcome = "verify_failed"; StageFailed = "verify"; Message = "PRICE_VERIFY line not found" }
    & "$PSScriptRoot\publish-price-sync-status.ps1" -Status "error" -Message "تعذر تحليل نتيجة فحص الأسعار"
    & "$PSScriptRoot\send-telegram-notification.ps1" `
        -Message "🚨 تعذر التحقق من مزامنة الأسعار مع الأمين" `
        -EventType "price_sync_failure" -DedupeKey "price-sync:verify-failed" -DedupeMinutes 60 -EnvFile $EnvFile
    exit 3
}
