# ============================================================
# bulletin-stock.ps1 — مخزون نشرة الأسعار approved_price_items.stock_qty من تقرير المخزون المنشور (2026-12-30).
#
# نُقلت الدوال كما هي من ameen-sync-agent.ps1 كي لا يبقى عمل حيّ للإداري داخل سكربت الأمين. يستعملها:
#   tools\edari-read\sync-edari-bulletin-stock.ps1  المهمة المستقلة (بلا أي إعداد أو ملف للأمين).
#   tools\ameen-sync-agent.ps1                      المهمة القديمة، حتى يثبت البديل على الجهاز.
# المتصل يعرّف Write-AgentLog. لا اتصال بالأمين هنا، ولا كتابة إلا على صفوف approved_price_items المتغيّرة.
# ============================================================

function Normalize-ItemName($Value) {
  $text = ""
  if ($null -ne $Value) {
    $text = [string]$Value
  }
  $text = $text.Trim()
  $text = [regex]::Replace($text, '^\d{2,}\s*-\s*', "")
  $text = $text.Replace("أ", "ا").Replace("إ", "ا").Replace("آ", "ا").Replace("ى", "ي").Replace("ة", "ه")
  $text = [regex]::Replace($text, "[^\p{L}\p{N}]+", " ")
  $text = [regex]::Replace($text, "\s+", " ")
  $normalized = $text.Trim().ToLowerInvariant()
  switch ($normalized) {
    "كابتن بلاك كوين ازرق" { return "كابتن بلاك كور ازرق جديد" }
    "كابتن بلاك كوين اسود" { return "كابتن بلاك كور اسود جديد" }
    default { return $normalized }
  }
}

function To-Number($Value) {
  if ($null -eq $Value -or $Value -eq "") {
    return 0
  }
  $text = ([string]$Value).Replace(",", "").Trim()
  $number = 0.0
  if ([double]::TryParse($text, [ref]$number)) {
    return $number
  }
  return 0
}

function ConvertTo-JsonText($Value, $Depth = 10) {
  return ($Value | ConvertTo-Json -Depth $Depth)
}

function Invoke-RestMethodWithRetry {
  param(
    [Parameter(Mandatory = $true)][string]$Method,
    [Parameter(Mandatory = $true)][string]$Uri,
    [Parameter(Mandatory = $true)][hashtable]$Headers,
    [string]$ContentType = "",
    [object]$Body = $null,
    [int]$MaxAttempts = 3
  )

  for ($attempt = 1; $attempt -le $MaxAttempts; $attempt++) {
    try {
      $parameters = @{
        Method = $Method
        Uri = $Uri
        Headers = $Headers
        TimeoutSec = 60
        DisableKeepAlive = $true
      }
      if ($ContentType) {
        $parameters.ContentType = $ContentType
      }
      if ($null -ne $Body) {
        $parameters.Body = $Body
      }
      return Invoke-RestMethod @parameters
    } catch {
      $message = $_.Exception.Message
      $isTransient = $message -match "underlying connection|connection.*closed|receive|send|temporarily|timeout"
      if (-not $isTransient -or $attempt -eq $MaxAttempts) {
        throw
      }
      Write-AgentLog ("Supabase connection attempt {0}/{1} failed; retrying. Error: {2}" -f $attempt, $MaxAttempts, $message)
      Start-Sleep -Seconds (2 * $attempt)
    }
  }
}

function Get-SupabaseSession($Url, $ApiKey, $Email, $Password) {
  $endpoint = "$Url/auth/v1/token?grant_type=password"
  $headers = @{
    apikey = $ApiKey
    Accept = "application/json"
  }
  $body = ConvertTo-JsonText -Value @{
    email = $Email
    password = $Password
  }

  try {
    return Invoke-RestMethodWithRetry -Method Post -Uri $endpoint -Headers $headers -ContentType "application/json; charset=utf-8" -Body $body
  } catch {
    throw "Supabase login failed for TOBACCO_SYNC_EMAIL. Rerun tools\setup-ameen-sync-env.ps1 with a valid Supabase Auth user. Original error: $($_.Exception.Message)"
  }
}

function Sync-PriceListStockOnFullUnitChange($SupabaseUrl, $ApiKey, $Session, $Report, [switch]$DryRun) {
  $headers = @{
    apikey = $ApiKey
    Authorization = "Bearer $($Session.access_token)"
    Accept = "application/json"
    "Accept-Profile" = "public"
    "Content-Profile" = "public"
  }
  $endpoint = "$SupabaseUrl/rest/v1/approved_price_items"
  $publishedResponse = Invoke-RestMethodWithRetry -Method Get -Uri "$endpoint`?select=item_key,item_name,stock_qty,unit2_factor&limit=5000" -Headers $headers
  $published = @()
  foreach ($row in $publishedResponse) { $published += $row }
  $publishedByKey = @{}
  foreach ($row in $published) {
    $matchKey = Normalize-ItemName $row.item_name
    if (-not $matchKey) { continue }
    if (-not $publishedByKey.ContainsKey($matchKey)) { $publishedByKey[$matchKey] = @() }
    $publishedByKey[$matchKey] = @($publishedByKey[$matchKey]) + @($row)
  }

  # تجميع أصناف التقرير حسب المفتاح المطبّع قبل المقارنة: بطاقتا أمين مكررتان
  # بالاسم نفسه بعد التطبيع (مثل 273/274، الحسم المعروف) كانتا تكتبان قيمتين
  # متعاكستين على سطر النشرة نفسه بالتناوب كل تشغيلة (تذبذب 136↔0). نجمع كمية
  # البطاقات المتصادمة في سجل واحد، ويمثّل المجموعةَ السطرُ الأكبر مخزوناً
  # (لوحداته وحالته). أي تصادم جديد غير 273/274 يُسجَّل بتحذير — لا يُرفض هنا
  # (فقد يكون سطراً حقيقياً بمخزون يجب أن ينشر) لكن يجب أن يظهر بالسجل ليُراجَع
  # مثل tools\pull-item-numbers.ps1.
  $knownCollisionKeys = @("غلواز كوين اصفر اس سبعه")
  $reportByKey = @{}
  foreach ($item in $Report.Items) {
    $key = Normalize-ItemName $item.name
    if (-not $key) { continue }
    if (-not $reportByKey.ContainsKey($key)) {
      $reportByKey[$key] = @{ Rep = $item; Qty = (To-Number $item.stockQty); Names = @($item.name) }
    } else {
      $entry = $reportByKey[$key]
      $qty = To-Number $item.stockQty
      $entry.Qty = $entry.Qty + $qty
      $entry.Names += $item.name
      if ($qty -gt (To-Number $entry.Rep.stockQty)) { $entry.Rep = $item }
    }
  }
  foreach ($key in @($reportByKey.Keys)) {
    $entry = $reportByKey[$key]
    if ($entry.Names.Count -gt 1 -and ($knownCollisionKeys -notcontains $key)) {
      Write-AgentLog ("تحذير: تصادم تطبيع جديد غير معروف بمزامنة مخزون النشرة — يُجمع تلقائياً، يحتاج مراجعة: [" + $key + "] بطاقات: " + ($entry.Names -join " | "))
    }
  }

  $changed = 0
  $matched = 0
  foreach ($key in @($reportByKey.Keys)) {
    if (-not $publishedByKey.ContainsKey($key)) { continue }
    $entry = $reportByKey[$key]
    $item = $entry.Rep
    $currents = @($publishedByKey[$key])
    if (-not $currents.Count) { continue }
    $matched += $currents.Count

    foreach ($current in $currents) {
      $oldQty = To-Number $current.stock_qty
      $oldFactor = To-Number $current.unit2_factor
      if ($oldFactor -le 0) { $oldFactor = To-Number $item.unit2Factor }
      if ($oldFactor -le 0) { $oldFactor = 1 }
      $newQty = To-Number $entry.Qty
      $newFactor = To-Number $item.unit2Factor
      if ($newFactor -le 0) { $newFactor = 1 }

      $oldFullUnits = [math]::Floor($oldQty / $oldFactor)
      $newFullUnits = [math]::Floor($newQty / $newFactor)
      $availabilityChanged = (($oldQty -gt 0) -ne ($newQty -gt 0))
      if ($oldFullUnits -eq $newFullUnits -and -not $availabilityChanged) { continue }

      $payload = ConvertTo-JsonText -Value @{
        stock_qty = [math]::Round($newQty, 3)
        stock_status = [string]$item.status
        unit1_name = [string]$item.unit1Name
        unit2_name = [string]$item.unit2Name
        unit2_factor = [math]::Round($newFactor, 3)
        source_synced_at = (Get-Date).ToUniversalTime().ToString("o")
        updated_at = (Get-Date).ToUniversalTime().ToString("o")
      } -Depth 5
      if ($DryRun) { $changed++; continue }
      $encodedKey = [uri]::EscapeDataString([string]$current.item_key)
      Invoke-RestMethodWithRetry -Method Patch -Uri "$endpoint`?item_key=eq.$encodedKey" -Headers ($headers + @{ Prefer = "return=minimal" }) -ContentType "application/json; charset=utf-8" -Body $payload | Out-Null
      $changed++
    }
  }
  Write-AgentLog ("Price-list stock comparison: Published={0}, Matched={1}, BoundaryChanges={2}" -f $published.Count, $matched, $changed)
  return $changed
}

# بعد تحويل مجال المخزون إلى الإداري: تقرير الإداري يصل inventory_reports عبر الهجرة 37 (summary.provider = "edari"
# تفرضه الدالة على الخادم، فلا يكتبه غير عامل المحاسبة)، لكنه لا يحدّث مخزون النشرة approved_price_items.stock_qty.
# فتأخذ الدالة أحدث تقرير إداري حديث ويُمرَّر إلى Sync-PriceListStockOnFullUnitChange نفسها، فتبقى قاعدة النشرة
# (المطابقة بالاسم المطبّع، حدود الوحدة الكاملة، التوافر) واحدة للمزوّدين. تقرير غائب أو قديم أو ليس من الإداري ⇒ لا شيء.
#
# الحداثة: الناشر لا يضيف صفاً حين لا يتغيّر المخزون، ويحدّث «آخر مزامنة ناجحة» وحدها في accounting_provider_status.
# فتقرير أقدم من الحد يُقبل إن أكد الناشر حديثاً أنه ما زال المخزون الحالي؛ وإلا لو فاتت الدورة تغييراً (جهاز مطفأ مثلاً)
# لبقيت النشرة عليه حتى التغيير التالي. هذا اللحاق مرة كل ربع ساعة لا كل دقيقة، كي لا تُقرأ اللائحة كاملة بلا داعٍ.
function Get-LatestEdariStockReport($SupabaseUrl, $ApiKey, $Session, [int]$MaxAgeMinutes = 30, [switch]$CatchUp, [datetime]$NowUtc = (Get-Date).ToUniversalTime()) {
  $headers = @{
    apikey = $ApiKey
    Authorization = "Bearer $($Session.access_token)"
    Accept = "application/json"
    "Accept-Profile" = "public"
  }
  $uri = "$SupabaseUrl/rest/v1/inventory_reports?source=eq.ameen_sql_agent&select=created_at,summary,items&order=created_at.desc&limit=1"
  $rows = @(Invoke-RestMethodWithRetry -Method Get -Uri $uri -Headers $headers)
  $result = Select-EdariStockReport -Rows $rows -MaxAgeMinutes $MaxAgeMinutes -NowUtc $NowUtc
  if (-not $result.Old -or -not ($CatchUp -or ($NowUtc.Minute % 15) -eq 0)) { return $result }
  $statusUri = "$SupabaseUrl/rest/v1/accounting_provider_status?domain=eq.stock&provider=eq.edari&select=connection,last_sync_at&limit=1"
  $status = @(Invoke-RestMethodWithRetry -Method Get -Uri $statusUri -Headers $headers | Where-Object { $null -ne $_ }) | Select-Object -First 1
  if ($null -eq $status -or [string]$status.connection -ne "ok") { return $result }
  return (Select-EdariStockReport -Rows $rows -MaxAgeMinutes $MaxAgeMinutes -NowUtc $NowUtc -ConfirmedAt ([string]$status.last_sync_at))
}

function ConvertTo-UtcOrNull([string]$Text) {
  $value = [datetime]::MinValue
  $styles = [Globalization.DateTimeStyles]::AdjustToUniversal -bor [Globalization.DateTimeStyles]::AssumeUniversal
  if ([datetime]::TryParse($Text, [Globalization.CultureInfo]::InvariantCulture, $styles, [ref]$value)) { return $value }
  return $null
}

# الحكم وحده (بلا شبكة، يختبره Test-EdariBulletinStock.ps1): أحدث صف فقط، ومن الإداري، وحديث أو مؤكَّد حديثاً، وبأصناف.
function Select-EdariStockReport($Rows, [int]$MaxAgeMinutes = 30, [datetime]$NowUtc = (Get-Date).ToUniversalTime(), [string]$ConfirmedAt = "") {
  $row = @($Rows | Where-Object { $null -ne $_ }) | Select-Object -First 1
  if ($null -eq $row) { return @{ Report = $null; Reason = "no stock report"; Old = $false } }
  $provider = ""
  if ($row.summary -and ($row.summary.PSObject.Properties.Name -contains "provider")) { $provider = [string]$row.summary.provider }
  if ($provider -ne "edari") { return @{ Report = $null; Reason = "latest stock report is not from Edari"; Old = $false } }
  $created = ConvertTo-UtcOrNull ([string]$row.created_at)
  if ($null -eq $created) { return @{ Report = $null; Reason = "bad created_at"; Old = $false } }
  $ageMin = ($NowUtc - $created).TotalMinutes
  $confirmed = ConvertTo-UtcOrNull $ConfirmedAt
  # التأكيد يخص هذا الصف فقط إن جاء بعده.
  if ($null -ne $confirmed -and $confirmed -ge $created) { $ageMin = ($NowUtc - $confirmed).TotalMinutes }
  if ($ageMin -gt $MaxAgeMinutes -or $ageMin -lt -5) { return @{ Report = $null; Reason = ("Edari stock report is {0:N0} min old" -f $ageMin); Old = ($ageMin -gt $MaxAgeMinutes) } }
  $items = @($row.items | Where-Object { $null -ne $_ })
  if (-not $items.Count) { return @{ Report = $null; Reason = "Edari stock report has no items"; Old = $false } }
  return @{ Report = @{ Summary = $row.summary; Items = $items }; Reason = ""; Old = $false }
}
