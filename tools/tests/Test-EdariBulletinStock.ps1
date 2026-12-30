# مهمة مخزون النشرة المستقلة (sync-edari-bulletin-stock.ps1): دورة كاملة بلا أي إعداد أو ملف للأمين، بشبكة وهمية. السكربت
# الحقيقي يُحمَّل من نسخة معزولة لا تحوي ameen-sync-agent.ps1 ولا أي ملف SQL، فيثبت أن حذف الأمين لاحقاً لا يوقفه.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$psExe = (Get-Process -Id $PID).Path
$script:fail = 0
function Assert($Name, [bool]$Condition, $Detail = '') {
  if ($Condition) { Write-Host "PASS $Name" } else { $script:fail++; Write-Host "FAIL $Name $Detail" -ForegroundColor Red }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('bulletin-stock-' + [Guid]::NewGuid().ToString('N'))
$names = @('AMEEN_SQL_CONNECTION_STRING', 'TOBACCO_SUPABASE_URL', 'TOBACCO_SUPABASE_PUBLIC_KEY', 'TOBACCO_SYNC_EMAIL', 'TOBACCO_SYNC_PASSWORD', 'SUPABASE_URL')
try {
  foreach ($d in @('tools\lib', 'tools\edari-read')) { New-Item -ItemType Directory -Force -Path (Join-Path $temp $d) | Out-Null }
  foreach ($f in @('tools\lib\accounting-domain-gate.ps1', 'tools\lib\ameen-retired.ps1', 'tools\lib\supabase-session.ps1', 'tools\lib\bulletin-stock.ps1', 'tools\edari-read\sync-edari-bulletin-stock.ps1')) {
    Copy-Item -LiteralPath (Join-Path $repoRoot $f) -Destination (Join-Path $temp $f)
  }
  foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }
  $entry = Join-Path $temp 'tools\edari-read\sync-edari-bulletin-stock.ps1'
  $log = Join-Path $temp 'run.log'

  if (-not [Environment]::GetEnvironmentVariable('TOBACCO_SUPABASE_URL', 'User')) {
    $out = & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $entry -LogPath $log 2>&1 | Out-String
    Assert 'بلا إعداد: خروج 1 وسبب واضح في السجل' ($LASTEXITCODE -eq 1 -and (Get-Content -Raw -LiteralPath $log) -match 'FAILED - Missing environment variable: TOBACCO_SUPABASE_URL') $out
  }

  $env:TOBACCO_SUPABASE_URL = 'https://db.test/'; $env:TOBACCO_SUPABASE_PUBLIC_KEY = 'k'; $env:TOBACCO_SYNC_EMAIL = 'e'; $env:TOBACCO_SYNC_PASSWORD = 'pw-never-logged'
  $env:SUPABASE_URL = 'https://db.test'
  . $entry -LogPath $log
  $cache = Join-Path $temp 'tools\logs\accounting-domain-gate-cache.json'

  $script:mode = 'edari'; $script:provider = 'edari'; $script:failPatch = $false
  $script:reportAge = 0; $script:syncAge = 0; $script:connection = 'ok'
  function Invoke-RestMethod {
    param($Method, $Uri, $Headers, $ContentType, $Body, $TimeoutSec, [switch]$DisableKeepAlive)
    $script:http += ("$Method $Uri" -replace 'https://db\.test', '')
    if ($Uri -match '/token\?') { return [pscustomobject]@{ access_token = 't' } }
    if ($Uri -match '/logout') { return }
    if ($Uri -match 'accounting_provider_modes') { return @([pscustomobject]@{ domain = 'stock'; primary_provider = $script:mode }) }
    if ($Uri -match 'inventory_reports') {
      return @([pscustomobject]@{ created_at = (Get-Date).ToUniversalTime().AddMinutes(-$script:reportAge).ToString('o'); summary = [pscustomobject]@{ provider = $script:provider }
        items = @(
          [pscustomobject]@{ name = 'item a'; stockQty = 100; unit2Factor = 50; status = 'active'; unit1Name = 'k'; unit2Name = 'c' },
          [pscustomobject]@{ name = 'item b'; stockQty = 60; unit2Factor = 50; status = 'active'; unit1Name = 'k'; unit2Name = 'c' }) })
    }
    if ($Uri -match 'accounting_provider_status') { return @([pscustomobject]@{ connection = $script:connection; last_sync_at = (Get-Date).ToUniversalTime().AddMinutes(-$script:syncAge).ToString('o') }) }
    if ($Method -eq 'Patch') { if ($script:failPatch) { throw 'patch refused' }; $script:patched += "$Uri $Body"; return }
    return @([pscustomobject]@{ item_key = 'item a'; item_name = 'item a'; stock_qty = 0; unit2_factor = 50 }, [pscustomobject]@{ item_key = 'item b'; item_name = 'item b'; stock_qty = 70; unit2_factor = 50 })
  }
  function Cycle { $script:http = @(); $script:patched = @(); Remove-Item -LiteralPath $cache -Force -ErrorAction SilentlyContinue; Invoke-BulletinStockCycle }
  function Count-Http([string]$Like) { return @($script:http | Where-Object { $_ -like $Like }).Count }
  function Assert-OneSession([string]$Name) { Assert "$Name - دخول واحد وخروج واحد" ((Count-Http '*grant_type=password*') -eq 1 -and (Count-Http '*logout?scope=local*') -eq 1 -and $script:http[-1] -like '*logout*') ($script:http -join '; ') }

  Cycle
  Assert 'الصنف الذي تغيّر توافره يُحدَّث وحده' ($script:patched.Count -eq 1 -and $script:patched[0] -match 'item_key=eq\.item%20a' -and $script:patched[0] -match '"stock_qty":\s*100') ($script:patched -join '; ')
  Assert-OneSession 'دورة ناجحة'

  $DryRun = [switch]$true
  Cycle
  Assert 'DryRun: لا كتابة، والعدد في السجل' ($script:patched.Count -eq 0 -and (Get-Content -Raw -LiteralPath $log) -match '1 rows would change')
  $DryRun = [switch]$false

  # تقرير لم يتغيّر منذ 97 دقيقة (قيس حياً 30/12): يُقبل إن أكده الناشر حديثاً، ومرة كل ربع ساعة.
  $script:reportAge = 97; $session = [pscustomobject]@{ access_token = 't' }
  $quarter = [datetime]::SpecifyKind([datetime]'2026-12-30T19:15:00', 'Utc')
  function Latest([datetime]$At, [switch]$CatchUp) {
    $script:reportAge = ((Get-Date).ToUniversalTime() - $At).TotalMinutes + 97; $script:syncAge = ((Get-Date).ToUniversalTime() - $At).TotalMinutes + $script:lag
    $script:http = @(); return (Get-LatestEdariStockReport -SupabaseUrl 'https://db.test' -ApiKey 'k' -Session $session -NowUtc $At -CatchUp:$CatchUp)
  }
  $script:lag = 1
  Assert 'تقرير قديم أكده الناشر: يُقبل عند ربع الساعة' ($null -ne (Latest $quarter).Report)
  $r = Latest $quarter.AddMinutes(1)
  Assert 'خارج ربع الساعة: تخطٍّ بلا قراءة الحالة' ($null -eq $r.Report -and $r.Reason -match '97 min old' -and (Count-Http '*accounting_provider_status*') -eq 0)
  Assert 'CatchUp يتجاوز موعد ربع الساعة' ($null -ne (Latest $quarter.AddMinutes(1) -CatchUp).Report)
  $script:lag = 45
  Assert 'الناشر نفسه متأخر: يبقى مرفوضاً' ($null -eq (Latest $quarter).Report)
  $script:lag = 1; $script:connection = 'error'
  Assert 'الناشر في حالة خطأ: يبقى مرفوضاً' ($null -eq (Latest $quarter).Report)
  $script:connection = 'ok'; $script:lag = 200
  Assert 'تأكيد أقدم من التقرير لا يُحسب له' ($null -eq (Latest $quarter).Report)
  $script:reportAge = 0; $script:syncAge = 0

  $script:mode = 'off'; Cycle
  Assert 'المجال ليس على الإداري: لا قراءة تقرير ولا كتابة' ($script:patched.Count -eq 0 -and (Count-Http '*inventory_reports*') -eq 0)
  Assert-OneSession 'مجال متوقف'
  $script:mode = 'edari'; $script:provider = ''; Cycle
  Assert 'تقرير ليس من الإداري: لا كتابة' ($script:patched.Count -eq 0 -and (Get-Content -Raw -LiteralPath $log) -match 'not from Edari')
  $script:provider = 'edari'; $script:failPatch = $true; $threw = $false
  try { Cycle } catch { $threw = $true }
  Assert 'فشل الكتابة يصل للمهمة' $threw
  Assert-OneSession 'دورة فاشلة'
  Assert 'لا كلمة سر في السجل' (-not ((Get-Content -Raw -LiteralPath $log) -match 'pw-never-logged'))

  $what = & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $repoRoot 'tools\register-edari-bulletin-stock-task.ps1') -WhatIf 2>&1 | Out-String
  Assert 'التسجيل: WhatIf يطبع ولا يسجّل' ($LASTEXITCODE -eq 0 -and $what -match 'WHATIF TOBACCO Edari Bulletin Stock: every 1 min' -and $what -match 'sync-edari-bulletin-stock\.ps1') $what
} finally {
  foreach ($n in $names) { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($script:fail) { Write-Host "$($script:fail) failed"; exit 1 }
Write-Host 'Edari bulletin stock: OK'
exit 0
