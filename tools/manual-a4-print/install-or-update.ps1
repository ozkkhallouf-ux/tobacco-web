# تثبيت/تحديث أداة «OZK - طباعة فواتير A4» من نسخة المستودع إلى C:\ProgramData\OZK\ManualA4Print\app
# مع نسخة احتياطية مؤرّخة وتحقق SHA256 واسترجاع. PowerShell 5.1 (يعمل أيضاً على pwsh 7 للاختبار).
#
#   powershell -ExecutionPolicy Bypass -File install-or-update.ps1 -DryRun          خطة فقط، لا يكتب شيئاً
#   powershell -ExecutionPolicy Bypass -File install-or-update.ps1 -WhatIf          مثل -DryRun
#   powershell -ExecutionPolicy Bypass -File install-or-update.ps1                  تحديث (يرفض إن كان الخادم يعمل)
#   powershell -ExecutionPolicy Bypass -File install-or-update.ps1 -StopServer      يوقف خادم الأداة أولاً ثم يحدّث
#   powershell -ExecutionPolicy Bypass -File install-or-update.ps1 -Rollback app-20261205-101500
#
# ما يُنسخ: قائمة tools/manual-a4-print/bundle-files.json نفسها التي يبني منها build-manual-a4-print-bundle.mjs
# (القالب والخط والشعار، الأداة، قراءة الإداري الموجّهة، ووحدة المزوّد)، بالتخطيط النسبي للمستودع داخل app\.
#
# ما لا يُمسّ أبداً:
#   • config.json المحلي، وnode_modules، وbin\SumatraPDF.exe، وruntime\node.exe (قائمة preserve في bundle-files.json)
#   • sql.secret وroad-invoice-rate.json وcustomer-phones.json في جذر ProgramData\OZK\ManualA4Print (خارج app\)
#   • سجل الطباعة في %LOCALAPPDATA%\OZK\ManualA4Print (خارج ProgramData كلياً)
#   تُحسب بصمة كل ملف محفوظ قبل التحديث وبعده؛ أي تغيّر ⇒ استرجاع تلقائي ورفض.
#
# الحمايات:
#   • خادم الأداة يعمل (المنفذ يردّ أو عملية node لـserver.js من هذا التثبيت) ⇒ رفض، إلا مع -StopServer.
#   • package-lock.json تغيّر ⇒ رفض: الاعتماديات تحتاج حزمة جديدة من build-manual-a4-print-bundle.mjs (npm ci).
#   • تخطيط غير معروف (server.js في جذر التثبيت بلا app\) ⇒ رفض بلا أي كتابة.
#   • كل ملف منسوخ يُتحقق من SHA256 مقابل المصدر؛ فشل أي خطوة ⇒ استرجاع من النسخة الاحتياطية.
#   • النسخة الاحتياطية في backups\app-<التاريخ> تحت جذر التثبيت: صور الملفات قبل الكتابة + manifest بالبصمات
#     وقائمة الملفات الجديدة (تُحذف عند الاسترجاع). -Rollback يتحقق من بصمات النسخة قبل استعمالها، ويأخذ نسخة
#     احتياطية للحالة الحالية أولاً.
#
# لا يتصل بالأمين ولا بالإداري ولا بالطابعة، ولا يلمس مهمة الطباعة التلقائية ولا اختصار سطح المكتب (install.ps1).
[CmdletBinding(SupportsShouldProcess = $true)]
param(
    [string]$InstallRoot = '',
    [string]$SourceRoot = '',
    [switch]$DryRun,
    [string]$Rollback = '',
    [switch]$StopServer
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

if (-not $InstallRoot) { $InstallRoot = Join-Path $env:ProgramData 'OZK\ManualA4Print' }
if (-not $SourceRoot) { $SourceRoot = [IO.Path]::Combine($PSScriptRoot, '..', '..') }
$InstallRoot = [IO.Path]::GetFullPath($InstallRoot)
$SourceRoot = [IO.Path]::GetFullPath($SourceRoot)
$AppRoot = Join-Path $InstallRoot 'app'
$BackupRoot = Join-Path $InstallRoot 'backups'
$Preview = [bool]$DryRun -or [bool]$WhatIfPreference
# -WhatIf = -DryRun بالضبط: الخطة يقرّرها $Preview وحده. نُطفئ WhatIfPreference بعد قراءته كي لا تتصرّف
# الأوامر الداخلية (القراءة والبصمات) بطريقة ShouldProcess مختلفة على PS 5.1 فيختلف ناتج الخطة عن -DryRun.
$WhatIfPreference = $false
$ToolRel = 'tools/manual-a4-print'
# ملفات البيانات خارج app\: تُراقب بصمتها فقط، ولا تُكتب.
$DataFiles = @('sql.secret', 'road-invoice-rate.json', 'customer-phones.json')

function Get-Sha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Join-Rel([string]$Root, [string]$Rel) { Join-Path $Root ($Rel -replace '/', [IO.Path]::DirectorySeparatorChar) }
function Write-Utf8NoBom([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false))) }
# ملفات مجلد بمسارات نسبية بـ/، مبنية من أسماء العناصر وحدها (لا قصّ لمسار كامل قد يرد باسم 8.3 القصير).
function Get-RelFiles([string]$Dir, [string]$Prefix = '') {
    foreach ($item in @(Get-ChildItem -LiteralPath $Dir -Force)) {
        if ($item.PSIsContainer) { Get-RelFiles $item.FullName ($Prefix + $item.Name + '/') }
        else { $Prefix + $item.Name }
    }
}

function Read-Bundle {
    $file = Join-Rel $SourceRoot "$ToolRel/bundle-files.json"
    if (-not (Test-Path -LiteralPath $file)) { throw "SOURCE_INVALID: $file not found (is -SourceRoot the repository root?)" }
    $b = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    if ($b.schema -ne 'ozk.manual-a4-print.bundle.v1') { throw "SOURCE_INVALID: unknown bundle schema in $file" }
    return $b
}

function Test-Preserved([string]$Rel, $Preserve) {
    foreach ($p in $Preserve) {
        if ($p.EndsWith('/')) { if ($Rel.StartsWith($p, [StringComparison]::OrdinalIgnoreCase)) { return $true } }
        elseif ($Rel -ieq $p) { return $true }
    }
    return $false
}

# قائمة الملفات (مسارات نسبية بـ/) من المصدر؛ المجلدات تُوسَّع بكل ملفاتها.
function Get-SourceFiles($Bundle) {
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($entry in $Bundle.files) {
        $rel = ([string]$entry).TrimEnd('/')
        $full = Join-Rel $SourceRoot $rel
        if ($entry.EndsWith('/')) {
            if (-not (Test-Path -LiteralPath $full -PathType Container)) { throw "SOURCE_INVALID: folder missing $rel" }
            foreach ($sub in @(Get-RelFiles $full)) { $out.Add("$rel/$sub") }
        } else {
            if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { throw "SOURCE_INVALID: file missing $rel" }
            $out.Add($rel)
        }
    }
    foreach ($r in $out) { if (Test-Preserved $r $Bundle.preserve) { throw "SOURCE_INVALID: $r is a preserved path and is never copied" } }
    return @($out | Sort-Object -Unique)
}

function Get-ServerPort {
    $cfg = Join-Rel $AppRoot "$ToolRel/config.json"
    if (Test-Path -LiteralPath $cfg) {
        try {
            $c = [IO.File]::ReadAllText($cfg).TrimStart([char]0xFEFF) | ConvertFrom-Json
            if ($c.PSObject.Properties['port'] -and $c.port) { return [int]$c.port }
        } catch { }
    }
    return 47616
}

function Test-PortOpen([int]$Port) {
    $c = New-Object Net.Sockets.TcpClient
    try { return [bool]$c.ConnectAsync('127.0.0.1', $Port).Wait(1000) } catch { return $false } finally { $c.Close() }
}

# عمليات node لخادم هذه الأداة: من runtime هذا التثبيت أو سطر أوامرها يذكر مجلد app، أو المستمعة على منفذ الأداة
# وهي node.exe تشغّل server.js (القاعدة نفسها في launch.ps1). على غير Windows: لا شيء (الفحص بالمنفذ وحده).
function Get-ServerProcessIds([int]$Port) {
    if ($env:OS -ne 'Windows_NT') { return @() }
    $ids = @()
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue)) {
        $cl = [string]$p.CommandLine
        $exe = [string]$p.ExecutablePath
        if ($cl -notmatch 'server\.js') { continue }
        if ($cl.IndexOf($AppRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0 -or $exe.StartsWith($InstallRoot, [StringComparison]::OrdinalIgnoreCase)) { $ids += [int]$p.ProcessId }
    }
    foreach ($procId in @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
        if ($p -and $p.Name -eq 'node.exe' -and [string]$p.CommandLine -match 'server\.js') { $ids += [int]$procId }
    }
    return @($ids | Select-Object -Unique)
}

function Assert-ServerStopped {
    $port = Get-ServerPort
    $ids = @(Get-ServerProcessIds $port)
    $open = Test-PortOpen $port
    if (-not $open -and $ids.Count -eq 0) { "SERVER: not running (port $port)"; return }
    if ($Preview) { "SERVER_RUNNING: port $port answers; the real run needs the tool closed or -StopServer"; return }
    if (-not $StopServer) { throw "SERVER_RUNNING: the manual A4 print server is running (port $port). Close the tool or pass -StopServer." }
    foreach ($procId in $ids) { Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue }
    $deadline = (Get-Date).AddSeconds(10)
    while ((Test-PortOpen $port) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 300 }
    if (Test-PortOpen $port) { throw "SERVER_STILL_RUNNING: port $port still answers after stopping $($ids.Count) process(es); not updating." }
    "SERVER_STOPPED: $($ids.Count) process(es) on port $port"
}

# بصمات ما يجب ألا يتغيّر: ملفات preserve الموجودة (بلا node_modules، فلا تُكتب أصلاً) وملفات البيانات.
function Get-GuardedHashes($Bundle) {
    $h = @{}
    foreach ($p in $Bundle.preserve) {
        if ($p -like '*node_modules/') { continue }
        $full = Join-Rel $AppRoot $p.TrimEnd('/')
        if (Test-Path -LiteralPath $full -PathType Leaf) { $h["app/$p"] = Get-Sha $full }
        elseif (Test-Path -LiteralPath $full -PathType Container) {
            foreach ($sub in @(Get-RelFiles $full)) { $h["app/$p$sub"] = Get-Sha (Join-Rel $full $sub) }
        }
    }
    foreach ($d in $DataFiles) {
        $full = Join-Path $InstallRoot $d
        if (Test-Path -LiteralPath $full -PathType Leaf) { $h["data/$d"] = Get-Sha $full }
    }
    return $h
}

function Assert-GuardedUnchanged($Before, $Bundle) {
    $after = Get-GuardedHashes $Bundle
    foreach ($k in $Before.Keys) {
        if (-not $after.ContainsKey($k) -or $after[$k] -ne $Before[$k]) { throw "PRESERVED_CHANGED: $k" }
    }
}

# نسخة احتياطية لصور الملفات قبل الكتابة. $Rels: ما سيُكتب فوقه أو يُحذف؛ الموجود منها يُنسخ، والغائب يُسجَّل «جديداً».
function New-Backup([string[]]$Rels, [string]$Suffix, [string]$Note) {
    $name = 'app-' + (Get-Date).ToString('yyyyMMdd-HHmmss') + $Suffix
    $dir = Join-Path $BackupRoot $name
    $n = 1
    while (Test-Path -LiteralPath $dir) { $n++; $dir = Join-Path $BackupRoot "$name-$n" }
    $filesDir = Join-Path $dir 'files'
    New-Item -ItemType Directory -Force -Path $filesDir | Out-Null
    $saved = @()
    $created = @()
    foreach ($rel in $Rels) {
        $src = Join-Rel $AppRoot $rel
        if (Test-Path -LiteralPath $src -PathType Leaf) {
            $dst = Join-Rel $filesDir $rel
            New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
            Copy-Item -LiteralPath $src -Destination $dst -Force
            $sha = Get-Sha $src
            if ((Get-Sha $dst) -ne $sha) { throw "BACKUP_VERIFY_FAILED: $rel" }
            $saved += [ordered]@{ rel = $rel; sha256 = $sha }
        } else {
            $created += $rel
        }
    }
    $manifest = [ordered]@{
        schema = 'ozk.manual-a4-print.backup.v1'; createdAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
        appRoot = $AppRoot; note = $Note; files = @($saved); created = @($created)
    }
    Write-Utf8NoBom (Join-Path $dir 'manifest.json') (ConvertTo-Json -InputObject $manifest -Depth 5)
    return $dir
}

function Read-BackupManifest([string]$Dir) {
    $mf = Join-Path $Dir 'manifest.json'
    if (-not (Test-Path -LiteralPath $mf)) { throw "BACKUP_INVALID: $mf not found" }
    $m = [IO.File]::ReadAllText($mf) | ConvertFrom-Json
    if ($m.schema -ne 'ozk.manual-a4-print.backup.v1') { throw "BACKUP_INVALID: unknown schema in $mf" }
    foreach ($f in @($m.files | Where-Object { $_ })) {
        $b = Join-Rel (Join-Path $Dir 'files') $f.rel
        if (-not (Test-Path -LiteralPath $b -PathType Leaf) -or (Get-Sha $b) -ne $f.sha256) { throw "BACKUP_INVALID: $($f.rel) missing or altered in $Dir" }
    }
    return $m
}

# يعيد app\ إلى حالة النسخة: كل ملف محفوظ يُعاد ويُتحقق منه، وكل ملف «جديد» يُحذف.
function Restore-Backup([string]$Dir) {
    $m = Read-BackupManifest $Dir
    foreach ($f in @($m.files | Where-Object { $_ })) {
        $dst = Join-Rel $AppRoot $f.rel
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $dst) | Out-Null
        Copy-Item -LiteralPath (Join-Rel (Join-Path $Dir 'files') $f.rel) -Destination $dst -Force
        if ((Get-Sha $dst) -ne $f.sha256) { throw "RESTORE_VERIFY_FAILED: $($f.rel)" }
    }
    foreach ($rel in @($m.created | Where-Object { $_ })) {
        $dst = Join-Rel $AppRoot $rel
        if (Test-Path -LiteralPath $dst -PathType Leaf) { Remove-Item -LiteralPath $dst -Force }
    }
    return $m
}

function Get-SourceVersion {
    $v = ''
    try {
        $git = Get-Command git -ErrorAction SilentlyContinue
        if ($git) { $v = (& git -C $SourceRoot rev-parse --short=12 HEAD 2>$null | Select-Object -First 1) }
    } catch { $v = '' }
    if (-not $v) { $v = 'repo-' + (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ') }
    return ([string]$v).Trim()
}

# ─── التخطيط ─────────────────────────────────────────────────────────────────
if ((Test-Path -LiteralPath (Join-Path $InstallRoot 'server.js')) -and -not (Test-Path -LiteralPath $AppRoot)) {
    throw "LAYOUT_UNRECOGNIZED: server.js found directly in $InstallRoot without app\ (expected app\tools\manual-a4-print\server.js). Nothing was changed."
}
$bundle = Read-Bundle
"SOURCE: $SourceRoot"
"INSTALL: $AppRoot"

# ─── الاسترجاع ───────────────────────────────────────────────────────────────
if ($Rollback) {
    $dir = if ([IO.Path]::IsPathRooted($Rollback)) { $Rollback } else { Join-Path $BackupRoot $Rollback }
    $dir = [IO.Path]::GetFullPath($dir)
    $m = Read-BackupManifest $dir
    "ROLLBACK_PLAN: restore $(@($m.files | Where-Object { $_ }).Count) file(s), remove $(@($m.created | Where-Object { $_ }).Count) new file(s) from $dir"
    Assert-ServerStopped
    if ($Preview) { 'DRY_RUN: nothing changed'; return }
    $guarded = Get-GuardedHashes $bundle
    $touch = @(@($m.files | Where-Object { $_ } | ForEach-Object { $_.rel }) + @($m.created | Where-Object { $_ }))
    $pre = New-Backup $touch '-pre-rollback' "before rollback to $dir"
    "BACKUP: $pre"
    try {
        [void](Restore-Backup $dir)
        Assert-GuardedUnchanged $guarded $bundle
    } catch {
        $err = $_
        try { [void](Restore-Backup $pre); "RESTORED_PRE_ROLLBACK: $pre" } catch { "RESTORE_FAILED: $($_.Exception.Message)" }
        throw $err
    }
    "ROLLBACK_OK: $dir"
    return
}

# ─── الخطة ───────────────────────────────────────────────────────────────────
$toolServer = Join-Rel $AppRoot "$ToolRel/server.js"
$fresh = -not (Test-Path -LiteralPath $toolServer)
$lockRel = [string]$bundle.dependencyLock
$installedLock = Join-Rel $AppRoot $lockRel
if (-not $fresh -and (Test-Path -LiteralPath $installedLock) -and (Get-Sha $installedLock) -ne (Get-Sha (Join-Rel $SourceRoot $lockRel))) {
    throw "DEPENDENCIES_CHANGED: $lockRel differs from the installed copy; build a new bundle (node scripts/build-manual-a4-print-bundle.mjs, npm ci) instead. Nothing was changed."
}
$files = Get-SourceFiles $bundle
$plan = @()
foreach ($rel in $files) {
    $src = Join-Rel $SourceRoot $rel
    $dst = Join-Rel $AppRoot $rel
    $srcSha = Get-Sha $src
    $state = if (-not (Test-Path -LiteralPath $dst -PathType Leaf)) { 'new' } elseif ((Get-Sha $dst) -ne $srcSha) { 'changed' } else { 'same' }
    $plan += [pscustomobject]@{ Rel = $rel; Src = $src; Dst = $dst; Sha = $srcSha; State = $state }
}
$todo = @($plan | Where-Object { $_.State -ne 'same' })
$version = Get-SourceVersion
foreach ($p in $todo) { "PLAN: $($p.State) $($p.Rel)" }
# ملفات مثبتة في مجلد مُدار وليست في المصدر: تبقى كما هي (لا حذف تلقائي)، وتُذكر فقط.
$known = @{}
foreach ($r in $files) { $known[$r.ToLowerInvariant()] = $true }
foreach ($entry in $bundle.files) {
    if (-not ([string]$entry).EndsWith('/')) { continue }
    $full = Join-Rel $AppRoot ([string]$entry).TrimEnd('/')
    if (-not (Test-Path -LiteralPath $full -PathType Container)) { continue }
    foreach ($sub in @(Get-RelFiles $full)) {
        $rel = ([string]$entry) + $sub
        if (-not $known.ContainsKey($rel.ToLowerInvariant())) { "EXTRA_KEPT: $rel" }
    }
}
"PLAN_SUMMARY: new=$(@($plan | Where-Object { $_.State -eq 'new' }).Count) changed=$(@($plan | Where-Object { $_.State -eq 'changed' }).Count) same=$(@($plan | Where-Object { $_.State -eq 'same' }).Count) version=$version fresh=$fresh"
if ($fresh) {
    foreach ($need in @("$ToolRel/node_modules/", "$ToolRel/bin/SumatraPDF.exe", 'runtime/node.exe')) {
        if (-not (Test-Path -LiteralPath (Join-Rel $AppRoot $need.TrimEnd('/')))) { "MISSING_RUNTIME: $need (comes from build-manual-a4-print-bundle.mjs; not copied by this script)" }
    }
}
Assert-ServerStopped
if ($Preview) { 'DRY_RUN: nothing changed'; return }

# ─── التنفيذ ─────────────────────────────────────────────────────────────────
$versionRel = "$ToolRel/VERSION"
$guarded = Get-GuardedHashes $bundle
New-Item -ItemType Directory -Force -Path $AppRoot | Out-Null
$backup = New-Backup (@($todo | ForEach-Object { $_.Rel }) + @($versionRel)) '' "update to $version from $SourceRoot"
"BACKUP: $backup"
try {
    foreach ($p in $todo) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $p.Dst) | Out-Null
        $tmp = $p.Dst + '.ozk-new'
        Copy-Item -LiteralPath $p.Src -Destination $tmp -Force
        if ((Get-Sha $tmp) -ne $p.Sha) { Remove-Item -LiteralPath $tmp -Force; throw "COPY_VERIFY_FAILED: $($p.Rel)" }
        Move-Item -LiteralPath $tmp -Destination $p.Dst -Force
    }
    Write-Utf8NoBom (Join-Rel $AppRoot $versionRel) ($version + "`n")
    # تحقق نهائي: كل ملف في القائمة = المصدر، وكل محفوظ لم يتغيّر.
    foreach ($p in $plan) { if ((Get-Sha $p.Dst) -ne $p.Sha) { throw "VERIFY_FAILED: $($p.Rel)" } }
    Assert-GuardedUnchanged $guarded $bundle
} catch {
    $err = $_
    try { [void](Restore-Backup $backup); "ROLLED_BACK: $backup" } catch { "RESTORE_FAILED: $($_.Exception.Message)" }
    throw $err
}
"UPDATE_OK: new=$(@($todo | Where-Object { $_.State -eq 'new' }).Count) changed=$(@($todo | Where-Object { $_.State -eq 'changed' }).Count) verified=$($plan.Count) version=$version backup=$backup"
