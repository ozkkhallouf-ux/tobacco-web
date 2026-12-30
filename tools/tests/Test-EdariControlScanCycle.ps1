#Requires -Version 5.1
# ============================================================
# Test-EdariControlScanCycle.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Behavioural test for tools/edari-read/run-edari-control-scan.ps1, the cycle
# wrapper of the control suite task:
#   1. one cycle at a time: a held control-scan.lock -> BUSY, exit 0, no node call;
#   2. -Apply without control-apply-enabled.flag -> dry run: no --apply, the worker
#      identity is never loaded, status.json records the success;
#   3. -Apply with the flag -> --apply, --domains and the window reach the worker,
#      the identity and OZK_CONTROL_APPLY are set for it, the password appears in
#      no log, status or output;
#   4. a failing scan -> non-zero exit, status.json keeps the last success and
#      counts consecutive failures; an incomplete pass is a failure too;
#   5. the lock is released when the process ends; a success resets the counter;
#   6. sales analytics step: only with -Apply and sales-analytics-apply-enabled.flag, on
#      the same snapshot, with OZK_SALES_ANALYTICS_APPLY (not OZK_CONTROL_APPLY); a failing
#      sales step is recorded in its own status block and never fails the control cycle.
# node is replaced by a fake .cmd that runs a tiny JS stand-in, and the snapshot by
# a fake script, so there is no Edari, no Ameen, no network and no Supabase.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-EdariControlScanCycle.ps1
# ============================================================
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$wrapper = Join-Path $repoRoot 'tools\edari-read\run-edari-control-scan.ps1'
$psExe = (Get-Process -Id $PID).Path

$failures = New-Object System.Collections.ArrayList
function Add-Failure([string]$m) { [void]$failures.Add($m); Write-Host "  FAIL: $m" -ForegroundColor Red }
function Add-Pass([string]$m) { Write-Host "  ok  : $m" -ForegroundColor Green }
function Assert-True([bool]$Condition, [string]$Message) { if ($Condition) { Add-Pass $Message } else { Add-Failure $Message } }

$base = Join-Path ([IO.Path]::GetTempPath()) ('ozk-control-scan-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
New-Item -ItemType Directory -Path $base -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)

# Fake snapshot: same parameters as edari-snapshot.ps1, prints a folder with a manifest.
$fakeSnap = Join-Path $base 'fake-snapshot.ps1'
[IO.File]::WriteAllText($fakeSnap, @'
param([string]$Alias, [string]$Profile, [string]$OutRoot)
$d = Join-Path $OutRoot ('snap-' + [guid]::NewGuid().ToString('N').Substring(0, 6))
New-Item -ItemType Directory -Path $d -Force | Out-Null
Set-Content -LiteralPath (Join-Path $d 'manifest.json') -Value '{"profile":"full"}'
Write-Output $d
'@, $utf8)

# Fake worker: records its arguments and whether the identity is present (never its value),
# then writes summary.json into --out according to MODE (ok | fail | incomplete).
$fakeJs = Join-Path $base 'fake-scan.js'
[IO.File]::WriteAllText($fakeJs, @'
const fs = require("fs"), path = require("path");
const argv = process.argv.slice(2);
const val = (k) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : null; };
const dir = path.dirname(process.argv[1]);
if (/edari-sales-analytics\.js$/.test(argv[0] || "")) {
  const smf = path.join(dir, "sales-mode.txt");
  const smode = fs.existsSync(smf) ? fs.readFileSync(smf, "utf8").trim() : "ok";
  fs.appendFileSync(path.join(dir, "sales-calls.txt"), JSON.stringify({ argv, identity: Boolean(process.env.ACCOUNTING_WORKER_PASSWORD), salesEnv: process.env.OZK_SALES_ANALYTICS_APPLY || null, controlEnv: process.env.OZK_CONTROL_APPLY || null }) + "\n");
  if (smode === "fail") { console.error("edari-sales-analytics: rpc failed"); process.exit(1); }
  const ss = { ok: true, complete: true, applied: argv.includes("--apply"), factCount: 7, sent: { passId: 11, daysChanged: 2, facts: 7 } };
  fs.mkdirSync(val("--out"), { recursive: true });
  fs.writeFileSync(path.join(val("--out"), "summary.json"), JSON.stringify(ss));
  console.log(JSON.stringify(ss));
  process.exit(0);
}
const mode = fs.readFileSync(path.join(dir, "mode.txt"), "utf8").trim();
fs.appendFileSync(path.join(dir, "calls.txt"), JSON.stringify({ argv, identity: Boolean(process.env.ACCOUNTING_WORKER_PASSWORD), applyEnv: process.env.OZK_CONTROL_APPLY || null }) + "\n");
if (mode === "fail") { console.error("edari-control-scan: rpc failed"); process.exit(1); }
const apply = argv.includes("--apply");
const summary = { complete: mode !== "incomplete", ok: true, events: 2, versions: 5, problems: 0, saleLines: 9, applied: apply };
if (apply) summary.sent = { domains: (val("--domains") || "").split(","), audit: 2, versions: 5, sales: 3, salesError: null, promisesError: null };
fs.mkdirSync(val("--out"), { recursive: true });
fs.writeFileSync(path.join(val("--out"), "summary.json"), JSON.stringify(summary));
console.log(JSON.stringify(summary));
'@, $utf8)
$fakeNode = Join-Path $base 'fake-node.cmd'
[IO.File]::WriteAllText($fakeNode, ('@echo off' + "`r`n" + 'node "' + $fakeJs + '" %*' + "`r`n" + 'exit /b %ERRORLEVEL%' + "`r`n"), (New-Object System.Text.ASCIIEncoding))
$modeFile = Join-Path $base 'mode.txt'
$callsFile = Join-Path $base 'calls.txt'
$salesModeFile = Join-Path $base 'sales-mode.txt'
$salesCallsFile = Join-Path $base 'sales-calls.txt'
function Set-Mode([string]$m) { [IO.File]::WriteAllText($modeFile, $m, $utf8); if (Test-Path -LiteralPath $callsFile) { Remove-Item -LiteralPath $callsFile -Force } }
function Set-SalesMode([string]$m) { [IO.File]::WriteAllText($salesModeFile, $m, $utf8); if (Test-Path -LiteralPath $salesCallsFile) { Remove-Item -LiteralPath $salesCallsFile -Force } }
function Read-Calls { if (Test-Path -LiteralPath $callsFile) { return @([IO.File]::ReadAllLines($callsFile) | ForEach-Object { $_ | ConvertFrom-Json }) } return @() }
function Read-SalesCalls { if (Test-Path -LiteralPath $salesCallsFile) { return @([IO.File]::ReadAllLines($salesCallsFile) | ForEach-Object { $_ | ConvertFrom-Json }) } return @() }
function Read-Text([string]$Path) { if (Test-Path -LiteralPath $Path) { return [IO.File]::ReadAllText($Path) } return '' }
function Read-Log([string]$StateDir) {
    $f = @(Get-ChildItem -LiteralPath $StateDir -Filter 'control-scan-*.log' -ErrorAction SilentlyContinue)
    if ($f.Count -eq 0) { return '' }
    return [IO.File]::ReadAllText($f[0].FullName)
}
function Read-Status([string]$StateDir) { return (Read-Text (Join-Path $StateDir 'status.json')) | ConvertFrom-Json }
function Invoke-Wrapper([string]$StateDir, [string[]]$Extra) {
    # The child's stderr (a failed cycle throws) must not become a terminating error here under 5.1.
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $a = @('-StateDir', $StateDir, '-NodeExe', $fakeNode, '-SnapshotScript', $fakeSnap, '-EnvFile', $envFile, '-SalesIdentity', $identityFile) + @($Extra)
    if ($a -notcontains '-LinksFile') { $a += @('-LinksFile', (Join-Path $base 'no-links.json')) }  # never the machine's real file
    $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File $wrapper @a 2>&1 | ForEach-Object { [string]$_ }
    return @{ Code = $LASTEXITCODE; Out = ($out -join "`n") }
}

$secret = 'S3cr3t-Control-Never-Logged'
$envFile = Join-Path $base 'worker.env'
$identityFile = Join-Path $base 'identity-approved.json'
[IO.File]::WriteAllText($identityFile, '[]', $utf8)
[IO.File]::WriteAllText($envFile, ("TOBACCO_SUPABASE_PUBLIC_KEY=pk`r`nACCOUNTING_WORKER_EMAIL=w@example.invalid`r`nACCOUNTING_WORKER_PASSWORD=" + $secret + "`r`nOTHER_SECRET=nope`r`n"), $utf8)

try {
    Write-Host '1. lock held -> BUSY'
    $s1 = Join-Path $base 'state1'
    New-Item -ItemType Directory -Path $s1 -Force | Out-Null
    Set-Mode 'ok'
    $held = [IO.File]::Open((Join-Path $s1 'control-scan.lock'), [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    try { $r = Invoke-Wrapper $s1 @('-Apply') } finally { $held.Dispose() }
    Assert-True ($r.Code -eq 0) "busy cycle exits 0 (got $($r.Code))"
    Assert-True ($r.Out -match 'BUSY') 'busy cycle prints BUSY'
    Assert-True (@(Read-Calls).Count -eq 0) 'busy cycle never calls node'
    Assert-True ((Read-Log $s1) -match 'SKIP previous cycle still running') 'busy cycle is logged'

    Write-Host '2. -Apply without the flag -> dry run'
    $s2 = Join-Path $base 'state2'
    Set-Mode 'ok'
    $r = Invoke-Wrapper $s2 @('-Apply')
    $c = @(Read-Calls)
    Assert-True ($r.Code -eq 0) "dry cycle exits 0 (got $($r.Code)) $($r.Out)"
    Assert-True ($c.Count -eq 1 -and -not ($c[0].argv -contains '--apply')) 'no --apply without control-apply-enabled.flag'
    Assert-True ($c.Count -eq 1 -and -not $c[0].identity -and $null -eq $c[0].applyEnv) 'identity and OZK_CONTROL_APPLY not loaded in a dry run'
    $st = Read-Status $s2
    Assert-True ([string]$st.lastSuccessAt -ne '' -and $st.applied -eq $false -and [int]$st.consecutiveFailures -eq 0) 'status.json records a dry success'
    $from = [string]$c[0].argv[[array]::IndexOf($c[0].argv, '--from-day') + 1]
    $expected = (Get-Date).Date.AddDays(-60)
    $floor = [datetime]'2026-12-10'
    $want = $(if ($expected -gt $floor) { $expected } else { $floor }).ToString('yyyy-MM-dd')
    Assert-True ($from -eq $want) "window = later of floor and today-60 ($from vs $want)"
    Assert-True ([string]$c[0].argv[[array]::IndexOf($c[0].argv, '--state-file') + 1] -eq (Join-Path $s2 'control-state.json')) 'state file inside the state directory'

    Assert-True (@(Read-SalesCalls).Count -eq 0) 'no sales analytics step without its flag'

    Write-Host '3. -Apply with the flag -> publish'
    $s3 = Join-Path $base 'state3'
    New-Item -ItemType Directory -Path $s3 -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $s3 'control-apply-enabled.flag'), 'test', $utf8)
    Set-Mode 'ok'
    $r = Invoke-Wrapper $s3 @('-Apply', '-Domains', 'audit,sales')
    $c = @(Read-Calls)
    Assert-True ($r.Code -eq 0) "apply cycle exits 0 (got $($r.Code)) $($r.Out)"
    Assert-True ($c.Count -eq 1 -and ($c[0].argv -contains '--apply')) '--apply reaches the worker'
    Assert-True ($c.Count -eq 1 -and [string]$c[0].argv[[array]::IndexOf($c[0].argv, '--domains') + 1] -eq 'audit,sales') '--domains reaches the worker'
    Assert-True ($c.Count -eq 1 -and $c[0].identity -and $c[0].applyEnv -eq '1') 'identity and OZK_CONTROL_APPLY=1 set for the worker'
    $st = Read-Status $s3
    Assert-True ($st.applied -eq $true -and [int]$st.lastCounts.sent_sales -eq 3) 'status.json records the published counts'
    $all = (Read-Log $s3) + (Read-Text (Join-Path $s3 'status.json')) + $r.Out
    Assert-True ($all -notmatch [regex]::Escape($secret) -and $all -notmatch 'OTHER_SECRET') 'no secret in log, status or output'

    Write-Host '4. failing and incomplete scans'
    Set-Mode 'fail'
    $r = Invoke-Wrapper $s3 @('-Apply')
    Assert-True ($r.Code -ne 0) "failed scan exits non-zero (got $($r.Code))"
    $st2 = Read-Status $s3
    Assert-True ([string]$st2.lastSuccessAt -eq [string]$st.lastSuccessAt) 'last success kept after a failure'
    Assert-True ([int]$st2.consecutiveFailures -eq 1 -and [string]$st2.lastError -match 'scan exit=1') 'failure recorded with its reason'
    Set-Mode 'incomplete'
    $r = Invoke-Wrapper $s3 @('-Apply')
    $st3 = Read-Status $s3
    Assert-True ($r.Code -ne 0 -and [int]$st3.consecutiveFailures -eq 2 -and [string]$st3.lastError -match 'not complete') 'incomplete pass is a failure (2 in a row)'
    Assert-True ((Read-Log $s3) -match 'FAIL ') 'failures are logged'
    Assert-True (((Read-Log $s3) + (Read-Text (Join-Path $s3 'status.json'))) -notmatch [regex]::Escape($secret)) 'no secret after failures'

    Write-Host '5. lock released; success resets the counter'
    Set-Mode 'ok'
    $r = Invoke-Wrapper $s3 @('-Apply')
    Assert-True ($r.Code -eq 0 -and $r.Out -notmatch 'BUSY') 'a run after failed runs is not BUSY and succeeds'
    Assert-True ([int](Read-Status $s3).consecutiveFailures -eq 0) 'success resets consecutive failures'
    Assert-True (@(Read-SalesCalls).Count -eq 0 -and $r.Out -match 'sales=off') 'control flag alone never runs the sales step'

    Write-Host '6. sales analytics step'
    $s4 = Join-Path $base 'state4'
    New-Item -ItemType Directory -Path $s4 -Force | Out-Null
    [IO.File]::WriteAllText((Join-Path $s4 'control-apply-enabled.flag'), 'test', $utf8)
    [IO.File]::WriteAllText((Join-Path $s4 'sales-analytics-apply-enabled.flag'), 'test', $utf8)
    Set-Mode 'ok'; Set-SalesMode 'ok'
    $r = Invoke-Wrapper $s4 @()
    Assert-True ($r.Code -eq 0 -and @(Read-SalesCalls).Count -eq 0) 'no sales step without -Apply even with its flag'
    Set-Mode 'ok'; Set-SalesMode 'ok'
    $r = Invoke-Wrapper $s4 @('-Apply')
    $c = @(Read-Calls); $sc = @(Read-SalesCalls)
    Assert-True ($r.Code -eq 0 -and $r.Out -match 'sales=ok') "sales step ok (got $($r.Code)) $($r.Out)"
    Assert-True ($sc.Count -eq 1 -and ($sc[0].argv -contains '--apply')) 'sales worker called once with --apply'
    $snapC = [string]$c[0].argv[[array]::IndexOf($c[0].argv, '--snapshot') + 1]
    $snapS = $(if ($sc.Count -eq 1) { [string]$sc[0].argv[[array]::IndexOf($sc[0].argv, '--snapshot') + 1] } else { '' })
    Assert-True ($snapS -ne '' -and $snapS -eq $snapC) 'sales step reads the same snapshot (no second Edari read)'
    Assert-True ($sc.Count -eq 1 -and [string]$sc[0].argv[[array]::IndexOf($sc[0].argv, '--from-day') + 1] -eq '2026-01-01') 'sales window from 2026-01-01'
    Assert-True ($sc.Count -eq 1 -and [string]$sc[0].argv[[array]::IndexOf($sc[0].argv, '--identity') + 1] -eq $identityFile) 'approved identity map passed'
    Assert-True ($sc.Count -eq 1 -and [string]$sc[0].argv[[array]::IndexOf($sc[0].argv, '--state-dir') + 1] -eq $s4) 'state dir passed (worker checks its flag again)'
    Assert-True ($sc.Count -eq 1 -and $sc[0].identity -and $sc[0].salesEnv -eq '1' -and $null -eq $sc[0].controlEnv) 'OZK_SALES_ANALYTICS_APPLY=1 only (no OZK_CONTROL_APPLY)'
    # Links between fiscal years: absent -> not passed; present -> both workers get it (a year after 2026 stops without it).
    Assert-True (-not ($c[0].argv -contains '--links') -and -not ($sc[0].argv -contains '--links')) 'no links file -> no --links'
    $st = Read-Status $s4
    Assert-True ([int]$st.salesAnalytics.daysChanged -eq 2 -and [int]$st.salesAnalytics.consecutiveFailures -eq 0 -and [string]$st.salesAnalytics.lastSuccessAt -ne '') 'status.json salesAnalytics block records the pass'
    Assert-True ((Read-Log $s4) -match 'sales ok days_changed=2') 'sales cycle logged'
    $links = Join-Path $base 'fiscal-links.json'
    [IO.File]::WriteAllText($links, '{"years":{}}', $utf8)
    Set-Mode 'ok'; Set-SalesMode 'ok'
    $r = Invoke-Wrapper $s4 @('-Apply', '-LinksFile', $links)
    $c = @(Read-Calls); $sc = @(Read-SalesCalls)
    Assert-True ($r.Code -eq 0 -and $c.Count -eq 1 -and ($c[0].argv -contains '--links') -and [string]$c[0].argv[[array]::IndexOf($c[0].argv, '--links') + 1] -eq $links) 'links file reaches the control scan'
    Assert-True ($sc.Count -eq 1 -and ($sc[0].argv -contains '--links') -and [string]$sc[0].argv[[array]::IndexOf($sc[0].argv, '--links') + 1] -eq $links) 'links file reaches the sales analytics worker'
    $st = Read-Status $s4
    $okControl = [string]$st.lastSuccessAt; $okSales = [string]$st.salesAnalytics.lastSuccessAt
    Start-Sleep -Seconds 1
    Set-Mode 'ok'; Set-SalesMode 'fail'
    $r = Invoke-Wrapper $s4 @('-Apply')
    $st = Read-Status $s4
    Assert-True ($r.Code -eq 0 -and $r.Out -match 'sales=fail') "failing sales step does not fail the control cycle (got $($r.Code))"
    Assert-True ([int]$st.consecutiveFailures -eq 0 -and [string]$st.lastSuccessAt -ne $okControl) 'control success recorded despite the sales failure'
    Assert-True ([int]$st.salesAnalytics.consecutiveFailures -eq 1 -and [string]$st.salesAnalytics.lastError -match 'sales exit=1' -and [string]$st.salesAnalytics.lastSuccessAt -eq $okSales) 'sales failure counted, last sales success kept'
    Assert-True ((Read-Log $s4) -match 'SALES FAIL') 'sales failure logged'
    Set-Mode 'ok'; Set-SalesMode 'ok'
    $r = Invoke-Wrapper $s4 @('-Apply')
    Assert-True ([int](Read-Status $s4).salesAnalytics.consecutiveFailures -eq 0) 'sales success resets its counter'
    $all = (Read-Log $s4) + (Read-Text (Join-Path $s4 'status.json')) + $r.Out
    Assert-True ($all -notmatch [regex]::Escape($secret)) 'no secret after sales cycles'

    Write-Host '7. year cards step (owner page), own flag, never fails the cycle'
    $fakeCards = Join-Path $base 'fake-year-cards.ps1'
    $cardsCalls = Join-Path $base 'cards-calls.txt'
    [IO.File]::WriteAllText($fakeCards, ('param([string]$StateDir, [string]$EnvFile, [string]$NodeExe, [switch]$Apply)' + "`r`n" + '[IO.File]::AppendAllText("' + $cardsCalls + '", ($StateDir + "|" + [bool]$Apply + "`n")); Write-Output "cards 10"; exit 3' + "`r`n"), $utf8)
    Set-Mode 'ok'; Set-SalesMode 'ok'
    $r = Invoke-Wrapper $s4 @('-Apply', '-YearCardsScript', $fakeCards)
    Assert-True ($r.Code -eq 0 -and -not (Test-Path -LiteralPath $cardsCalls)) 'no year cards step without year-cards-enabled.flag'
    [IO.File]::WriteAllText((Join-Path $s4 'year-cards-enabled.flag'), 'test', $utf8)
    $r = Invoke-Wrapper $s4 @('-YearCardsScript', $fakeCards)
    Assert-True ($r.Code -eq 0 -and -not (Test-Path -LiteralPath $cardsCalls)) 'no year cards step without -Apply'
    $r = Invoke-Wrapper $s4 @('-Apply', '-YearCardsScript', $fakeCards)
    Assert-True ($r.Code -eq 0 -and (Read-Text $cardsCalls).Trim() -eq ((Join-Path $s4 'year-cards') + '|True')) "year cards called once with -Apply and its own folder: $(Read-Text $cardsCalls)"
    Assert-True ((Read-Log $s4) -match 'year cards exit=3 cards 10') 'year cards exit code and last line logged; the cycle still succeeds'

    Write-Host '8. company year: only the active one'
    Set-Mode 'ok'
    . (Join-Path $repoRoot 'tools\edari-read\edari-fiscal-year.ps1')
    $otherYear = @(Get-EdariFiscalYears | Where-Object { $_.alias -ne (Resolve-EdariActiveAlias '') })[0].alias
    $r = Invoke-Wrapper $s4 @('-Alias', $otherYear)
    Assert-True ($r.Code -ne 0 -and ($r.Out -replace '\s', '') -match 'nottheactivecompanyyear' -and @(Read-Calls).Count -eq 0) "an alias of another year is refused before any read (got $($r.Code)) $($r.Out)"
} finally {
    Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) {
    Write-Host ("FAILED: {0} check(s)" -f $failures.Count) -ForegroundColor Red
    exit 1
}
Write-Host 'Edari control scan cycle: all checks passed' -ForegroundColor Green
exit 0
