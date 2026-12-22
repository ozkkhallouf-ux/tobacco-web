# مشغّل واحد لتقرير مخزون المستودعات وتقرير المناقلات (Ameen قراءة فقط).
param(
  [int]$PeriodDays = 60,
  [string]$EnvFile = "$PSScriptRoot\.env"
)

$ErrorActionPreference = "Stop"
# الأمين متقاعد: لا قراءة ولا رفع ولا تنبيه (tools/lib/ameen-retired.ps1).
$ameenRetiredLib = Join-Path $PSScriptRoot 'lib\ameen-retired.ps1'
if ($MyInvocation.InvocationName -ne '.' -and (Test-Path -LiteralPath $ameenRetiredLib)) {
  . $ameenRetiredLib
  if (Test-OzkAmeenRetired -ScriptName 'sync-ameen-warehouse-reports') { exit 0 }
}
& "$PSScriptRoot\push-ameen-warehouse-stock.ps1" -EnvFile $EnvFile
if (-not $?) { throw "فشل رفع مخزون المستودعات." }
& "$PSScriptRoot\push-ameen-warehouse-transfers.ps1" -PeriodDays $PeriodDays -EnvFile $EnvFile
if (-not $?) { throw "فشل رفع تقرير المناقلات." }
