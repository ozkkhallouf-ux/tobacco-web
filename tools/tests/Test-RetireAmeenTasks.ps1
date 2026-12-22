# إيقاف مهام الأمين (tools/ameen-retirement/retire-ameen-tasks.ps1) على جدول مهام وهمي في الذاكرة: لا مهمة حقيقية تُمس.
$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$target = Join-Path $repoRoot 'tools\ameen-retirement\retire-ameen-tasks.ps1'
$temp = Join-Path ([IO.Path]::GetTempPath()) ('retire-tasks-' + [Guid]::NewGuid().ToString('N'))
$env:COMPUTERNAME = 'TESTHOST'
$script:fail = 0
function Assert($Name, [bool]$Condition) { if ($Condition) { Write-Host "PASS $Name" } else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red } }

$script:tasks = [ordered]@{ 'TOBACCO Ameen Read Worker' = 'Running'; 'TOBACCO Sync Watchdog' = 'Ready'; 'TOBACCO Approved Prices Pull' = 'Disabled'
  'TOBACCO Ameen Sync' = 'Ready'; 'TOBACCO Edari Archive' = 'Ready'; 'TOBACCO Edari AutoPrint' = 'Running'; 'OZK Something New' = 'Ready'; 'Windows Thing' = 'Ready' }
$script:exportOk = $true
function Get-ScheduledTask { [CmdletBinding()] param($TaskName)
  foreach ($k in @($script:tasks.Keys)) { if (-not $TaskName -or $k -eq $TaskName) { [pscustomobject]@{ TaskName = $k; State = $script:tasks[$k]; Actions = @([pscustomobject]@{ Execute = 'x.exe'; Arguments = '' }) } } } }
function Export-ScheduledTask { param($TaskName) if ($script:exportOk) { "<Task>$TaskName</Task>" } }
function Disable-ScheduledTask { param($TaskName) $script:tasks[$TaskName] = 'Disabled' }
function Enable-ScheduledTask { param($TaskName) $script:tasks[$TaskName] = 'Ready' }
function Stop-ScheduledTask { [CmdletBinding()] param($TaskName) }
function Snapshot { ($script:tasks.GetEnumerator() | ForEach-Object { $_.Key + '=' + $_.Value }) -join ';' }
function Run([hashtable]$P) { . $target @P -ExpectedHost 'TESTHOST' -BackupRoot $temp; function Test-Admin { $script:admin }; $r = Invoke-Retirement 6>&1; $script:text = ($r | Out-String); return [int]@($r)[-1] }
function Throws([hashtable]$P) { try { $null = Run $P; return $false } catch { return $true } }

try {
  $start = Snapshot; $script:admin = $true
  Assert 'Plan لا يغيّر شيئاً ويعرض غير المعروف' ((Run @{}) -eq 0 -and (Snapshot) -eq $start -and $script:text -match 'DISABLE\s+TOBACCO Ameen Read Worker' -and $script:text -match 'KEEP\s+TOBACCO Ameen Sync' -and $script:text -match 'UNLISTED\s+OZK Something New' -and $script:text -notmatch 'Windows Thing')
  Assert 'Verify قبل الإيقاف يفشل' ((Run @{ Mode = 'Verify' }) -eq 1)
  $script:admin = $false; Assert 'بلا صلاحية مدير يُرفض' ((Throws @{ Mode = 'Apply' }) -and (Snapshot) -eq $start); $script:admin = $true
  $script:exportOk = $false; Assert 'فشل النسخ ⇒ لا تعطيل' ((Throws @{ Mode = 'Apply' }) -and (Snapshot) -eq $start); $script:exportOk = $true
  Get-ChildItem -LiteralPath $temp | Remove-Item -Recurse -Force
  Assert 'Apply ينجح' ((Run @{ Mode = 'Apply' }) -eq 0)
  Assert 'مهام الأمين معطّلة والباقي كما كان' ((Snapshot) -eq 'TOBACCO Ameen Read Worker=Disabled;TOBACCO Sync Watchdog=Disabled;TOBACCO Approved Prices Pull=Disabled;TOBACCO Ameen Sync=Ready;TOBACCO Edari Archive=Ready;TOBACCO Edari AutoPrint=Running;OZK Something New=Ready;Windows Thing=Ready')
  $dir = @(Get-ChildItem -LiteralPath $temp)[0].FullName
  Assert 'نسخة XML لكل مهمة موجودة' (@(Get-ChildItem -LiteralPath $dir -Filter *.xml).Count -eq 3)
  $script:tasks['TOBACCO Edari Archive'] = 'Disabled'; Assert 'Verify يكشف تعطّل مهمة إداري' ((Run @{ Mode = 'Verify'; BackupDir = $dir }) -eq 1); $script:tasks['TOBACCO Edari Archive'] = 'Ready'
  Assert 'Rollback بلا مجلد يُرفض' (Throws @{ Mode = 'Rollback' })
  Assert 'Rollback يعيد ما عطّلناه فقط' ((Run @{ Mode = 'Rollback'; BackupDir = $dir }) -eq 0 -and $script:tasks['TOBACCO Sync Watchdog'] -eq 'Ready' -and $script:tasks['TOBACCO Approved Prices Pull'] -eq 'Disabled')
  $env:COMPUTERNAME = 'OTHER'; Assert 'جهاز آخر يُرفض' (Throws @{})
} finally { Remove-Item -LiteralPath $temp -Recurse -Force -ErrorAction SilentlyContinue }
if ($script:fail) { Write-Host "$($script:fail) failed"; exit 1 }
Write-Host 'Retire Ameen tasks: OK'
