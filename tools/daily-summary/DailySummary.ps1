#Requires -Version 5.1
# ============================================================
#  OZK Daily Summary — الملخص اليومي لحركة المركز (نسخة المستودع، 2026-12-17)
#
#  طلب المالك 2026-12-17: الملخص لا يُطبع على أي طابعة أبداً (حتى عند فشل الإرسال)، ويصل PDF إلى
#  محادثته الخاصة وحدها على بوت تيليغرام الساعة 10 مساءً، باسم «الملخص اليومي - التاريخ.pdf»، بنفس
#  التصميم والمحتوى، من بيانات الإداري (الأمين مجمّد منذ 10/12 فكان التقرير يخرج أصفاراً).
#
#  المراحل (قراءة فقط، لا كتابة على الإداري ولا على الأمين):
#    1. لقطة إداري واحدة: tools/edari-read/edari-snapshot.ps1 -Profile full (استعلامات SELECT).
#    2. الجداول التسعة نفسها: node accounting-provider/workers/edari-daily-summary.js (JSON).
#    3. الرسم بنفس قالب التقرير الأصلي (OzkReport.ps1 بلا أي دالة طباعة) ⇒ PDF، مع رفض أي صفحة فارغة.
#    4. الإرسال: node accounting-provider/workers/edari-daily-summary-send.js ⇒ دالة الأرشفة /report-pdf،
#       التي تحمل توكن البوت وتختار محادثة المالك وحدها، وتحجز (التقرير، التاريخ) فلا يصل مرتين.
#
#  إعادة المحاولة: داخل التشغيل (العامل يعيد 3 مرات للأعطال الآمنة)، وعبر الأيام: يوم فشل إرساله
#  (status=failed) يُعاد إنتاجه وإرساله في التشغيل التالي ضمن -CatchUpDays. نتيجة مجهولة (ربما وصل)
#  لا تُعاد آلياً أبداً، وتنبيه نصي للمالك. حالة كل يوم في "$StateDir\state\<التاريخ>.json".
#
#  الخصوصية: كل الملفات في مجلد LOCALAPPDATA للمستخدم المشغّل (لا سطح المكتب)، وتُحذف اللقطة والـPDF
#  بعد كل تشغيل. -NoSend للاختبار: يُبقي الـPDF في "$StateDir\preview" ولا يرسل شيئاً.
# ============================================================
param(
  [string]$Date = "",          # yyyy-MM-dd — افتراضياً اليوم
  [switch]$NoSend,             # اختبار: PDF محلي فقط، بلا إرسال
  [switch]$NoTelegram,         # لا تنبيه نصي عند الفشل
  [switch]$Force,              # اعمل حتى لو كان اليوم جمعة
  [string]$StateDir = (Join-Path $env:LOCALAPPDATA 'OZK\DailySummary'),
  [string]$Alias = '',
  [string]$NodeExe = 'node.exe',
  [string]$ExpectedHost = 'OZK2026',
  [int]$CatchUpDays = 3
)
$ErrorActionPreference = 'Stop'

# ---------- إعدادات ----------
$RepoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$Chrome   = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
$LogoPath = Join-Path $RepoRoot 'public\icons\ozk-logo-2026-lockup.png'   # الشعار الرسمي 2026 (كالفواتير)
$AlertSender   = Join-Path $RepoRoot 'tools\send-telegram-notification.ps1'
$Snapshot = Join-Path $RepoRoot 'tools\edari-read\edari-snapshot.ps1'
$Builder  = Join-Path $RepoRoot 'accounting-provider\workers\edari-daily-summary.js'
$SendJs   = Join-Path $RepoRoot 'accounting-provider\workers\edari-daily-summary-send.js'
$CoverDays   = 10      # حد أيام التغطية لاعتبار الصنف يحتاج شراء
$CriticalDays= 4       # أقل من هذا يُعلَّم بالأحمر
$OverdueDays = 30      # حد تأخر الزبون عن الدفع
$MinRev30    = 200     # أقل مبيع خلال 30 يوماً ليُعتبر الصنف مهماً
$Consignment = 'مالبورو غولد كرتون'   # بضاعة أمانة — تُستثنى من الشراء
$SourceName  = 'برنامج الإداري'

if ($ExpectedHost -and ($env:COMPUTERNAME -ne $ExpectedHost)) { throw ('daily summary: wrong host ' + $env:COMPUTERNAME) }
# Company year: the active one of fiscal-years.json; an alias of another year is refused.
. (Join-Path $PSScriptRoot '..\edari-read\edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'daily summary: invalid alias' }
New-Item -ItemType Directory -Force -Path $StateDir | Out-Null
$StateFiles = Join-Path $StateDir 'state'
New-Item -ItemType Directory -Force -Path $StateFiles | Out-Null
$LogPath = Join-Path $StateDir 'daily-summary.log'

# المكتبة المشتركة للتنسيق والتصفيح والتحويل (بلا طباعة)
. (Join-Path $PSScriptRoot 'OzkReport.ps1')
function Log($m){
  $line = "{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $m
  Add-Content -Path $LogPath -Value $line -Encoding utf8
  Write-Host $line
}
function Invoke-Node([string[]]$NodeArgs) {
  # تحت 5.1 يصير stderr مع 2>&1 خطأً منهياً حين ErrorActionPreference=Stop؛ رمز الخروج هو الحكم.
  $ErrorActionPreference = 'Continue'
  $global:LASTEXITCODE = 0
  $out = @(& $NodeExe @NodeArgs 2>&1 | ForEach-Object { [string]$_ })
  return @{ Code = $LASTEXITCODE; Last = [string]($out | Select-Object -Last 1) }
}
function Read-State([string]$day){
  $p = Join-Path $StateFiles "$day.json"
  if(Test-Path -LiteralPath $p){ return ([IO.File]::ReadAllText($p, [Text.Encoding]::UTF8) | ConvertFrom-Json) }
  return $null
}
function Write-State([string]$day, [hashtable]$h){
  $h.date = $day; $h.at = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  [IO.File]::WriteAllText((Join-Path $StateFiles "$day.json"), ([pscustomobject]$h | ConvertTo-Json -Compress), (New-Object Text.UTF8Encoding $false))
}
function Send-Alert([string]$text, [string]$key){
  if($NoTelegram -or -not (Test-Path $AlertSender)){ return }
  try { & $AlertSender -Message $text -EventType 'daily_summary' -DedupeKey $key -DedupeMinutes 720 | Out-Null } catch { Log "تحذير — فشل التنبيه النصي: $($_.Exception.Message)" }
}

# ---------- تشغيل واحد في كل مرة ----------
try {
  $script:runLock = [IO.File]::Open((Join-Path $StateDir 'runner.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
} catch {
  Log 'تشغيل سابق ما زال يعمل — تخطٍّ.'
  exit 0
}

$Work = Join-Path $StateDir ('work-' + [guid]::NewGuid().ToString('N'))
$exitCode = 0
$DStr = $null
$todo = @()
try {

# ---------- الأيام المطلوبة ----------
$DayAr = @{ Sunday='الأحد'; Monday='الاثنين'; Tuesday='الثلاثاء'; Wednesday='الأربعاء'; Thursday='الخميس'; Friday='الجمعة'; Saturday='السبت' }
$days = New-Object System.Collections.ArrayList
if ([string]::IsNullOrWhiteSpace($Date)) {
  $today = (Get-Date).Date
  # أيام سابقة فشل إرسالها (لا المجهولة ولا المرسلة)
  for($k = $CatchUpDays; $k -ge 1; $k--){
    $d = $today.AddDays(-$k); $st = Read-State $d.ToString('yyyy-MM-dd')
    if($st -and [string]$st.status -eq 'failed'){ [void]$days.Add($d) }
  }
  if ($today.DayOfWeek -eq 'Friday' -and -not $Force) { Log "الجمعة $($today.ToString('yyyy-MM-dd')) — المركز مغلق، لا تقرير." }
  else { [void]$days.Add($today) }
} else {
  [void]$days.Add([datetime]::ParseExact($Date,'yyyy-MM-dd',$null))
}
$todo = @()
foreach($d in $days){
  $st = Read-State $d.ToString('yyyy-MM-dd')
  if(-not $NoSend -and $st -and @('sent','duplicate','unknown') -contains [string]$st.status){
    Log "$($d.ToString('yyyy-MM-dd')): الحالة $($st.status) — لا إرسال ثانٍ."
    continue
  }
  $todo += $d
}
if($todo.Count -eq 0){ exit 0 }

foreach($f in @($Snapshot, $Builder, $SendJs)){ if(-not (Test-Path -LiteralPath $f)){ throw "ملف مفقود: $f" } }
New-Item -ItemType Directory -Force -Path $Work | Out-Null

# ---------- الخط الرسمي Cairo مضمّناً (من ملفات المستودع) ----------
$fontCssPath = Join-Path $Work 'font.css'
$fc = Invoke-Node @($Builder, '--font-css', $fontCssPath)
if($fc.Code -ne 0 -or -not (Test-Path -LiteralPath $fontCssPath)){ throw "تعذّر تجهيز الخط الرسمي: $($fc.Last)" }
$FontCss = [IO.File]::ReadAllText($fontCssPath, [Text.Encoding]::UTF8)

# ---------- لقطة الإداري (قراءة فقط) ----------
$snapOut = @(& $Snapshot -Alias $Alias -Profile full -OutRoot (Join-Path $Work 'snap'))
$snapDir = [string]($snapOut | Select-Object -Last 1)
if (-not $snapDir -or -not (Test-Path -LiteralPath (Join-Path $snapDir 'manifest.json'))) { throw 'لقطة الإداري لم تُنتج manifest' }
Log "لقطة الإداري جاهزة"

foreach($D in $todo){
$DStr  = $D.ToString('yyyy-MM-dd')
$DDisp = $D.ToString('dd/MM/yyyy')
$DayName = $DayAr[$D.DayOfWeek.ToString()]
Log "=== بدء الملخص اليومي $DStr ($DayName) ==="

# ---------- الجداول من الإداري ----------
$jsonPath = Join-Path $Work "summary-$DStr.json"
$b = Invoke-Node @($Builder, '--snapshot', $snapDir, '--date', $DStr, '--out', $jsonPath)
if($b.Code -ne 0 -or -not (Test-Path -LiteralPath $jsonPath)){ throw "فشل بناء جداول $DStr من الإداري: $($b.Last)" }
$data = [IO.File]::ReadAllText($jsonPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
if([string]$data.schema -ne 'ozk.edari-daily-summary.v1' -or [string]$data.date -ne $DStr){ throw "ناتج غير متوقع لـ$DStr" }
function T($arr){ [pscustomobject]@{ Rows = @($arr | Where-Object { $null -ne $_ }) } }
$tSalesUnit = T $data.tables.salesUnit
$tSplit     = T $data.tables.split
$tBills     = T $data.tables.bills
$tPay       = T $data.tables.pay
$tBox       = T $data.tables.box
$tRestock   = T $data.tables.restock
$tOver      = T $data.tables.over
$tRet       = T $data.tables.ret
$tExp       = T $data.tables.exp
$chk = $data.check
Log ("مطابقة الربح المعتمد: فرق {0} | أسطر بلا كلفة {1} | فواتير غير مرحّلة اليوم {2}" -f $chk.diff, $chk.missingCostLines, $chk.unpostedBillsToday)

# ---------- تجميع الأرقام ----------
function S2([object]$v){ if($v -eq $null -or $v -eq [DBNull]::Value){0.0}else{[double]$v} }
$revToday = 0.0; $profToday = 0.0
foreach($r in $tSalesUnit.Rows){ $revToday += (S2 $r.rev); $profToday += (S2 $r.prof) }
$payToday = 0.0
foreach($r in $tPay.Rows){ $payToday += (S2 $r.amt) }
$billNums = @{}
foreach($r in $tBills.Rows){ $billNums["$($r.btyp)|$($r.bnum)"] = 1 }
$billCount = $billNums.Count
# المرتجعات تُحسم من مجمل الربح
$retRev = 0.0; $retProf = 0.0; $retLines = 0
if($tRet.Rows.Count -gt 0){
  $retRev  = (S2 $tRet.Rows[0].rev)
  $retProf = (S2 $tRet.Rows[0].prof)
  $retLines = [int]$tRet.Rows[0].n
}
$profSales = $profToday                 # ربح المبيعات قبل حسم المرتجعات
$profToday = $profSales - $retProf      # مجمل الربح بعد المرتجعات
$marginPct = if($revToday -ne 0){ $profToday / $revToday } else { 0 }

# تصنيف المصاريف: تشغيلية / شخصية / غير تشغيلية (رموز دليل الإداري)
# صافي الربح = صافي الربح التجاري في الإداري (قرار المالك 2026-12-17): كل المصاريف تُحسم، ومنها الشخصية
# (مصاريف ابو زياد 4123) والضرائب (4112). التصنيف يبقى للعرض في عمود «الطبيعة» فقط.
$PersonalAcc    = @('4123')                      # مصاريف ابو زياد (الأمين 403)
$NonOperAcc     = @('4112')                      # الضرائب (الأمين 424)
$expOper = 0.0; $expPersonal = 0.0; $expOther = 0.0
foreach($r in $tExp.Rows){
  $num = [string]$r.Number; $amt = (S2 $r.amt)
  if($PersonalAcc -contains $num){ $expPersonal += $amt }
  elseif($NonOperAcc -contains $num){ $expOther += $amt }
  else { $expOper += $amt }
}
$expAll    = $expOper + $expPersonal + $expOther
$netProfit = $profToday - $expAll           # يطابق net_profit في ربح الإداري اليومي (check.diff)

# أزواج الكمية بالوحدة الثانية
$qtyPairs = @()
foreach($r in $tSalesUnit.Rows){
  $q = [double]$r.q2
  if($q -ne 0){ $qtyPairs += [pscustomobject]@{ Q = $q; U = [string]$r.u2 } }
}

# فواتير مجمّعة
$billRows = @{}
foreach($r in $tBills.Rows){
  $key = "$($r.btyp)|$($r.bnum)"
  if(-not $billRows.ContainsKey($key)){
    $billRows[$key] = [pscustomobject]@{ Num=$r.bnum; Typ=$r.btyp; Cust=$r.cust; Units=@(); Val=0.0; Prof=0.0; Lines=0 }
  }
  $bb = $billRows[$key]
  $bb.Units += [pscustomobject]@{ Q = [double]$r.q2; U = [string]$r.u2 }
  $bb.Val   += (S2 $r.val)
  $bb.Prof  += (S2 $r.prof)
  $bb.Lines += [int]$r.lines
}
$billList = @($billRows.Values | Sort-Object -Property Val -Descending)

# ---------- بناء HTML ----------
function E([string]$s){ if($null -eq $s){''} else { $s -replace '&','&amp;' -replace '<','&lt;' -replace '>','&gt;' } }
function N0($v){ '{0:N0}' -f [double]$v }
function N1($v){ '{0:N1}' -f [double]$v }
function N2($v){ '{0:N2}' -f [double]$v }
function SgnCls($v){ if([double]$v -gt 0){'pos'} elseif([double]$v -lt 0){'neg'} else{''} }

# ترتيب ثابت للوحدات كي لا يتغيّر تسلسل القراءة من يوم لآخر
$UnitOrder = @{ 'كرتونة'=1; 'شرحة'=2; 'طرد'=3; 'دزينة'=4; 'سطل'=5; 'كروز'=6; 'علبة'=7 }
function UOrd([string]$u){ if($UnitOrder.ContainsKey($u)){ $UnitOrder[$u] } else { 9 } }
function SortPairs($pairs){ $pairs | Sort-Object @{Expression={ UOrd $_.U }}, @{Expression={ -[double]$_.Q }} }

# كل زوج (رقم + وحدة) داخل خانة مستقلة بعزل ثنائي الاتجاه — يمنع التصاق الرقم بالوحدة المجاورة
function QChip($q, $u){ '<bdi class="qp"><b>' + (N1 $q) + '</b> ' + (E $u) + '</bdi>' }
function QChips($pairs){
  $out = ''
  foreach($p in (SortPairs $pairs)){ $out += (QChip $p.Q $p.U) }
  if($out -eq ''){ '<span class="muted">&mdash;</span>' } else { $out }
}
# نص عادي لوصف تيليغرام: الوحدات على سطر واحد
function QLine($pairs){
  $ls = @()
  foreach($p in (SortPairs $pairs)){ $ls += ('{0:N1} {1}' -f $p.Q, $p.U) }
  if($ls.Count){ $ls -join ' · ' } else { 'لا مبيع اليوم' }
}

$qtyChips = QChips $qtyPairs

# --- نموذج تقدير الارتفاعات (بكسل) ---
$H_H2 = $OzkH.H2; $H_THEAD = $OzkH.THead; $H_TROW = $OzkH.TRow; $H_NOTE = $OzkH.Note; $H_EMPTY = $OzkH.Empty
$PAGE_BUDGET = $OzkH.PageBudget

$sections = New-Object System.Collections.ArrayList
function AddSec([string]$key, [int]$h, [string]$html){ [void]$sections.Add([pscustomobject]@{ Key=$key; H=$h; Html=$html }) }

# ===== 1) المبيعات حسب الوحدة =====
$sb1 = New-Object System.Text.StringBuilder
[void]$sb1.Append('<h2>المبيعات حسب الوحدة الثانية</h2>')
$h1 = $H_H2
if($tSalesUnit.Rows.Count -eq 0){
  [void]$sb1.Append('<div class="empty">لا مبيعات مسجّلة اليوم.</div>'); $h1 += $H_EMPTY
} else {
  [void]$sb1.Append('<table><tr><th>الوحدة</th><th>الكمية</th><th>الإيراد $</th><th>الربح $</th><th>الهامش</th></tr>')
  foreach($r in $tSalesUnit.Rows){
    $m = if((S2 $r.rev) -ne 0){ (S2 $r.prof)/(S2 $r.rev) } else { 0 }
    [void]$sb1.Append(('<tr><td class="u2">{0}</td><td class="num">{1}</td><td class="num">{2}</td><td class="num {4}">{3}</td><td class="num">{5}</td></tr>' -f (E $r.u2), (N1 $r.q2), (N0 $r.rev), (N0 $r.prof), (SgnCls $r.prof), ('{0:P2}' -f $m)))
  }
  $mSales = if($revToday -ne 0){ $profSales / $revToday } else { 0 }
  [void]$sb1.Append(('<tr class="tot"><td>الإجمالي</td><td class="num">&mdash;</td><td class="num">{0}</td><td class="num">{1}</td><td class="num">{2}</td></tr>' -f (N0 $revToday), (N0 $profSales), ('{0:P2}' -f $mSales)))
  [void]$sb1.Append('</table>')
  $h1 += $H_THEAD + ($tSalesUnit.Rows.Count + 1) * $H_TROW
  if($tSplit.Rows.Count -gt 0){
    $parts = @()
    foreach($r in $tSplit.Rows){ $parts += ('{0}: {1} $ (ربح {2} $)' -f (E $r.k), (N0 $r.rev), (N0 $r.prof)) }
    [void]$sb1.Append('<div class="note">' + ($parts -join ' &middot; ') + '</div>')
    $h1 += $H_NOTE
  }
}
AddSec 'sales' $h1 $sb1.ToString()

# ===== 1ب) المصاريف وصافي الربح =====
$sbE = New-Object System.Text.StringBuilder
[void]$sbE.Append('<h2>مصاريف اليوم وصافي الربح</h2>')
$hE = $H_H2
if($tExp.Rows.Count -eq 0){
  [void]$sbE.Append('<div class="empty">لا مصاريف مسجّلة اليوم — صافي الربح يساوي مجمل الربح.</div>')
  $hE += $H_EMPTY
} else {
  [void]$sbE.Append('<table><tr><th>البند</th><th>المبلغ $</th><th>الطبيعة</th><th>البيان</th></tr>')
  $ec = 0
  foreach($r in $tExp.Rows){
    if($ec -ge 8){ break }
    $num = [string]$r.Number
    $kind = if($PersonalAcc -contains $num){'شخصية'} elseif($NonOperAcc -contains $num){'غير تشغيلية'} else {'تشغيلية'}
    $kcl  = if($kind -eq 'تشغيلية'){''} else {'muted'}
    $nt = if([int]$r.n -gt 1){ '{0} قيود' -f [int]$r.n } else { [string]$r.note }
    if($nt.Length -gt 42){ $nt = $nt.Substring(0,42) + '…' }
    [void]$sbE.Append(('<tr><td class="r">{0}</td><td class="num {4}">{1}</td><td class="{5}">{2}</td><td class="r">{3}</td></tr>' -f (E $r.Name), (N0 $r.amt), $kind, (E $nt), (SgnCls $r.amt), $kcl))
    $ec++
  }
  [void]$sbE.Append('</table>')
  $hE += $H_THEAD + $ec * $H_TROW
}
# جدول النتيجة
[void]$sbE.Append('<table style="margin-top:6px"><tr><th>البيان</th><th>المبلغ $</th></tr>')
[void]$sbE.Append(('<tr><td class="r">ربح المبيعات</td><td class="num pos">{0}</td></tr>' -f (N2 $profSales)))
[void]$sbE.Append(('<tr><td class="r">ناقص: ربح المرتجعات ({1} سطر بقيمة {2} $)</td><td class="num neg">{0}</td></tr>' -f (N2 (-$retProf)), $retLines, (N0 $retRev)))
[void]$sbE.Append(('<tr><td class="r"><b>مجمل الربح بعد المرتجعات</b></td><td class="num pos">{0}</td></tr>' -f (N2 $profToday)))
[void]$sbE.Append(('<tr><td class="r">ناقص: المصاريف (كل بنود الإداري)</td><td class="num neg">{0}</td></tr>' -f (N2 (-$expAll))))
[void]$sbE.Append(('<tr class="tot"><td>صافي ربح اليوم</td><td class="num {1}">{0}</td></tr>' -f (N2 $netProfit), (SgnCls $netProfit)))
[void]$sbE.Append('</table>')
$hE += $H_THEAD + 5 * $H_TROW + 8
$extras = @()
if($expPersonal -ne 0 -or $expOther -ne 0){ $extras += ('منها: تشغيلية ' + (N2 $expOper) + ' $' + $(if($expPersonal -ne 0){' · شخصية (مصاريف ابو زياد) ' + (N2 $expPersonal) + ' $'}else{''}) + $(if($expOther -ne 0){' · الضرائب ' + (N2 $expOther) + ' $'}else{''})) }
$extras += ('صافي الربح = صافي الربح التجاري في الإداري (ربح الإداري المعتمد لليوم: ' + (N2 $chk.officialNetProfit) + ' $)')
if($tExp.Rows.Count -gt 8){ $extras += ('معروض 8 بنود من أصل ' + $tExp.Rows.Count) }
if($extras.Count){
  [void]$sbE.Append('<div class="note">' + ($extras -join ' &middot; ') + '</div>')
  $hE += $H_NOTE
}
AddSec 'exp' $hE $sbE.ToString()

# ===== 2) الفواتير =====
$MAXBILL = 12
$sb2 = New-Object System.Text.StringBuilder
[void]$sb2.Append('<h2>فواتير اليوم وأصحابها</h2>')
$h2h = $H_H2
if($billList.Count -eq 0){
  [void]$sb2.Append('<div class="empty">لا فواتير مسجّلة اليوم.</div>'); $h2h += $H_EMPTY
} else {
  [void]$sb2.Append('<table><tr><th>الرقم</th><th>النوع</th><th>الزبون</th><th>الكمية</th><th>القيمة $</th><th>الربح $</th></tr>')
  $shown = 0
  foreach($bl in $billList){
    if($shown -ge $MAXBILL){ break }
    [void]$sb2.Append(('<tr><td class="num">{0}</td><td>{1}</td><td class="r">{2}</td><td class="num">{3}</td><td class="num">{4}</td><td class="num {6}">{5}</td></tr>' -f $bl.Num, (E $bl.Typ), (E $bl.Cust), (QChips $bl.Units), (N0 $bl.Val), (N0 $bl.Prof), (SgnCls $bl.Prof)))
    $shown++
  }
  [void]$sb2.Append('</table>')
  $h2h += $H_THEAD + $shown * $H_TROW
  if($billList.Count -gt $MAXBILL){
    [void]$sb2.Append('<div class="note">معروض ' + $shown + ' فاتورة من أصل ' + $billList.Count + ' — الأكبر قيمةً أولاً.</div>')
    $h2h += $H_NOTE
  }
}
AddSec 'bills' $h2h $sb2.ToString()

# ===== 3) الدفعات =====
$MAXPAY = 8
$sb3 = New-Object System.Text.StringBuilder
[void]$sb3.Append('<h2>الدفعات المستلمة اليوم</h2>')
$h3 = $H_H2
if($tPay.Rows.Count -eq 0){
  [void]$sb3.Append('<div class="empty">لا دفعات مستلمة اليوم.</div>'); $h3 += $H_EMPTY
} else {
  [void]$sb3.Append('<table><tr><th>الجهة</th><th>المبلغ $</th><th>الصندوق</th><th>البيان</th></tr>')
  $i = 0
  foreach($r in $tPay.Rows){
    if($i -ge $MAXPAY){ break }
    $note = [string]$r.note
    if($note.Length -gt 44){ $note = $note.Substring(0,44) + '…' }
    [void]$sb3.Append(('<tr><td class="r">{0}</td><td class="num pos">{1}</td><td>{2}</td><td class="r">{3}</td></tr>' -f (E $r.party), (N0 $r.amt), (E $r.box), (E $note)))
    $i++
  }
  [void]$sb3.Append(('<tr class="tot"><td>إجمالي المقبوضات</td><td class="num">{0}</td><td colspan="2">{1} دفعة</td></tr>' -f (N0 $payToday), $tPay.Rows.Count))
  [void]$sb3.Append('</table>')
  $h3 += $H_THEAD + ($i + 1) * $H_TROW
}
AddSec 'pay' $h3 $sb3.ToString()

# ===== 4) الصناديق =====
if($tBox.Rows.Count -gt 0){
  $sb4 = New-Object System.Text.StringBuilder
  [void]$sb4.Append('<h2>حركة الصناديق</h2><table><tr><th>الصندوق</th><th>وارد $</th><th>صادر $</th><th>الصافي $</th></tr>')
  foreach($r in $tBox.Rows){
    [void]$sb4.Append(('<tr><td class="r">{0}</td><td class="num">{1}</td><td class="num">{2}</td><td class="num {4}">{3}</td></tr>' -f (E $r.box), (N0 $r.dr), (N0 $r.cr), (N0 $r.net), (SgnCls $r.net)))
  }
  [void]$sb4.Append('</table>')
  AddSec 'box' ($H_H2 + $H_THEAD + $tBox.Rows.Count * $H_TROW) $sb4.ToString()
}

# ===== 5) أصناف يجب شراؤها =====
$sb5 = New-Object System.Text.StringBuilder
[void]$sb5.Append('<h2>أصناف يجب شراؤها</h2>')
$h5 = $H_H2
if($tRestock.Rows.Count -eq 0){
  [void]$sb5.Append('<div class="empty">لا صنف تحت حد التغطية — المخزون يكفي أكثر من ' + $CoverDays + ' أيام لكل الأصناف المتحركة.</div>')
  $h5 += $H_EMPTY
} else {
  [void]$sb5.Append('<table><tr><th>الصنف</th><th>الوحدة</th><th>الرصيد</th><th>مبيع يومي</th><th>أيام التغطية</th><th>مبيع 30 يوم $</th></tr>')
  foreach($r in $tRestock.Rows){
    $cov = [double]$r.cover
    $oos = ([int]$r.out_of_stock -eq 1)
    $crit = ($oos -or $cov -lt $CriticalDays)
    $cls = if($crit){' class="crit"'} else {''}
    $ccl = if($crit){'neg'} else {''}
    $covTxt = if($oos){'نفد'} else { (N1 $cov) }
    [void]$sb5.Append(('<tr{6}><td class="r">{0}</td><td class="u2">{1}</td><td class="num">{2}</td><td class="num">{3}</td><td class="{7}">{4}</td><td class="num">{5}</td></tr>' -f (E $r.item), (E $r.u2), (N1 $r.bal2), (N2 $r.daily2), $covTxt, (N0 $r.rev30), $cls, $ccl))
  }
  [void]$sb5.Append('</table>')
  [void]$sb5.Append('<div class="note">مرتّبة حسب أهمية الصنف (مبيع آخر 30 يوماً). أيام التغطية = الرصيد ÷ متوسط المبيع اليومي. «نفد» = الرصيد صفر أو سالب. معروضة الأصناف التي مبيعها خلال 30 يوماً يتجاوز ' + $MinRev30 + ' $ وتغطيتها أقل من ' + $CoverDays + ' أيام. «' + $Consignment + '» مستثنى لأنه بضاعة أمانة، ورصيد مستودع الأمانة خارج الحساب.</div>')
  $h5 += $H_THEAD + $tRestock.Rows.Count * $H_TROW + ($H_NOTE + 14)
}
AddSec 'restock' $h5 $sb5.ToString()

# ===== 6) الزبائن المتأخرون =====
$MAXOVER = 10
$overTot = 0.0
foreach($r in $tOver.Rows){ $overTot += (S2 $r.bal) }
$sb6 = New-Object System.Text.StringBuilder
[void]$sb6.Append('<h2>زبائن متأخرون عن الدفع</h2>')
$h6 = $H_H2
if($tOver.Rows.Count -eq 0){
  [void]$sb6.Append('<div class="empty">لا زبون تجاوز ' + $OverdueDays + ' يوماً بلا دفعة.</div>'); $h6 += $H_EMPTY
} else {
  [void]$sb6.Append('<table><tr><th>الزبون</th><th>الرصيد $</th><th>آخر دفعة</th><th>الأيام</th></tr>')
  $i = 0
  foreach($r in $tOver.Rows){
    if($i -ge $MAXOVER){ break }
    $dys = [int]$r.days
    $dtxt = if($dys -ge 999){'—'} else { '{0:N0}' -f $dys }
    [void]$sb6.Append(('<tr><td class="r">{0}</td><td class="num">{1}</td><td class="num">{2}</td><td class="num neg">{3}</td></tr>' -f (E $r.Name), (N0 $r.bal), (E $r.lastpay), $dtxt))
    $i++
  }
  [void]$sb6.Append(('<tr class="tot"><td>الإجمالي المتأخر</td><td class="num">{0}</td><td colspan="2">{1} زبون</td></tr>' -f (N0 $overTot), $tOver.Rows.Count))
  [void]$sb6.Append('</table>')
  $h6 += $H_THEAD + ($i + 1) * $H_TROW
}
AddSec 'overdue' $h6 $sb6.ToString()

# ---------- تنبيهات جودة البيانات (لا تمنع الإرسال، تُعرض بوضوح) ----------
$warns = @()
if([int]$chk.unpostedBillsToday -gt 0){ $warns += ('{0} فاتورة اليوم غير مرحّلة — خارج الأرقام حتى ترحيلها' -f [int]$chk.unpostedBillsToday) }
if([int]$chk.missingCostLines -gt 0){ $warns += ('{0} سطر بيع بلا كلفة — الربح قد يكون أعلى من الحقيقي' -f [int]$chk.missingCostLines) }
if([Math]::Abs([double]$chk.diff) -gt 0.05){ $warns += ('صافي الربح هنا يختلف عن صافي الربح التجاري في الإداري بـ{0} $ — راجع قبل الاعتماد' -f (N2 $chk.diff)) }
$warnHtml = ''
if($warns.Count){ $warnHtml = '<div class="box warn"><b>تنبيه:</b> ' + (($warns | ForEach-Object { E $_ }) -join ' &middot; ') + '</div>' }

# ---------- توزيع الأقسام على صفحات ----------
$intro = @"
<h1>الملخص اليومي — حركة المركز</h1>
<div class="sub">$DayName $DDisp &middot; الكميات بالوحدة الثانية (كرتونة / شرحة / طرد) &middot; القيم بالدولار</div>
<div class="kpis">
<div class="kpi"><span class="v">$(N0 $revToday)</span><span class="l">مبيعات اليوم `$</span></div>
<div class="kpi"><span class="v">$(N0 $profToday)</span><span class="l">مجمل الربح `$ (بعد المرتجعات)</span></div>
<div class="kpi"><span class="v">$(N0 $expAll)</span><span class="l">المصاريف `$</span></div>
<div class="kpi kpi-net"><span class="v $(SgnCls $netProfit)">$(N0 $netProfit)</span><span class="l">صافي الربح `$</span></div>
<div class="kpi"><span class="v">$(N0 $payToday)</span><span class="l">المقبوضات `$</span></div>
</div>
<div class="box"><b>مبيعات اليوم بالجملة:</b> $qtyChips &nbsp;&mdash;&nbsp; بإيراد <b>$(N0 $revToday) `$</b> على <b>$billCount</b> فاتورة. مجمل الربح بعد حسم المرتجعات <b>$(N2 $profToday) `$</b> (هامش $('{0:P2}' -f $marginPct))، وبعد المصاريف <b>$(N2 $expAll) `$</b> يصبح <b>صافي ربح اليوم $(N2 $netProfit) `$</b>.</div>
$warnHtml
"@
$introH = 34 + 32 + 88 + 62
if($warns.Count){ $introH += 62 }

# ترتيب العرض: ما يحتاج قراراً أولاً (المبيعات، الشراء، المتأخرون)، ثم التفاصيل
$order = @('sales','exp','restock','overdue','bills','pay','box')
$byKey = @{}
foreach($sec in $sections){ $byKey[$sec.Key] = $sec }
$ordered = New-Object System.Collections.ArrayList
foreach($k in $order){ if($byKey.ContainsKey($k)){ [void]$ordered.Add($byKey[$k]) } }

$pageArr  = Split-OzkPages -Sections $ordered -Intro $intro -IntroH $introH -Budget $PAGE_BUDGET
$PageCount = $pageArr.Count
Log "عدد الصفحات: $PageCount"

$html = New-OzkDocument -Title "الملخص اليومي $DStr" -Pages $pageArr `
        -LogoTag (Get-OzkLogoTag $LogoPath) `
        -FootLeft ("OZK Tobacco &middot; الملخص اليومي &middot; المصدر: " + $SourceName) `
        -FootRight $DStr -FontCss $FontCss

# ---------- PDF (بلا طباعة) ----------
$OutDir = Join-Path $Work $DStr
$res = Export-OzkReport -Html $html -OutDir $OutDir -PdfName "summary-$DStr.pdf" `
        -PageCount $PageCount -Chrome $Chrome -HtmlName 'summary.html'
# الخط المضمّن في الملف نفسه: Cairo وحده (لا خط احتياطي من الجهاز)
$pdfText = [Text.Encoding]::GetEncoding(28591).GetString([IO.File]::ReadAllBytes($res.Pdf))
$embedded = @([regex]::Matches($pdfText, '/BaseFont\s*/(?:[A-Z]{6}\+)?([A-Za-z0-9\-]+)') | ForEach-Object { $_.Groups[1].Value } | Sort-Object -Unique)
if($embedded.Count -eq 0 -or @($embedded | Where-Object { $_ -notlike 'Cairo*' }).Count -gt 0){ throw ('خطوط الملف ليست Cairo وحده: ' + ($embedded -join ', ')) }
Log ("PDF: {0:N0} بايت، {1} صفحة، بلا صفحة فارغة، الخط: {2}" -f $res.PdfBytes, $PageCount, ($embedded -join ', '))

if($NoSend){
  $prev = Join-Path $StateDir 'preview'
  New-Item -ItemType Directory -Force -Path $prev | Out-Null
  Copy-Item -LiteralPath $res.Pdf -Destination (Join-Path $prev "الملخص اليومي - $DStr.pdf") -Force
  Log "اختبار بلا إرسال: الملف في $prev"
  continue
}

# ---------- وصف الرسالة (يرافق الـPDF) ----------
$topBuy = if($tRestock.Rows.Count -gt 0){
    $r0 = $tRestock.Rows[0]
    if([int]$r0.out_of_stock -eq 1){ '{0} (نفد)' -f $r0.item } else { '{0} ({1:N1} يوم)' -f $r0.item, [double]$r0.cover }
  } else { 'لا شيء عاجل' }
$topOwe = if($tOver.Rows.Count -gt 0){ '{0} ({1:N0} $)' -f $tOver.Rows[0].Name, [double]$tOver.Rows[0].bal } else { 'لا يوجد' }
$capLines = @(
  "$DayName $DDisp",
  ("المبيعات: " + (QLine $qtyPairs)),
  "الإيراد $(N0 $revToday) `$ على $billCount فاتورة",
  "مجمل الربح بعد المرتجعات: $(N2 $profToday) `$",
  "المصاريف: $(N2 $expAll) `$",
  "صافي الربح: $(N2 $netProfit) `$",
  "المقبوضات: $(N0 $payToday) `$",
  "أعجل صنف للشراء: $topBuy",
  "أكبر متأخر: $topOwe"
)
foreach($w in $warns){ $capLines += ('تنبيه: ' + $w) }
$capFile = Join-Path $Work "caption-$DStr.txt"
[IO.File]::WriteAllText($capFile, ($capLines -join "`n"), (New-Object Text.UTF8Encoding $false))

# ---------- الإرسال إلى تيليغرام (محادثة المالك وحدها، عبر الدالة) ----------
# النتيجة = آخر سطر JSON يبدأ بـ{"status" (قد يليه سطر تحذير من Node على stderr)
$ErrorActionPreference = 'Continue'
$global:LASTEXITCODE = 0
$sendOut = @(& $NodeExe $SendJs '--pdf' $res.Pdf '--date' $DStr '--summary-file' $capFile 2>&1 | ForEach-Object { [string]$_ })
$ErrorActionPreference = 'Stop'
$resultLine = [string]($sendOut | Where-Object { $_ -like '{"status"*' } | Select-Object -Last 1)
$sr = $null
try { $sr = $resultLine | ConvertFrom-Json } catch { $sr = $null }
if($null -eq $sr){ $sr = [pscustomobject]@{ status = 'unknown'; code = 'NO_RESULT'; messageId = $null; attempts = $null } }
$status = [string]$sr.status
if(@('sent','duplicate','unknown','failed','rejected') -notcontains $status){ $status = 'failed' }
Write-State $DStr @{ status = $status; messageId = $sr.messageId; code = [string]$sr.code; attempts = $sr.attempts }
switch($status){
  'sent'      { Log "أُرسل الملخص PDF إلى تيليغرام (رسالة $($sr.messageId))" }
  'duplicate' { Log "سبق إرسال ملخص $DStr (رسالة $($sr.messageId)) — لا إرسال ثانٍ" }
  'unknown'   {
    Log "نتيجة الإرسال مجهولة ($($sr.code)) — لا إعادة آلية"
    Send-Alert "⚠️ الملخص اليومي $($DStr): نتيجة إرسال الملف غير مؤكدة. تحقق من وصوله؛ لن يُعاد إرساله آلياً." "daily-summary-unknown:$DStr"
    $exitCode = 3
  }
  default     {
    Log "فشل إرسال الملخص ($status، $($sr.code)) — يُعاد في التشغيل القادم"
    Send-Alert "⚠️ الملخص اليومي $($DStr): تعذّر إرسال ملف PDF ($($sr.code)). سيُعاد المحاولة في التشغيل القادم. لم يُطبع شيء." "daily-summary-failed:$DStr"
    $exitCode = 2
  }
}
}  # foreach day

Log "=== انتهى ==="

} catch {
  Log "!!! فشل: $($_.Exception.Message)"
  Log "!!! $($_.ScriptStackTrace)"
  # تاريخ اليوم يُعلَّم failed ليعاد في التشغيل القادم (إن لم يكن قد أُرسل)
  # فشل قبل بدء أي يوم (اللقطة مثلاً) ⇒ كل الأيام المطلوبة؛ وإلا اليوم الذي فشل وحده
  $failedDays = if($DStr){ @($DStr) } else { @($todo | ForEach-Object { $_.ToString('yyyy-MM-dd') }) }
  if(-not $NoSend){
    foreach($fd in $failedDays){
      $st = Read-State $fd
      if(-not $st -or @('sent','duplicate','unknown') -notcontains [string]$st.status){ Write-State $fd @{ status = 'failed'; code = 'BUILD' } }
      Send-Alert "⚠️ الملخص اليومي $($fd): تعذّر إنتاج التقرير. سيُعاد المحاولة في التشغيل القادم. لم يُطبع شيء." "daily-summary-build:$fd"
    }
  }
  $exitCode = 1
} finally {
  # اللقطة والـPDF تحمل أرصدة وأرباحاً: لا تبقى على القرص
  if(Test-Path -LiteralPath $Work){ Remove-Item -LiteralPath $Work -Recurse -Force -ErrorAction SilentlyContinue }
  if($script:runLock){ $script:runLock.Dispose() }
}
exit $exitCode
