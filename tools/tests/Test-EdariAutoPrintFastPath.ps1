# Edari autoprint watcher loop, fastPath on and off (ASCII only, PS 5.1 and 7). The real run-edari-autoprint.ps1 runs in a
# temp copy with a fake Edari reader and a fake worker: no Edari, no Supabase, no printer.
#   * fastPath: the plan is asked from the resident (no node per invoice), the cycle gets the pre-read snapshot;
#   * the invoice grows while it is being saved => nothing is read until it has settled, then one read, one cycle;
#   * fastPath off => the old order: settle first, then one read, no resident plan, no --new-invoice.
param([string]$NodeExe = '')
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
if (-not $NodeExe) { $NodeExe = (Get-Command node -ErrorAction Stop).Source }
$ps = (Get-Process -Id $PID).Path
$pass = 0; $fail = 0
function Assert($Name, [bool]$Ok) { if ($Ok) { $script:pass++; Write-Host "PASS $Name" } else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red } }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('ozk-fast-' + [guid]::NewGuid().ToString('N'))
$read = [IO.Path]::Combine($tmp, 'tools', 'edari-read')
$workers = [IO.Path]::Combine($tmp, 'accounting-provider', 'workers')
foreach ($d in $read, (Join-Path $read 'queries'), $workers) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
Copy-Item -LiteralPath ([IO.Path]::Combine($repo, 'tools', 'edari-read', 'run-edari-autoprint.ps1')) -Destination $read
Copy-Item -LiteralPath ([IO.Path]::Combine($repo, 'tools', 'edari-read', 'queries', 'autoprint_probe.sql')) -Destination (Join-Path $read 'queries')
[IO.File]::WriteAllText((Join-Path $read 'edari-read-lib.ps1'), @'
function Resolve-EdariActiveAlias($a) { 'fake' }
function Assert-EdariReadOnlySelect { param($Sql) }
function Protect-EdariErrorText { param($Text) $Text }
function Open-EdariConnection { param($Alias) New-Object IO.MemoryStream }
$script:t0 = $null
function Invoke-EdariSelect { param($Connection, $Sql, $TimeoutSeconds, $MaxRows)
  if ($null -eq $script:t0) { $script:t0 = [Diagnostics.Stopwatch]::StartNew() }
  $v = 1; $ms = $script:t0.ElapsedMilliseconds
  if ($ms -gt 3000) { $v = 2 }
  if ($ms -gt 3250) { $v = 3 }
  return , @(@{ MaxLine = $v })
}
'@)
[IO.File]::WriteAllText((Join-Path $read 'edari-autoprint-snapshot.ps1'), @'
$script:snapN = 0
function Save-EdariAutoPrintSnapshot { param($Connection, $OutRoot, $Since, [switch]$FullPass, $SkipLedgerAccounts, $Alias, $Plan)
  $script:snapN++; $d = Join-Path $OutRoot ('snap' + $script:snapN); New-Item -ItemType Directory -Force -Path $d | Out-Null
  Start-Sleep -Milliseconds 400; return $d }
'@)
[IO.File]::WriteAllText((Join-Path $workers 'edari-autoprint.js'), @'
const fs = require("fs"), path = require("path");
const plan = { read: true, baseline: false, cursor: "2026-12-31T10:00:00", fullPass: false, skipLedgerAccounts: [] };
const log = (o) => fs.appendFileSync(path.join(__dirname, "calls.jsonl"), JSON.stringify(o) + "\n");
const act = (argv, via, op) => { const i = argv.indexOf("--snapshot-dir"); const dir = i < 0 ? null : argv[i + 1];
  log({ via, op: op || (argv.includes("--plan") ? "plan" : "cycle"), fresh: argv.includes("--new-invoice"), snap: dir && path.basename(dir), there: dir ? fs.existsSync(dir) : null });
  return argv.includes("--plan") ? plan : { status: "ok" }; };
if (process.argv.includes("--serve")) {
  console.log(JSON.stringify({ ready: true, identity: false }));
  require("readline").createInterface({ input: process.stdin }).on("line", (l) => { const q = JSON.parse(l);
    console.log(JSON.stringify(q.op === "warm" ? { id: q.id, warm: true } : { id: q.id, code: 0, summary: act(q.argv, "resident", q.op) })); }).on("close", () => process.exit(0));
} else console.log(JSON.stringify(act(process.argv.slice(2), "spawn")));
'@)
try {
  $runs = @{}
  foreach ($fast in $true, $false) {
    $state = Join-Path $tmp ('state-' + $fast)
    New-Item -ItemType Directory -Force -Path $state | Out-Null
    [IO.File]::WriteAllText((Join-Path $state 'config.json'), (@{ residentWorker = $true; fastPath = $fast } | ConvertTo-Json))
    [IO.File]::WriteAllText((Join-Path $state 'print-enabled.flag'), '')
    [IO.File]::WriteAllText((Join-Path $state 'w.env'), '')
    $calls = Join-Path $workers 'calls.jsonl'
    if (Test-Path -LiteralPath $calls) { Remove-Item -LiteralPath $calls }
    $stop = Join-Path $state 'stop.flag'
    $p = Start-Process -FilePath $ps -PassThru -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', (Join-Path $read 'run-edari-autoprint.ps1'), '-StateDir', $state, '-EnvFile', (Join-Path $state 'w.env'), '-NodeExe', "`"$NodeExe`"", '-Print', '-Watch', '-DeployFlagPath', $stop) -RedirectStandardOutput (Join-Path $state 'out.txt') -RedirectStandardError (Join-Path $state 'err.txt')
    $w = [Diagnostics.Stopwatch]::StartNew()
    do { Start-Sleep -Milliseconds 300; $n = 0; if (Test-Path -LiteralPath $calls) { $n = @([IO.File]::ReadAllLines($calls) | Where-Object { $_ -match '"op":"cycle"' }).Count } } while ($n -lt 2 -and $w.Elapsed.TotalSeconds -lt 25 -and -not $p.HasExited)
    Start-Sleep -Milliseconds 700
    [IO.File]::WriteAllText($stop, '')
    if (-not $p.WaitForExit(10000)) { $p.Kill() }
    if (-not (Test-Path -LiteralPath $calls)) { Get-Content -LiteralPath (Join-Path $state 'err.txt'), (Join-Path $state 'out.txt') | Write-Host; Get-ChildItem $state -Filter 'worker-*.log' | Get-Content | Write-Host; throw 'the watcher made no call' }
    $runs[$fast] = @([IO.File]::ReadAllLines($calls) | ForEach-Object { ConvertFrom-Json $_ } | Select-Object -Skip 1)   # first = start-up cycle
    if (@($runs[$fast]).Count -lt 2) { Get-Content -LiteralPath (Join-Path $state 'err.txt'); Get-ChildItem $state -Filter 'worker-*.log' | Get-Content }
    Assert "fast=$fast no snapshot left behind" (@(Get-ChildItem -LiteralPath (Join-Path $state 'snapshots') -ErrorAction SilentlyContinue).Count -eq 0)
  }
  $f = @($runs[$true]); $o = @($runs[$false])
  Assert 'fast: the plan comes from the resident and says new invoice' (@($f | Where-Object { $_.op -eq 'plan' -and $_.via -eq 'resident' -and $_.fresh }).Count -eq 1 -and @($f | Where-Object { $_.via -eq 'spawn' }).Count -eq 0)
  $fc = @($f | Where-Object { $_.op -eq 'cycle' })
  Assert 'fast: settle first, one read, one cycle' ($fc.Count -eq 1 -and $fc[0].snap -eq 'snap1' -and $fc[0].there -and $fc[0].fresh)
  $oc = @($o | Where-Object { $_.op -eq 'cycle' })
  Assert 'off: plan from a node process, settle first, one read, one cycle' (@($o | Where-Object { $_.op -eq 'plan' -and $_.via -eq 'spawn' -and -not $_.fresh }).Count -eq 1 -and $oc.Count -eq 1 -and $oc[0].snap -eq 'snap1' -and $oc[0].there -and -not $oc[0].fresh)
} finally { Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue }
Write-Host ("Result: pass={0} fail={1}" -f $pass, $fail)
if ($fail) { exit 1 }
