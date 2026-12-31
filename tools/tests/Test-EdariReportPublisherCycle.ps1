#Requires -Version 5.1
# ============================================================
# Test-EdariReportPublisherCycle.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Behavioural test for tools/edari-read/run-edari-report-publisher.ps1, the
# cycle wrapper that the every-minute task runs (owner, 2026-12-12):
#   1. one cycle at a time: a held publisher.lock -> BUSY, exit 0, no node call;
#   2. no domain on Edari -> IDLE, exit 0, nothing reported;
#   3. a failure before the publish step while publishing is enabled
#      (-Apply + publish-enabled.flag) is reported once (--report-failure
#      --apply), exit non-zero, and no secret value reaches the log;
#   4. the same failure without the flag reports nothing (dry run);
#   5. the lock is released when the process ends (next run is not BUSY).
#   6. the wrapper's own builder step finds every report builder in the repo files
#      (2026-12-31: moving two helpers to lib\bulletin-stock.ps1 stopped every cycle).
# node is replaced by a fake .cmd (-NodeExe) that records its arguments, so
# there is no Edari, no Ameen, no network and no Supabase.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-EdariReportPublisherCycle.ps1
# ============================================================
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$wrapper = Join-Path $repoRoot 'tools\edari-read\run-edari-report-publisher.ps1'
$psExe = (Get-Process -Id $PID).Path

$failures = New-Object System.Collections.ArrayList
function Add-Failure([string]$m) { [void]$failures.Add($m); Write-Host "  FAIL: $m" -ForegroundColor Red }
function Add-Pass([string]$m) { Write-Host "  ok  : $m" -ForegroundColor Green }
function Assert-True([bool]$Condition, [string]$Message) { if ($Condition) { Add-Pass $Message } else { Add-Failure $Message } }

$base = Join-Path ([IO.Path]::GetTempPath()) ('ozk-edari-pub-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $base -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

function New-FakeNode([string]$Dir, [string]$ModesJson) {
    New-Item -ItemType Directory -Path $Dir -Force | Out-Null
    $calls = Join-Path $Dir 'calls.txt'
    $modesFile = Join-Path $Dir 'modes-answer.txt'
    [IO.File]::WriteAllText($modesFile, $ModesJson, $utf8)
    $cmd = @(
        '@echo off',
        ('echo %* >> "' + $calls + '"'),
        'echo %* | findstr /C:"--check-modes" >nul',
        ('if not errorlevel 1 ( type "' + $modesFile + '" & exit /b 0 )'),
        'echo {"status":"failure_reported"}',
        'exit /b 0'
    ) -join "`r`n"
    $exe = Join-Path $Dir 'fake-node.cmd'
    [IO.File]::WriteAllText($exe, $cmd, (New-Object System.Text.ASCIIEncoding))
    return @{ Exe = $exe; Calls = $calls }
}
function Invoke-Wrapper([string[]]$WrapperArgs) {
    # The child's stderr (a failed cycle throws) must not become a terminating error here under 5.1.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File $wrapper @WrapperArgs 2>&1 | ForEach-Object { [string]$_ }
    return @{ Code = $LASTEXITCODE; Out = ($out -join "`n") }
}
function Read-Calls([string]$Path) { if (Test-Path -LiteralPath $Path) { return [IO.File]::ReadAllText($Path) } return '' }
function Read-Log([string]$StateDir) {
    $f = @(Get-ChildItem -LiteralPath $StateDir -Filter 'publisher-*.log' -ErrorAction SilentlyContinue)
    if ($f.Count -eq 0) { return '' }
    return [IO.File]::ReadAllText($f[0].FullName)
}

$activeJson = '{"modesState":"ok","active":["customer_invoices"]}'
$secret = 'S3cr3t-Value-Never-Logged'
$envFile = Join-Path $base 'worker.env'
[IO.File]::WriteAllText($envFile, ("TOBACCO_SUPABASE_PUBLIC_KEY=pk`r`nACCOUNTING_WORKER_EMAIL=w@example.invalid`r`nACCOUNTING_WORKER_PASSWORD=" + $secret + "`r`n"), $utf8)

try {
    Write-Host '6. report builders load and build'
    $src = [IO.File]::ReadAllText($wrapper)
    $from = $src.IndexOf('$builderNames = @('); $to = $src.IndexOf('Add-Type -AssemblyName System.Web.Extensions')
    Assert-True ($from -gt 0 -and $to -gt $from) 'the builder step is where the test expects it'
    $built = & {
        $ameenAgent = Join-Path $repoRoot 'tools\ameen-sync-agent.ps1'
        $bulletinLib = Join-Path $repoRoot 'tools\lib\bulletin-stock.ps1'
        . ([ScriptBlock]::Create($src.Substring($from, $to - $from)))
        $stockRow = [PSCustomObject]@{ item_name = 'Sample Item'; stock_qty = 100; unit1_name = 'pack'; unit2_name = 'box'; unit2_factor = 50 }
        $balanceRow = [PSCustomObject]@{ customer_name = 'Sample Customer'; balance = 5; credit_limit = 0; remaining_limit = 0
            last_payment_amount = 0; last_payment_date = $null; last_payment_notes = ''; recent_payments_json = '[]'; recent_movements_json = '[]' }
        @{ Stock = (Build-InventoryReport -Rows @($stockRow) -LowThreshold 50); Balances = (Build-CustomerBalanceReport -Rows @($balanceRow)) }
    }
    Assert-True (@($built.Stock.Items).Count -eq 1) 'the inventory report is built from one row'
    Assert-True (@($built.Balances.Items).Count -eq 1) 'the balance report is built from one row'

    Write-Host '1. lock held -> BUSY'
    $s1 = Join-Path $base 'state1'
    New-Item -ItemType Directory -Path $s1 -Force | Out-Null
    $n1 = New-FakeNode (Join-Path $base 'node1') $activeJson
    $held = [IO.File]::Open((Join-Path $s1 'publisher.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try {
        $r = Invoke-Wrapper @('-StateDir', $s1, '-NodeExe', $n1.Exe, '-EnvFile', $envFile)
    } finally { $held.Dispose() }
    Assert-True ($r.Code -eq 0) "busy cycle exits 0 (got $($r.Code))"
    Assert-True ($r.Out -match 'BUSY') 'busy cycle prints BUSY'
    Assert-True ((Read-Calls $n1.Calls) -eq '') 'busy cycle never calls node'
    Assert-True ((Read-Log $s1) -match 'SKIP previous cycle still running') 'busy cycle is logged'

    Write-Host '2. no domain on Edari -> IDLE'
    $s2 = Join-Path $base 'state2'
    $n2 = New-FakeNode (Join-Path $base 'node2') '{"modesState":"ok","active":[]}'
    New-Item -ItemType Directory -Path $s2 -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $s2 'publish-enabled.flag'), 'test', $utf8)
    $r = Invoke-Wrapper @('-StateDir', $s2, '-NodeExe', $n2.Exe, '-EnvFile', $envFile, '-Apply')
    Assert-True ($r.Code -eq 0) "idle exits 0 (got $($r.Code))"
    Assert-True ($r.Out -match 'IDLE') 'idle prints IDLE'
    $c2 = Read-Calls $n2.Calls
    Assert-True ($c2 -match '--check-modes' -and $c2 -notmatch '--report-failure') 'idle: modes checked, nothing reported'

    Write-Host '3. failure with publishing enabled -> reported once'
    $s3 = Join-Path $base 'state3'
    $n3 = New-FakeNode (Join-Path $base 'node3') $activeJson
    New-Item -ItemType Directory -Path $s3 -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $s3 'publish-enabled.flag'), 'test', $utf8)
    # ReferenceDir is empty -> "reference file missing" before any snapshot.
    $r = Invoke-Wrapper @('-StateDir', $s3, '-ReferenceDir', (Join-Path $base 'empty-ref'), '-NodeExe', $n3.Exe, '-EnvFile', $envFile, '-Apply')
    $c3 = Read-Calls $n3.Calls
    Assert-True ($r.Code -ne 0) "failed cycle exits non-zero (got $($r.Code))"
    Assert-True (([regex]::Matches($c3, '--report-failure')).Count -eq 1) 'failure reported exactly once'
    Assert-True ($c3 -match 'reference file missing' -and $c3 -match '--apply') 'report carries the reason and --apply'
    $log3 = Read-Log $s3
    Assert-True ($log3 -match 'failure reported exit=0') 'report result is logged'
    Assert-True (($log3 + $c3 + $r.Out) -notmatch [regex]::Escape($secret)) 'the worker password appears nowhere'
    Assert-True ($c3 -notmatch 'edari-snapshot|--snapshot') 'no snapshot or producer after the failure'

    Write-Host '4. same failure without the flag -> nothing reported'
    $s4 = Join-Path $base 'state4'
    $n4 = New-FakeNode (Join-Path $base 'node4') $activeJson
    New-Item -ItemType Directory -Path $s4 -Force | Out-Null
    $r = Invoke-Wrapper @('-StateDir', $s4, '-ReferenceDir', (Join-Path $base 'empty-ref'), '-NodeExe', $n4.Exe, '-EnvFile', $envFile, '-Apply')
    Assert-True ($r.Code -ne 0) 'dry failure still exits non-zero'
    Assert-True ((Read-Calls $n4.Calls) -notmatch '--report-failure') 'no report without publish-enabled.flag'

    Write-Host '5. lock released when the process ends'
    $r = Invoke-Wrapper @('-StateDir', $s3, '-ReferenceDir', (Join-Path $base 'empty-ref'), '-NodeExe', $n3.Exe, '-EnvFile', $envFile, '-Apply')
    Assert-True ($r.Out -notmatch 'BUSY') 'a run after a failed run is not BUSY'
} finally {
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
    Write-Host ("FAILED: {0} check(s)" -f $failures.Count) -ForegroundColor Red
    exit 1
}
Write-Host 'Edari report publisher cycle: all checks passed' -ForegroundColor Green
exit 0
