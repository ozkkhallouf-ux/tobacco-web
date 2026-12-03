#Requires -RunAsAdministrator
# سعر صرف «فاتورة الطريق» (ليرة سورية لكل دولار) لأداة A4 اليدوية — قرار عمر 2026-12-03:
# سعر مستقل يحدده المدير وحده (الافتراضي بلا ملف 12,000 بقرار عمر 2026-12-03)، ولا يمسّ سعر الصرف المحاسبي في الأمين (لا اتصال بالأمين هنا إطلاقاً).
#
#   powershell -ExecutionPolicy Bypass -File set-road-invoice-rate.ps1 -SypPerUsd 14050
#   powershell -ExecutionPolicy Bypass -File set-road-invoice-rate.ps1 -Show
#
# يُكتب في ProgramData\OZK\ManualA4Print\road-invoice-rate.json بـACL: المدراء وSYSTEM تحكّم كامل، وبقية
# المستخدمين قراءة فقط، بلا وراثة. يحتاج تشغيلاً كمسؤول (Run as administrator).
param(
    [double]$SypPerUsd = 0,
    [switch]$Show
)
$ErrorActionPreference = 'Stop'

$dir = Join-Path $env:ProgramData 'OZK\ManualA4Print'
$file = Join-Path $dir 'road-invoice-rate.json'

if ($Show) {
    if (-not (Test-Path -LiteralPath $file)) { 'ROAD_RATE: 12000 (default, no file)'; exit 0 }
    $doc = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    "ROAD_RATE: $($doc.sypPerUsd) (setBy=$($doc.setBy); setAt=$($doc.setAt))"
    exit 0
}

# نفس حدود المعقولية في lib/syp-view.js (roadRateFromText).
if ($SypPerUsd -lt 1000 -or $SypPerUsd -gt 1000000 -or [math]::Floor($SypPerUsd) -ne $SypPerUsd) {
    throw 'سعر غير صالح: رقم صحيح بين 1000 و1000000 ليرة لكل دولار.'
}

New-Item -ItemType Directory -Force -Path $dir | Out-Null
$doc = [ordered]@{
    schema    = 'ozk.road-invoice-rate.v1'
    sypPerUsd = [int64]$SypPerUsd
    setBy     = "$env:USERDOMAIN\$env:USERNAME"
    setAt     = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
}
$tmp = "$file.tmp"
[IO.File]::WriteAllText($tmp, ($doc | ConvertTo-Json), (New-Object Text.UTF8Encoding($false)))

$acl = New-Object Security.AccessControl.FileSecurity
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @('NT AUTHORITY\SYSTEM', 'BUILTIN\Administrators')) {
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'Allow')))
}
$acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule('BUILTIN\Users', 'Read', 'Allow')))
$acl.SetOwner((New-Object Security.Principal.NTAccount('BUILTIN\Administrators')))
Set-Acl -Path $tmp -AclObject $acl
Move-Item -Force $tmp $file
"ROAD_RATE_SAVED: $($doc.sypPerUsd) -> $file"
