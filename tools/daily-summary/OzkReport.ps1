# ============================================================
#  OzkReport.ps1 — مكتبة مشتركة لتقارير OZK (نسخة المستودع، 2026-12-17)
#  التنسيق (هوية الموقع) + تصفيح الصفحات + التحويل إلى PDF مع فحص الصفحات الفارغة.
#  تُستدعى بـ  . "المسار\OzkReport.ps1"
#  لا تعمل وحدها — لا تحتوي أي منطق أعمال ولا أي استعلام.
#
#  الخط: Cairo الرسمي مضمّناً في الملف (FontCss من العامل، src/ozk-font.js) بدل Noto المثبّت على الجهاز.
#  الشعار: الشعار الرسمي 2026 (يمرّره السكربت).
#  منقولة من نسخة الجهاز (daily-summary\OzkReport.ps1) مع حذف دالة الطباعة كلياً:
#  قرار المالك 2026-12-17 أن «الملخص اليومي» لا يُطبع على أي طابعة أبداً، فلا مسار طباعة هنا.
#  صور الصفحات ما زالت تُنتَج لفحص «لا صفحة فارغة» وحده، ثم تُحذف مع الملف.
# ============================================================

$OzkCss = @'
@page{size:A4;margin:0}
*{box-sizing:border-box;margin:0;padding:0}
html,body{overflow:hidden}
body{font-family:var(--ozk-font);line-height:var(--ozk-doc-line-height);background:#f0ead8;color:#221808;direction:rtl}
.page{width:794px;height:1123px;overflow:hidden;position:relative;background:#f0ead8;page-break-after:always}
.page:last-child{page-break-after:auto}
.band{background:#14100b;padding:12px 34px 11px;display:flex;align-items:center;justify-content:space-between}
.band img{height:46px}
.band .t{text-align:left;color:#f2cf78;font-family:var(--ozk-font)}
.band .t b{display:block;font-size:15px;letter-spacing:.5px}
.band .t span{display:block;font-size:10px;color:#c8b890;margin-top:3px}
.rule{height:5px;background:linear-gradient(90deg,#7a5b18,#f2cf78,#b07e20,#7a5b18)}
.wrap{padding:18px 34px 0}
h1{font-family:var(--ozk-font);font-size:21px;text-align:center;margin-bottom:4px}
.sub{text-align:center;color:#6b5535;font-size:12px;margin-bottom:14px}
h2{font-family:var(--ozk-font);font-size:14px;color:#7a5b18;margin:14px 0 6px;padding-right:9px;border-right:4px solid #b07e20}
h2:first-of-type{margin-top:0}
table{width:100%;border-collapse:collapse;font-size:11px;background:#fdf8ee}
th{background:#7a5b18;color:#fdf8ee;font-family:var(--ozk-font);font-size:10.5px;padding:5px 4px;text-align:center;font-weight:600}
td{padding:4px;text-align:center;border-bottom:1px solid #e0d5b8}
td.r{text-align:right}
tr:nth-child(even) td{background:#f7edd6}
tr.tot td{background:#ece6d4;font-weight:700;font-family:var(--ozk-font);border-top:2px solid #b07e20;border-bottom:none}
.num{font-family:var(--ozk-font);font-size:10.5px;direction:ltr;unicode-bidi:embed}
.u2{font-family:var(--ozk-font);color:#7a5b18;font-weight:600}
.pos{color:#175E8C;font-weight:600}
.neg{color:#A8442C;font-weight:600}
.crit td{background:#f6e0dc !important}
.good td{background:#e4eef5 !important}
.qp{display:inline-block;white-space:nowrap;background:#efe6cf;border:1px solid #ddd0ad;border-radius:3px;padding:1px 6px;margin:1px 2px;font-size:10.5px;unicode-bidi:isolate}
.qp b{font-family:var(--ozk-font);direction:ltr;unicode-bidi:isolate;color:#221808}
.muted{color:#6b5535}
.kpis{display:flex;gap:9px;margin-bottom:14px}
.kpi{flex:1;background:#fdf8ee;border:1px solid #c8b890;border-top:5px solid #b07e20;padding:10px 5px;text-align:center}
.kpi .v{font-family:var(--ozk-font);font-size:19px;direction:ltr;display:block}
.kpi .l{font-size:10.5px;color:#6b5535;margin-top:4px;display:block}
.kpi-net{border-top-color:#7a5b18;background:#f7edd6}
.kpi .v.pos{color:#175E8C}
.kpi .v.neg{color:#A8442C}
.box{background:#fdf8ee;border:1px solid #c8b890;border-right:5px solid #b07e20;padding:9px 12px;font-size:12px;line-height:1.7;margin-top:8px}
.box b{color:#7a5b18;font-family:var(--ozk-font)}
.box.warn{border-right-color:#A8442C}
.box.warn b{color:#A8442C}
.note{font-size:10px;color:#6b5535;margin-top:5px;line-height:1.5}
.foot{position:absolute;bottom:16px;right:34px;left:34px;border-top:1px solid #c8b890;padding-top:6px;display:flex;justify-content:space-between;font-size:10px;color:#6b5535}
.empty{font-size:11.5px;color:#6b5535;background:#fdf8ee;border:1px dashed #c8b890;padding:8px 12px;text-align:center}
'@

# ارتفاعات تقديرية معايَرة على التنسيق أعلاه (بكسل)
$OzkH = @{ H2 = 46; THead = 29; TRow = 27; Note = 34; Empty = 36; PageBudget = 915 }

function Get-OzkLogoTag {
  param([string]$LogoPath)
  if($LogoPath -and (Test-Path $LogoPath)){
    '<img src="data:image/png;base64,' + [Convert]::ToBase64String([IO.File]::ReadAllBytes($LogoPath)) + '">'
  } else { '<span></span>' }
}

# يوزّع الأقسام على صفحات بحيث لا يفيض قسم عن حدود الصفحة
function Split-OzkPages {
  param(
    [Parameter(Mandatory=$true)]$Sections,   # كائنات فيها H و Html
    [string]$Intro = '',
    [int]$IntroH = 0,
    [int]$Budget = 0
  )
  if($Budget -le 0){ $Budget = $OzkH.PageBudget }
  $pages = New-Object System.Collections.ArrayList
  $cur = New-Object System.Text.StringBuilder
  if($Intro){ [void]$cur.Append($Intro) }
  $curH = $IntroH
  foreach($sec in $Sections){
    if($curH + $sec.H -gt $Budget -and $cur.Length -gt 0){
      [void]$pages.Add($cur.ToString())
      $cur = New-Object System.Text.StringBuilder
      $curH = 0
    }
    [void]$cur.Append($sec.Html)
    $curH += $sec.H
  }
  if($cur.Length -gt 0){ [void]$pages.Add($cur.ToString()) }
  return ,$pages.ToArray()
}

# يبني مستند HTML كاملاً بهوية OZK
function New-OzkDocument {
  param(
    [Parameter(Mandatory=$true)][string]$Title,
    [Parameter(Mandatory=$true)][string[]]$Pages,
    [string]$LogoTag = '<span></span>',
    [string]$FootLeft = 'OZK Tobacco',
    [string]$FootRight = '',
    [Parameter(Mandatory=$true)][string]$FontCss      # @font-face الرسمي (إلزامي: لا تقرير بخط احتياطي)
  )
  if($FontCss -notmatch '@font-face'){ throw 'الخط الرسمي غير متاح' }
  $doc = New-Object System.Text.StringBuilder
  [void]$doc.Append('<!doctype html><html lang="ar" dir="rtl"><head><meta charset="utf-8"><title>' + $Title + '</title><style>' + $FontCss + $OzkCss + '</style></head><body>')
  for($p = 0; $p -lt $Pages.Count; $p++){
    [void]$doc.Append('<div class="page"><div class="band">' + $LogoTag + '<div class="t"><b>OZK TOBACCO</b><span>Damascus &middot; Douma</span></div></div><div class="rule"></div><div class="wrap">')
    [void]$doc.Append($Pages[$p])
    [void]$doc.Append('</div><div class="foot"><span>' + $FootLeft + '</span><span class="num">' + $FootRight + '  |  ' + ($p+1) + ' / ' + $Pages.Count + '</span></div></div>')
  }
  [void]$doc.Append('</body></html>')
  return $doc.ToString()
}

# هل في صورة الصفحة حبر (غير لون الخلفية)؟
function Test-OzkPageHasInk {
  param([Parameter(Mandatory=$true)][string]$Path)
  Add-Type -AssemblyName System.Drawing
  $bm = New-Object System.Drawing.Bitmap($Path)
  try{
    $rect = New-Object System.Drawing.Rectangle(0,0,$bm.Width,$bm.Height)
    $data = $bm.LockBits($rect,[System.Drawing.Imaging.ImageLockMode]::ReadOnly,[System.Drawing.Imaging.PixelFormat]::Format24bppRgb)
    try{
      $stride = $data.Stride; $h = $bm.Height; $w = $bm.Width
      $bytes = New-Object byte[] ($stride * $h)
      [System.Runtime.InteropServices.Marshal]::Copy($data.Scan0, $bytes, 0, $bytes.Length)
      $cnt = 0
      for($y = 0; $y -lt $h; $y += 8){
        $row = $y * $stride
        for($x = 40; $x -lt ($w - 40); $x += 8){
          $i = $row + $x * 3
          $d = [Math]::Abs($bytes[$i+2] - 240) + [Math]::Abs($bytes[$i+1] - 234) + [Math]::Abs($bytes[$i] - 216)
          if($d -gt 45){ $cnt++; if($cnt -gt 200){ return $true } }
        }
      }
      return ($cnt -gt 200)
    } finally { $bm.UnlockBits($data) }
  } finally { $bm.Dispose() }
}

# Chrome يكتب تحذيراته على stderr. تحت Windows PowerShell 5.1 يصير stderr المعاد توجيهه خطأً منهياً
# حين ErrorActionPreference=Stop (النسخة الأصلية كانت تعمل تحت pwsh 7 فلم يظهر). الحكم بوجود الملف الناتج.
function Invoke-OzkChrome([string[]]$ChromeArgs){
  $ErrorActionPreference = 'Continue'
  & $Chrome @ChromeArgs 2>&1 | Out-Null
}

# يكتب HTML ثم يحوّله إلى PDF، ويصوّر الصفحات ليتحقق أن أياً منها ليس فارغاً
function Export-OzkReport {
  param(
    [Parameter(Mandatory=$true)][string]$Html,
    [Parameter(Mandatory=$true)][string]$OutDir,
    [Parameter(Mandatory=$true)][string]$PdfName,      # اسم ملف الـPDF بلا مسار
    [Parameter(Mandatory=$true)][int]$PageCount,
    [string]$Chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe',
    [string]$HtmlName = 'report.html',
    [int]$Scale = 2,
    [int]$MaxPagesPerShot = 6                          # كروم يعجز عن رسم صورة أطول من ~15000 بكسل
  )
  if(-not (Test-Path $Chrome)){ throw "متصفح Chrome غير موجود في: $Chrome" }
  New-Item -ItemType Directory -Force -Path $OutDir | Out-Null
  Get-ChildItem $OutDir -Filter 'p-*.png' -ErrorAction SilentlyContinue | Remove-Item -Force -ErrorAction SilentlyContinue

  $HtmlPath = Join-Path $OutDir $HtmlName
  $PdfPath  = Join-Path $OutDir $PdfName
  [IO.File]::WriteAllText($HtmlPath, $Html, (New-Object Text.UTF8Encoding $true))

  $ud  = Join-Path $env:TEMP ('ozk-rep-' + [guid]::NewGuid().ToString('N'))
  $url = 'file:///' + ($HtmlPath -replace '\\','/')
  Invoke-OzkChrome @('--headless=new','--disable-gpu','--no-first-run','--hide-scrollbars','--no-pdf-header-footer',"--user-data-dir=$ud","--print-to-pdf=$PdfPath",$url)
  if(-not (Test-Path $PdfPath)){ throw "فشل إنتاج ملف PDF" }

  Add-Type -AssemblyName System.Drawing
  $expW = 794 * $Scale
  $pageH = 1123 * $Scale
  $PngFiles = @()
  $imgW = $expW; $imgH = $pageH * $PageCount

  # التصوير على دفعات: صورة واحدة طويلة جداً تخرج فارغة بعد ~13 صفحة
  $done = 0
  while($done -lt $PageCount){
    $n    = [Math]::Min($MaxPagesPerShot, $PageCount - $done)
    $from = $done + 1
    $to   = $done + $n

    # أخفِ كل الصفحات خارج الدفعة بحقن قاعدة CSS قبل </style>
    $css  = "body>div{display:none}body>div:nth-of-type(n+$from):nth-of-type(-n+$to){display:block}"
    $bHtml = $Html -replace '</style>', ($css + '</style>')
    $bPath = Join-Path $OutDir ('_batch{0:D2}.html' -f $from)
    [IO.File]::WriteAllText($bPath, $bHtml, (New-Object Text.UTF8Encoding $true))
    $bUrl  = 'file:///' + ($bPath -replace '\\','/')
    $bPng  = Join-Path $OutDir ('_full{0:D2}.png' -f $from)

    $winArg   = '--window-size=794,' + (1123 * $n + 200)
    $scaleArg = '--force-device-scale-factor=' + $Scale
    Invoke-OzkChrome @('--headless=new','--disable-gpu','--no-first-run','--hide-scrollbars',$winArg,$scaleArg,"--user-data-dir=$ud","--screenshot=$bPng",$bUrl)
    if(-not (Test-Path $bPng)){ throw "فشل إنتاج صورة الصفحات $from-$to" }

    $raw = [System.Drawing.Image]::FromFile($bPng)
    try{
      if($raw.Width -lt $expW -or $raw.Height -lt ($pageH * $n)){
        throw ("صورة الصفحات أصغر من المتوقع ({0}x{1} والمطلوب {2}x{3})" -f $raw.Width, $raw.Height, $expW, ($pageH*$n))
      }
      for($p = 0; $p -lt $n; $p++){
        $bmp = New-Object System.Drawing.Bitmap($expW, $pageH)
        $g = [System.Drawing.Graphics]::FromImage($bmp)
        try{
          $g.DrawImage($raw, (New-Object System.Drawing.Rectangle(0,0,$expW,$pageH)),
                             (New-Object System.Drawing.Rectangle(0,($p*$pageH),$expW,$pageH)),
                             [System.Drawing.GraphicsUnit]::Pixel)
        } finally { $g.Dispose() }
        $out = Join-Path $OutDir ('p-{0:D2}.png' -f ($done + $p + 1))
        $bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
        $bmp.Dispose()
        $PngFiles += $out
      }
    } finally { $raw.Dispose() }

    Remove-Item $bPng  -Force -ErrorAction SilentlyContinue
    Remove-Item $bPath -Force -ErrorAction SilentlyContinue
    $done = $to
  }
  Remove-Item $ud -Recurse -Force -ErrorAction SilentlyContinue

  # لا يُرسَل ملف فيه صفحة فارغة أبداً
  $blank = @()
  foreach($f in $PngFiles){ if(-not (Test-OzkPageHasInk $f)){ $blank += (Split-Path $f -Leaf) } }
  if($blank.Count){ throw ("صفحات خرجت فارغة ({0}): {1} — توقّف قبل الإرسال" -f $blank.Count, ($blank -join ', ')) }

  return [pscustomobject]@{
    Html = $HtmlPath; Pdf = $PdfPath; Pngs = $PngFiles
    PdfBytes = (Get-Item $PdfPath).Length; ImageWidth = $imgW; ImageHeight = $imgH
  }
}
