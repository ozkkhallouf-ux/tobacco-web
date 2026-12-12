# الحارس ensure-ameen-sync.ps1: مهمة عطّلها المالك عمداً (TOBACCO Approved Prices Pull بعد تجميد الأمين
# 2026-12-10) لا تُعدّ عطلاً ولا يُحاوَل تشغيلها ما دامت Disabled، وتعود مراقبتها إن أُعيد تفعيلها.
# الاختبار يستخرج الدالة وقائمة المالك من المصدر نفسه (لا نسخة يدوية)، ويتحقق من موضع الفحص في الحلقة.
$ErrorActionPreference = "Stop"
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$src = Get-Content -Raw -Encoding UTF8 -LiteralPath (Join-Path $repoRoot "tools\ensure-ameen-sync.ps1")

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$fn = [regex]::Match($src, '(?ms)^function Test-OwnerDisabledTask\(.*?^\}')
$list = [regex]::Match($src, '(?m)^\$ownerDisabledTasks = @\([^\r\n]*\)(?=\r?$)')
Assert 'source has Test-OwnerDisabledTask' $fn.Success
Assert 'source has $ownerDisabledTasks' $list.Success
if ($fn.Success -and $list.Success) {
  Invoke-Expression $fn.Value
  Invoke-Expression $list.Value
  Assert 'list holds exactly the prices writer' ((@($ownerDisabledTasks) -join '|') -eq 'TOBACCO Approved Prices Pull')
  Assert 'owner-disabled + Disabled => skipped' (Test-OwnerDisabledTask 'TOBACCO Approved Prices Pull' 'Disabled' $ownerDisabledTasks)
  Assert 're-enabled (Ready) => monitored again' (-not (Test-OwnerDisabledTask 'TOBACCO Approved Prices Pull' 'Ready' $ownerDisabledTasks))
  Assert 'running => monitored' (-not (Test-OwnerDisabledTask 'TOBACCO Approved Prices Pull' 'Running' $ownerDisabledTasks))
  Assert 'another disabled critical task => still a problem' (-not (Test-OwnerDisabledTask 'TOBACCO Ameen Sync' 'Disabled' $ownerDisabledTasks))
}

# الفحص قبل Get-ScheduledTaskInfo وقبل أي Start-ScheduledTask داخل حلقة المهام الحرجة.
$loop = [regex]::Match($src, '(?ms)foreach \(\$entry in \$\(if \(\$isMainComputer\) \{ \$criticalTasks \}.*?Start-ScheduledTask')
Assert 'critical loop found' $loop.Success
if ($loop.Success) {
  $body = $loop.Value
  $skip = $body.IndexOf('Test-OwnerDisabledTask')
  Assert 'owner check precedes task info and any start' (($skip -ge 0) -and ($skip -lt $body.IndexOf('Get-ScheduledTaskInfo')))
  Assert 'owner check continues (no problem added)' ($body -match 'Test-OwnerDisabledTask[^\n]*\)\)\s*\{\s*\r?\n\s*Write-Log "INFO:[^\n]*\r?\n\s*continue')
}
Assert 'watchdog never enables or disables tasks' (-not ($src -match 'Enable-ScheduledTask|Disable-ScheduledTask'))

Write-Host ""
Write-Host "PASS=$($script:pass) FAIL=$($script:fail)"
if ($script:fail -gt 0) { exit 1 }
