# اختبار بوابة مجالات المحاسبة لسكربتات رفع الأمين (tools/lib/accounting-domain-gate.ps1) تحت Windows PowerShell 5.1.
# أوضاع وهمية فقط عبر -ModesReader وملف ذاكرة مؤقت: لا Supabase، لا شبكة، لا أمين.
# المطلوب: ameen ⇒ رفع، edari ⇒ خمول، تعذّر القراءة بلا ذاكرة ⇒ رفع (سلوك اليوم)، تعذّر القراءة وذاكرة edari ⇒ خمول.

$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
. (Join-Path $repoRoot "tools\lib\accounting-domain-gate.ps1")

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$tempDir = Join-Path ([IO.Path]::GetTempPath()) ("accounting-gate-test-" + [Guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
$cache = Join-Path $tempDir "cache.json"
$log = Join-Path $tempDir "gate.log"

function All-Ameen { $m = @{}; foreach ($d in $script:OzkDomainGateDomains) { $m[$d] = 'ameen' }; return $m }
function With([string]$Domain, [string]$Primary) { $m = All-Ameen; $m[$Domain] = $Primary; return $m }
function Reset-Cache { if (Test-Path -LiteralPath $cache) { Remove-Item -LiteralPath $cache -Force } }
$unreadable = { throw 'network down' }

try {
  # ٠) الأمين متقاعد (الحالة الفعلية منذ 2026-12-22): خمول دائم، ولو قالت القراءة «ameen» أو تعذّرت بلا ذاكرة.
  Assert 'متقاعد: التاريخ مضبوط في المستودع' ($script:OzkAmeenRetiredSince -eq '2026-12-22')
  Assert 'متقاعد: قراءة ameen لا ترفع' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { All-Ameen }) -eq $false)
  Assert 'متقاعد: تعذّر بلا ذاكرة لا يرفع' ((Test-OzkAmeenDomainActive -Domain invoices -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $false)
  Assert 'متقاعد: مجال مجهول لا يرفع' ((Test-OzkAmeenDomainActive -Domain 'x' -CachePath $cache) -eq $false)
  Assert 'متقاعد: الإداري لا يتأثر' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }) -eq $true)
  # ما يلي يثبت أن سلوك ما قبل التقاعد يعود كما كان إن فُرّغ التاريخ بـcommit.
  $script:OzkAmeenRetiredSince = ''

  # ١) اليوم: كل المجالات على الأمين ⇒ رفع، بلا أي سطر في السجل.
  Reset-Cache
  $r = Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -LogPath $log -FreshSeconds 0 -ModesReader { All-Ameen }
  Assert 'ameen: يرفع' ($r -eq $true)
  Assert 'ameen: النتيجة قيمة منطقية واحدة' ($r -is [bool])
  Assert 'ameen: لا سطر خمول في السجل' (-not (Test-Path -LiteralPath $log))
  Assert 'قراءة ناجحة تُحفظ في الذاكرة' (Test-Path -LiteralPath $cache)

  # ٢) المجال على الإداري ⇒ خمول مع سطر واضح، وبقية المجالات ترفع.
  Reset-Cache
  $reader = { With 'stock' 'edari' }
  Assert 'edari: يخمل' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -LogPath $log -FreshSeconds 0 -ModesReader $reader) -eq $false)
  Assert 'edari: سطر الخمول في السجل' ((Get-Content -Raw -LiteralPath $log) -match 'ACCOUNTING-GATE idle: domain=stock primary=edari source=live')
  Assert 'edari: المجالات الأخرى ترفع' ((Test-OzkAmeenDomainActive -Domain receivables -CachePath $cache -FreshSeconds 0 -ModesReader $reader) -eq $true)
  Assert 'off: يخمل أيضاً' ((Test-OzkAmeenDomainActive -Domain reports_profit -CachePath $cache -FreshSeconds 0 -ModesReader { With 'reports_profit' 'off' }) -eq $false)

  # ٣) تعذّر القراءة بلا ذاكرة ⇒ سلوك اليوم (رفع).
  Reset-Cache
  Assert 'تعذّر بلا ذاكرة: يرفع' ((Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $true)
  Assert 'تعذّر بلا ذاكرة: لا ذاكرة تُنشأ' (-not (Test-Path -LiteralPath $cache))
  Assert 'جدول فارغ (ليس مالكاً) = تعذّر: يرفع' ((Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -FreshSeconds 0 -ModesReader { @{} }) -eq $true)
  Assert 'قيمة مجهولة = تعذّر: يرفع' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { @{ stock = 'sap' } }) -eq $true)

  # ٤) تعذّر القراءة وآخر قراءة ناجحة تقول edari ⇒ خمول (لا عودة صامتة للأمين بسبب الشبكة).
  Reset-Cache
  $null = Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -FreshSeconds 0 -ModesReader { With 'supabase_sync' 'edari' }
  Assert 'تعذّر مع ذاكرة edari: يخمل' ((Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -LogPath $log -FreshSeconds 0 -ModesReader $unreadable) -eq $false)
  Assert 'تعذّر مع ذاكرة edari: المصدر last-known' ((Get-Content -Raw -LiteralPath $log) -match 'domain=supabase_sync primary=edari source=last-known')
  # وذاكرة ameen ⇒ رفع.
  $null = Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -FreshSeconds 0 -ModesReader { All-Ameen }
  Assert 'تعذّر مع ذاكرة ameen: يرفع' ((Test-OzkAmeenDomainActive -Domain supabase_sync -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $true)

  # ٥) ذاكرة حديثة تُستعمل بلا قراءة (دورة الدقيقة تسجّل الدخول مرة واحدة)، وقديمة تُستبدل بالحيّة.
  Reset-Cache
  $null = Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }
  $script:readerCalls = 0
  $counting = { $script:readerCalls++; All-Ameen }
  Assert 'ذاكرة حديثة: edari منها' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 300 -ModesReader $counting) -eq $false)
  Assert 'ذاكرة حديثة: لا قراءة حيّة' ($script:readerCalls -eq 0)
  Assert 'ذاكرة قديمة: القراءة الحيّة تغلب' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader $counting) -eq $true)
  Assert 'ذاكرة قديمة: قراءة حيّة واحدة' ($script:readerCalls -eq 1)

  # ٦) ذاكرة تالفة = لا ذاكرة؛ ومجال مجهول لا يوقف شيئاً.
  [IO.File]::WriteAllText($cache, '{not json')
  Assert 'ذاكرة تالفة وتعذّر: يرفع' ((Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $true)
  Assert 'مجال مجهول: يرفع' ((Test-OzkAmeenDomainActive -Domain nonsense -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }) -eq $true)

  # ٧) الذاكرة لا تحمل أسراراً.
  $env:TOBACCO_SYNC_PASSWORD = 'pw-should-never-be-written'
  $null = Test-OzkAmeenDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { All-Ameen }
  Assert 'الذاكرة بلا أسرار' (-not ((Get-Content -Raw -LiteralPath $cache) -match 'pw-should-never-be-written'))
  Remove-Item Env:\TOBACCO_SYNC_PASSWORD -ErrorAction SilentlyContinue

  # ٨) كل سكربت رفع أمين موصول بالبوابة على مجاله الصحيح (نفس ربط ناشر الإداري).
  $wiring = @(
    @('tools\ameen-sync-agent.ps1', 'stock'),
    @('tools\ameen-sync-agent.ps1', 'receivables'),
    @('tools\push-customer-invoices.ps1', 'invoices'),
    @('tools\push-daily-movement.ps1', 'supabase_sync'),
    @('tools\push-daily-profit.ps1', 'reports_profit'),
    @('tools\recompute-daily-profit.ps1', 'reports_profit'),
    @('tools\push-item-costs.ps1', 'stock')
  )
  foreach ($w in $wiring) {
    $text = [IO.File]::ReadAllText((Join-Path $repoRoot $w[0]), [Text.Encoding]::UTF8)
    Assert ("موصول: {0} ← {1}" -f $w[0], $w[1]) (($text -match 'lib\\accounting-domain-gate\.ps1') -and ($text -match ('Test-OzkAmeenDomainActive -Domain "' + $w[1] + '"')))
  }

  # ٩) العكس الصارم Test-OzkEdariDomainActive: true فقط لـedari مثبت (حيّ أو محفوظ)؛ أي شك ⇒ false.
  Reset-Cache
  Assert 'edari-active: edari حيّ' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }) -eq $true)
  Assert 'edari-active: ameen' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { All-Ameen }) -eq $false)
  Assert 'edari-active: off' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'off' }) -eq $false)
  Reset-Cache
  Assert 'edari-active: تعذّر بلا ذاكرة' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $false)
  $null = Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }
  Assert 'edari-active: تعذّر مع ذاكرة edari' ((Test-OzkEdariDomainActive -Domain stock -CachePath $cache -FreshSeconds 0 -ModesReader $unreadable) -eq $true)
  Assert 'edari-active: مجال مجهول' ((Test-OzkEdariDomainActive -Domain nonsense -CachePath $cache -FreshSeconds 0 -ModesReader { With 'stock' 'edari' }) -eq $false)

  # ٩-ب) جلسات Supabase (30/12): القراءة الحيّة تغلق الجلسة التي فتحتها هي، ولا تغلق جلسة المتصل ولا تفتح أخرى.
  & {
    $script:http = @()
    function Get-OzkDomainGateSetting([string]$Name) { return @{ TOBACCO_SUPABASE_URL = 'https://db.test/'; TOBACCO_SUPABASE_PUBLIC_KEY = 'k'; TOBACCO_SYNC_EMAIL = 'e'; TOBACCO_SYNC_PASSWORD = 'p' }[$Name] }
    function Invoke-RestMethod {
      param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec)
      $script:http += ('{0} {1} {2}' -f $Method, ($Uri -replace '^https://db\.test', ''), $Headers.Authorization).Trim()
      if ($Uri -match '/token') { return [pscustomobject]@{ access_token = 'own' } }
      if ($Uri -match '/logout') { throw 'logout down' }
      return @([pscustomobject]@{ domain = 'stock'; primary_provider = 'edari' })
    }
    $m = Read-OzkAccountingModesLive
    Assert 'جلسات: دخول ثم قراءة ثم خروج محلي، وفشل الخروج لا يؤثر' ($m['stock'] -eq 'edari' -and ($script:http -join '; ') -eq 'Post /auth/v1/token?grant_type=password; Get /rest/v1/accounting_provider_modes?select=domain,primary_provider Bearer own; Post /auth/v1/logout?scope=local Bearer own')
    $script:http = @()
    $m = Read-OzkAccountingModesLive -AccessToken 'caller'
    Assert 'جلسات: رمز المتصل يُستعمل ولا يُغلق' ($m['stock'] -eq 'edari' -and ($script:http -join '; ') -eq 'Get /rest/v1/accounting_provider_modes?select=domain,primary_provider Bearer caller')
  }

  # ٩ب) حفظ الذاكرة: إنشاء ثم استبدال بلا ملف tmp متروك، وبلا قراءة للمجلدات الأعلى (حالة OZKSync على OZK2026).
  function Stock-Of([string]$Path) { $c = Read-OzkDomainGateCache $Path; if ($null -eq $c) { return '' }; return [string]$c.Modes['stock'] }
  function Tmp-Count([string]$Dir) { return @([IO.Directory]::GetFiles($Dir, '*.tmp')).Count }
  $saveDir = Join-Path $tempDir 'save'
  $saved = Join-Path $saveDir 'cache.json'
  Write-OzkDomainGateCache $saved (With 'stock' 'ameen')
  Assert 'الذاكرة: تُنشأ أول مرة' ((Stock-Of $saved) -eq 'ameen')
  Write-OzkDomainGateCache $saved (With 'stock' 'edari')
  Assert 'الذاكرة: تُستبدل القديمة' ((Stock-Of $saved) -eq 'edari')
  Assert 'الذاكرة: لا ملف tmp بعد النجاح' ((Tmp-Count $saveDir) -eq 0)
  $blocked = Join-Path $saveDir 'blocked'
  New-Item -ItemType Directory -Path $blocked -Force | Out-Null
  Write-OzkDomainGateCache $blocked (With 'stock' 'edari')
  Assert 'الذاكرة: لا ملف tmp بعد الفشل، ولا استثناء' ((Tmp-Count $saveDir) -eq 0)
  if ($env:OS -eq 'Windows_NT') {
    # مجلدان أعلى متتاليان بلا أي صلاحية للمستخدم الحالي، والمجلد الأخير بصلاحية كاملة.
    $outer = Join-Path $tempDir 'outer'
    $inner = Join-Path $outer 'inner'
    $logs = Join-Path $inner 'logs'
    New-Item -ItemType Directory -Path $logs -Force | Out-Null
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $full = [Security.AccessControl.FileSystemRights]::FullControl
    $inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($me, $full, $inherit, 'None', 'Allow')))
    [IO.Directory]::SetAccessControl($logs, $acl)
    $deep = Join-Path $logs 'cache.json'
    $deny = New-Object Security.AccessControl.FileSystemAccessRule($me, [Security.AccessControl.FileSystemRights]'ReadData, ReadAttributes, ReadExtendedAttributes', 'None', 'None', 'Deny')
    try {
      foreach ($d in @($inner, $outer)) { $a = [IO.Directory]::GetAccessControl($d, 'Access'); $a.AddAccessRule($deny); [IO.Directory]::SetAccessControl($d, $a) }
      Write-OzkDomainGateCache $deep (With 'stock' 'ameen')
      Write-OzkDomainGateCache $deep (With 'stock' 'edari')
      $deepText = [IO.File]::ReadAllText($deep)
      $deepTmp = Tmp-Count $logs
    } finally {
      foreach ($d in @($outer, $inner)) { $a = [IO.Directory]::GetAccessControl($d, 'Access'); [void]$a.RemoveAccessRule($deny); [IO.Directory]::SetAccessControl($d, $a) }
    }
    Assert 'الذاكرة: تُحفظ والمجلدات الأعلى محجوبة' ($deepText -match '"stock":"edari"' -and $deepTmp -eq 0)
  }

  # ١٠) مخزون النشرة بعد تحويل المخزون إلى الإداري (lib\bulletin-stock.ps1): اختيار التقرير بلا شبكة.
  $agentPath = Join-Path $repoRoot 'tools\ameen-sync-agent.ps1'
  . (Join-Path $repoRoot 'tools\lib\bulletin-stock.ps1')
  $now = [datetime]::Parse('2026-12-06T16:00:00Z', [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::AdjustToUniversal)
  function Row([string]$Provider, [string]$Created, $Items) {
    $summary = [pscustomobject]@{ source = 'ameen_sql_agent' }
    if ($Provider) { $summary | Add-Member -NotePropertyName provider -NotePropertyValue $Provider }
    return [pscustomobject]@{ created_at = $Created; summary = $summary; items = $Items }
  }
  $item = [pscustomobject]@{ key = 'k'; name = 'x'; stockQty = 10; unit2Factor = 10; status = 'active'; unit1Name = 'a'; unit2Name = 'b' }
  $ok = Select-EdariStockReport -Rows @((Row 'edari' '2026-12-06T15:50:00.123+00:00' @($item))) -NowUtc $now
  Assert 'stock(edari): تقرير إداري حديث يُعتمد' ($null -ne $ok.Report -and @($ok.Report.Items).Count -eq 1)
  Assert 'stock(edari): تقرير الأمين (بلا provider) يُرفض' ($null -eq (Select-EdariStockReport -Rows @((Row '' '2026-12-06T15:59:00+00:00' @($item))) -NowUtc $now).Report)
  Assert 'stock(edari): أقدم من 30 دقيقة يُرفض' ($null -eq (Select-EdariStockReport -Rows @((Row 'edari' '2026-12-06T15:20:00+00:00' @($item))) -NowUtc $now).Report)
  Assert 'stock(edari): بلا أصناف يُرفض' ($null -eq (Select-EdariStockReport -Rows @((Row 'edari' '2026-12-06T15:59:00+00:00' @())) -NowUtc $now).Report)
  Assert 'stock(edari): لا صفوف' ($null -eq (Select-EdariStockReport -Rows @() -NowUtc $now).Report)
  Assert 'stock(edari): الأحدث وحده (الأول) لا يُتخطّى إلى أقدم' ($null -eq (Select-EdariStockReport -Rows @((Row '' '2026-12-06T15:59:00+00:00' @($item)), (Row 'edari' '2026-12-06T15:58:00+00:00' @($item))) -NowUtc $now).Report)

  $agentText = [IO.File]::ReadAllText($agentPath, [Text.Encoding]::UTF8)
  Assert 'agent: مخزون النشرة من الإداري موصول ببوابة صارمة' (($agentText -match 'elseif \(Test-OzkEdariDomainActive -Domain "stock" -ModesReader \{ Read-OzkAccountingModesLive -AccessToken \$session\.access_token \}\)') -and ($agentText -match 'Get-LatestEdariStockReport -SupabaseUrl'))
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
