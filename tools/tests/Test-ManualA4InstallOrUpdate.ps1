#Requires -Version 5.1
# ============================================================
# Test-ManualA4InstallOrUpdate.ps1
#
# اختبار سلوكي لـtools/manual-a4-print/install-or-update.ps1 في مجلد مؤقت فقط:
# المصدر هو المستودع نفسه، والتثبيت «قديم» مصطنع (server.js قديم، بلا مصدر الإداري)
# مع config.json وSumatra وnode وملفات بيانات وهمية يجب ألا تتغيّر. لا ProgramData ولا شبكة.
#
#   pwsh -NoProfile -File tools/tests/Test-ManualA4InstallOrUpdate.ps1
# ============================================================
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { Write-Verbose 'console encoding unchanged' }

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$iouScript = [IO.Path]::Combine($repoRoot, 'tools', 'manual-a4-print', 'install-or-update.ps1')
$shell = (Get-Process -Id $PID).Path

$script:pass = 0
$script:fail = 0
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:pass++; Write-Host "  ok  : $Message" }
    else { $script:fail++; Write-Host "  FAIL: $Message" -ForegroundColor Red }
}
function P([string]$Root, [string]$Rel) { [IO.Path]::Combine([string[]](@($Root) + $Rel.Split('/'))) }
function Sha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Put([string]$Path, [string]$Text) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Path) | Out-Null
    [IO.File]::WriteAllText($Path, $Text, (New-Object Text.UTF8Encoding($false)))
}
function Invoke-Iou([string[]]$ScriptArgs) {
    $pre = @('-NoProfile', '-NonInteractive')
    if ($env:OS -eq 'Windows_NT') { $pre += @('-ExecutionPolicy', 'Bypass') }
    $old = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $shell @pre -File $iouScript @ScriptArgs 2>&1 | ForEach-Object { "$_" }
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $old }
    return [pscustomobject]@{ Code = $code; Out = (@($out) -join "`n") }
}
function Get-FreePort {
    $l = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, 0)
    $l.Start(); $port = $l.LocalEndpoint.Port; $l.Stop()
    return $port
}

$base = Join-Path ([IO.Path]::GetTempPath()) ('ozk-iou-' + [guid]::NewGuid().ToString('N'))
try {
    $inst = Join-Path $base 'ManualA4Print'
    $app = Join-Path $inst 'app'
    $port = Get-FreePort
    # تثبيت قديم: server.js قديم، بلا lib/edari-source.js ولا وحدة المزوّد.
    Put (P $app 'tools/manual-a4-print/server.js') '// old server 2026-11-26'
    Put (P $app 'tools/manual-a4-print/VERSION') "old`n"
    Put (P $app 'tools/manual-a4-print/lib/old-only.js') '// stale file kept'
    Copy-Item -LiteralPath (P $repoRoot 'tools/manual-a4-print/package-lock.json') -Destination (P $app 'tools/manual-a4-print/package-lock.json')
    Put (P $app 'tools/manual-a4-print/config.json') ('{"port":' + $port + ',"dryRun":false,"printerName":"Local Canon"}')
    Put (P $app 'tools/manual-a4-print/bin/SumatraPDF.exe') 'fake sumatra'
    Put (P $app 'tools/manual-a4-print/node_modules/mssql/index.js') 'fake module'
    Put (P $app 'runtime/node.exe') 'fake node'
    Put (P $inst 'sql.secret') 'fake secret'
    Put (P $inst 'road-invoice-rate.json') '{"schema":"ozk.road-invoice-rate.v1","sypPerUsd":13000}'
    Put (P $inst 'customer-phones.json') '{"schema":"ozk.customer-phone-book.v1","phones":{}}'
    $guarded = @('tools/manual-a4-print/config.json', 'tools/manual-a4-print/bin/SumatraPDF.exe', 'tools/manual-a4-print/node_modules/mssql/index.js', 'runtime/node.exe') | ForEach-Object { P $app $_ }
    $guarded += @('sql.secret', 'road-invoice-rate.json', 'customer-phones.json') | ForEach-Object { P $inst $_ }
    $before = @{}
    foreach ($g in $guarded) { $before[$g] = Sha $g }
    $oldServerSha = Sha (P $app 'tools/manual-a4-print/server.js')
    $common = @('-InstallRoot', $inst, '-SourceRoot', $repoRoot)

    # ١) خطة فقط: -DryRun و-WhatIf لا يكتبان شيئاً
    foreach ($flag in @('-DryRun', '-WhatIf')) {
        $r = Invoke-Iou ($common + @($flag))
        Assert-True ($r.Code -eq 0) "$flag exits 0"
        Assert-True ($r.Out -match 'DRY_RUN: nothing changed') "$flag reports no change"
        Assert-True ($r.Out -match 'PLAN: changed tools/manual-a4-print/server\.js') "$flag plans server.js as changed"
        Assert-True ($r.Out -match 'PLAN: new tools/manual-a4-print/lib/edari-source\.js') "$flag plans the Edari source as new"
        Assert-True ((Sha (P $app 'tools/manual-a4-print/server.js')) -eq $oldServerSha) "$flag left server.js untouched"
        Assert-True (-not (Test-Path (Join-Path $inst 'backups'))) "$flag made no backup"
    }

    # ٢) الخادم يعمل (المنفذ من config.json يردّ) ⇒ رفض بلا كتابة
    $listener = New-Object Net.Sockets.TcpListener ([Net.IPAddress]::Loopback, $port)
    $listener.Start()
    try {
        $r = Invoke-Iou $common
        Assert-True ($r.Code -ne 0) 'running server: refused'
        Assert-True ($r.Out -match 'SERVER_RUNNING') 'running server: SERVER_RUNNING message'
        Assert-True ((Sha (P $app 'tools/manual-a4-print/server.js')) -eq $oldServerSha) 'running server: nothing copied'
    } finally { $listener.Stop() }

    # ٣) التحديث الفعلي
    $r = Invoke-Iou $common
    Assert-True ($r.Code -eq 0) ('update exits 0: ' + $r.Out.Split("`n")[-1])
    Assert-True ($r.Out -match 'UPDATE_OK: new=\d+ changed=\d+ verified=\d+') 'update reports UPDATE_OK'
    Assert-True ($r.Out -match 'EXTRA_KEPT: tools/manual-a4-print/lib/old-only\.js') 'stale installed file reported and kept'
    # كل ملف في قائمة الحزمة (bundle-files.json) مثبت ومطابق للمستودع بالبصمة.
    $bundle = [IO.File]::ReadAllText((P $repoRoot 'tools/manual-a4-print/bundle-files.json')) | ConvertFrom-Json
    $expected = @()
    foreach ($entry in $bundle.files) {
        if (-not ([string]$entry).EndsWith('/')) { $expected += [string]$entry; continue }
        $root = P $repoRoot ([string]$entry).TrimEnd('/')
        foreach ($f in Get-ChildItem -LiteralPath $root -Recurse -File) {
            $expected += ([string]$entry) + (($f.FullName.Substring((Get-Item -LiteralPath $root).FullName.Length).TrimStart('\', '/')) -replace '\\', '/')
        }
    }
    $mismatch = @($expected | Where-Object { $d = P $app $_; -not (Test-Path -LiteralPath $d) -or (Sha $d) -ne (Sha (P $repoRoot $_)) })
    Assert-True ($expected.Count -gt 40 -and $mismatch.Count -eq 0) ("installed = repo for all $($expected.Count) bundle files; mismatches: " + ($mismatch -join ', '))
    foreach ($rel in @('tools/manual-a4-print/lib/edari-source.js', 'tools/manual-a4-print/lib/syp-view.js', 'tools/manual-a4-print/set-road-invoice-rate.ps1', 'tools/edari-read/queries/invoice_heads_by_number.sql')) {
        Assert-True ($expected -contains $rel) "bundle includes $rel"
    }
    foreach ($g in $guarded) { Assert-True ((Sha $g) -eq $before[$g]) "preserved: $g" }
    Assert-True (Test-Path (P $app 'tools/manual-a4-print/lib/old-only.js')) 'stale file not deleted'
    Assert-True ((Get-Content -Raw (P $app 'tools/manual-a4-print/VERSION')).Trim() -ne 'old') 'VERSION updated'
    $backups = @(Get-ChildItem -LiteralPath (Join-Path $inst 'backups') -Directory)
    Assert-True ($backups.Count -eq 1) 'one timestamped backup'
    $bk = $backups[0]
    $mf = [IO.File]::ReadAllText((Join-Path $bk.FullName 'manifest.json')) | ConvertFrom-Json
    Assert-True (@($mf.files | Where-Object { $_.rel -eq 'tools/manual-a4-print/server.js' -and $_.sha256 -eq $oldServerSha }).Count -eq 1) 'backup holds the old server.js with its hash'
    Assert-True (@($mf.created) -contains 'tools/manual-a4-print/lib/edari-source.js') 'backup lists new files for rollback'
    Assert-True (-not (Test-Path (Join-Path $bk.FullName 'files/tools/manual-a4-print/config.json'))) 'config.json is never part of the update'

    # ٤) تحديث ثانٍ: لا شيء جديد
    $r = Invoke-Iou $common
    Assert-True ($r.Code -eq 0 -and $r.Out -match 'UPDATE_OK: new=0 changed=0') 'second update copies nothing'

    # ٥) package-lock مختلف ⇒ رفض
    $lock = P $app 'tools/manual-a4-print/package-lock.json'
    $lockText = [IO.File]::ReadAllText($lock)
    Put $lock ($lockText + ' ')
    $r = Invoke-Iou $common
    Assert-True ($r.Code -ne 0 -and $r.Out -match 'DEPENDENCIES_CHANGED') 'changed package-lock refused'
    Put $lock $lockText

    # ٦) الاسترجاع إلى النسخة الأولى
    $r = Invoke-Iou ($common + @('-Rollback', $bk.Name, '-DryRun'))
    Assert-True ($r.Code -eq 0 -and $r.Out -match 'ROLLBACK_PLAN' -and $r.Out -match 'DRY_RUN') 'rollback dry run'
    Assert-True (Test-Path (P $app 'tools/manual-a4-print/lib/edari-source.js')) 'rollback dry run changed nothing'
    $r = Invoke-Iou ($common + @('-Rollback', $bk.Name))
    Assert-True ($r.Code -eq 0 -and $r.Out -match 'ROLLBACK_OK') ('rollback exits 0: ' + $r.Out.Split("`n")[-1])
    Assert-True ((Sha (P $app 'tools/manual-a4-print/server.js')) -eq $oldServerSha) 'rollback restored the old server.js'
    Assert-True (-not (Test-Path (P $app 'tools/manual-a4-print/lib/edari-source.js'))) 'rollback removed files the update created'
    Assert-True ((Get-Content -Raw (P $app 'tools/manual-a4-print/VERSION')).Trim() -eq 'old') 'rollback restored VERSION'
    foreach ($g in $guarded) { Assert-True ((Sha $g) -eq $before[$g]) "preserved after rollback: $g" }
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $inst 'backups') -Directory | Where-Object { $_.Name -like '*-pre-rollback*' }).Count -eq 1) 'rollback backed up the current state first'

    # ٧) نسخة احتياطية معدّلة ⇒ رفض الاسترجاع
    Put (P $bk.FullName 'files/tools/manual-a4-print/server.js') '// tampered'
    $r = Invoke-Iou ($common + @('-Rollback', $bk.Name))
    Assert-True ($r.Code -ne 0 -and $r.Out -match 'BACKUP_INVALID') 'tampered backup refused'

    # ٨) تخطيط غير معروف ⇒ رفض بلا كتابة
    $flat = Join-Path $base 'Flat'
    Put (Join-Path $flat 'server.js') '// flat'
    $r = Invoke-Iou @('-InstallRoot', $flat, '-SourceRoot', $repoRoot)
    Assert-True ($r.Code -ne 0 -and $r.Out -match 'LAYOUT_UNRECOGNIZED') 'flat layout refused'
    Assert-True (-not (Test-Path (Join-Path $flat 'app'))) 'flat layout: nothing created'

    # ٩) حراسات ثابتة على النص
    $src = [IO.File]::ReadAllText($iouScript)
    $bytes = [IO.File]::ReadAllBytes($iouScript)
    Assert-True ($bytes[0] -eq 0xEF -and $bytes[1] -eq 0xBB -and $bytes[2] -eq 0xBF) 'UTF-8 BOM for PowerShell 5.1'
    Assert-True ($src -notmatch '(?i)git\s+(pull|fetch|reset|checkout|merge)') 'no git pull/reset on the device'
    Assert-True ($src -notmatch '(?i)Register-ScheduledTask|Disable-ScheduledTask|Stop-ScheduledTask|schtasks') 'no scheduled-task changes'
    Assert-True ($src -notmatch '(?i)Invoke-Sqlcmd|SqlConnection|OdbcConnection') 'no database access'
} catch {
    $script:fail++
    Write-Host ('  FAIL: unexpected error: ' + $_.Exception.Message + ' @ ' + $_.InvocationInfo.PositionMessage) -ForegroundColor Red
} finally {
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("Test-ManualA4InstallOrUpdate: {0} PASS, {1} FAIL" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
