# كل سكربت كان يقرأ الأمين ويرفع أو ينبّه يجب أن يخمل بـexit 0 قبل أي عمل، ومهمة «TOBACCO Ameen Sync» تبقى تحدّث مخزون
# النشرة من الإداري بلا أي إعداد للأمين. نسخ مؤقتة من السكربتات، وخادم Supabase محلي وهمي، بلا شبكة خارجية.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$psExe = (Get-Process -Id $PID).Path
$script:fail = 0
function Assert($Name, [bool]$Condition, $Detail = '') {
  if ($Condition) { Write-Host "PASS $Name" } else { $script:fail++; Write-Host "FAIL $Name $Detail" -ForegroundColor Red }
}

$temp = Join-Path ([IO.Path]::GetTempPath()) ('ameen-retired-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Force -Path (Join-Path $temp 'tools') | Out-Null
if (-not $env:ProgramData) { $env:ProgramData = $temp }   # تشغيل محلي على غير Windows
try {
  Copy-Item -Path (Join-Path $repoRoot 'tools\*.ps1') -Destination (Join-Path $temp 'tools')
  Copy-Item -Path (Join-Path $repoRoot 'tools\lib') -Destination (Join-Path $temp 'tools') -Recurse
  foreach ($n in @('AMEEN_SQL_CONNECTION_STRING', 'TOBACCO_SUPABASE_URL', 'TOBACCO_SYNC_EMAIL', 'TOBACCO_SYNC_PASSWORD')) { [Environment]::SetEnvironmentVariable($n, $null, 'Process') }

  $retired = @('push-expense-entries', 'push-sales-line-items', 'pull-purchase-invoices-from-ameen', 'sync-ameen-warehouse-reports',
    'push-ameen-warehouse-stock', 'push-ameen-warehouse-transfers', 'push-ameen-account-balances', 'push-khalil-audit-log',
    'push-purchase-item-snapshot', 'push-supplier-obligations', 'ensure-ameen-sync', 'ameen-read-worker', 'ameen-invoice-event-agent',
    'ameen-invoice-agent-monitor', 'pull-item-numbers', 'sync-approved-prices-to-ameen', 'auto-sync-price-lists')
  $gated = @('push-customer-invoices', 'push-customer-movements', 'push-daily-movement', 'push-daily-profit', 'push-invoice-series',
    'push-item-costs', 'push-item-details', 'push-item-sales')
  $before = @(Get-ChildItem -LiteralPath $temp -Recurse -File).Count
  foreach ($name in $retired) {
    $path = Join-Path $temp ('tools\' + $name + '.ps1')
    $out = & $psExe -NoProfile -NonInteractive -File $path 2>&1 | Out-String
    Assert "$name يخمل" ($LASTEXITCODE -eq 0 -and $out -match "AMEEN-RETIRED since .*: $name did nothing") $out
  }
  Assert 'لا ملف ولا سجل كُتب' (@(Get-ChildItem -LiteralPath $temp -Recurse -File).Count -eq $before)
  foreach ($name in $gated) {
    $path = Join-Path $temp ('tools\' + $name + '.ps1')
    $out = & $psExe -NoProfile -NonInteractive -File $path 2>&1 | Out-String
    Assert "$name (خلف البوابة) يخمل بلا شبكة ولا ذاكرة" ($LASTEXITCODE -eq 0 -and $out -match 'Ameen is retired') $out
  }

  # دورة مهمة المزامنة: دوالها الحقيقية مع شبكة وهمية، بلا AMEEN_SQL_CONNECTION_STRING.
  $env:TOBACCO_SUPABASE_URL = 'https://db.test'; $env:TOBACCO_SUPABASE_PUBLIC_KEY = 'k'; $env:TOBACCO_SYNC_EMAIL = 'e'; $env:TOBACCO_SYNC_PASSWORD = 'p'
  $env:SUPABASE_URL = 'https://db.test'
  $ast = [System.Management.Automation.Language.Parser]::ParseFile((Join-Path $temp 'tools\ameen-sync-agent.ps1'), [ref]$null, [ref]$null)
  $defs = $ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false) | ForEach-Object { $_.Extent.Text }
  $LogPath = Join-Path $temp 'agent.log'
  . (Join-Path $temp 'tools\lib\accounting-domain-gate.ps1')
  . (Join-Path $temp 'tools\lib\bulletin-stock.ps1')
  . ([scriptblock]::Create(($defs -join "`n")))
  # 30/12: دخول واحد للدورة (الأوضاع تُقرأ برمز الجلسة نفسها) يُغلق في آخرها.
  $script:logins = 0; $script:modeTokens = @(); $script:closed = @()
  function Read-OzkAccountingModesLive([int]$TimeoutSec = 15, [string]$AccessToken = '') { $script:modeTokens += $AccessToken; return @{ stock = 'edari'; receivables = 'edari' } }
  function Get-SupabaseSession { $script:logins++; return [pscustomobject]@{ access_token = 't' } }
  function Close-OzkSupabaseSession([string]$Url, [string]$ApiKey, [string]$AccessToken, [int]$TimeoutSec = 5) { $script:closed += "$Url|$ApiKey|$AccessToken" }
  function Invoke-SqlRows { throw 'Ameen SQL was read' }
  $script:patched = @()
  function Invoke-RestMethodWithRetry {
    param($Method, $Uri, $Headers, $ContentType, $Body)
    if ($Method -eq 'Patch') { $script:patched += [string]$Body; return }
    if ($Uri -match 'inventory_reports') {
      return @([pscustomobject]@{ created_at = (Get-Date).ToUniversalTime().ToString('o'); summary = [pscustomobject]@{ provider = 'edari' }
        items = @([pscustomobject]@{ name = 'item a'; stockQty = 100; unit2Factor = 50; status = 'active'; unit1Name = 'k'; unit2Name = 'c' }) })
    }
    return @([pscustomobject]@{ item_key = 'item a'; item_name = 'item a'; stock_qty = 0; unit2_factor = 50; stock_status = 'out' })
  }
  # على جهاز الإنتاج إعداد حقيقي في متغيرات User؛ الاختبار يقرأ قيمه الوهمية وحدها.
  function Require-Env($Name) { return [Environment]::GetEnvironmentVariable($Name, 'Process') }
  $SkipCustomerBalances = $false
  Sync-Once
  Assert 'مخزون النشرة يُحدَّث من الإداري بلا اتصال أمين' ($script:patched.Count -eq 1 -and $script:patched[0] -match '"stock_qty":\s*100') ($script:patched -join ';')
  Assert 'دخول واحد للدورة، والأوضاع برمزه، ويُغلق مرة واحدة' ($script:logins -eq 1 -and ($script:modeTokens -join ',') -eq 't' -and ($script:closed -join ',') -eq 'https://db.test|k|t') ("$($script:logins) / $($script:modeTokens -join ',') / $($script:closed -join ',')")
  function Sync-PriceListStockOnFullUnitChange { throw 'patch failed' }
  $script:closed = @(); $threw = $false
  try { Sync-Once } catch { $threw = $true }
  Assert 'دورة فشلت: الخطأ يصل والجلسة تُغلق' ($threw -and $script:closed.Count -eq 1)
} finally {
  Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue
}
if ($script:fail) { Write-Host "$($script:fail) failed"; exit 1 }
Write-Host 'Ameen retired: OK'
