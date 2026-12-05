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
    @('tools\push-customer-invoices.ps1', 'receivables'),
    @('tools\push-daily-movement.ps1', 'supabase_sync'),
    @('tools\push-daily-profit.ps1', 'reports_profit'),
    @('tools\recompute-daily-profit.ps1', 'reports_profit')
  )
  foreach ($w in $wiring) {
    $text = [IO.File]::ReadAllText((Join-Path $repoRoot $w[0]), [Text.Encoding]::UTF8)
    Assert ("موصول: {0} ← {1}" -f $w[0], $w[1]) (($text -match 'lib\\accounting-domain-gate\.ps1') -and ($text -match ('Test-OzkAmeenDomainActive -Domain "' + $w[1] + '"')))
  }
} finally {
  Remove-Item -LiteralPath $tempDir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
