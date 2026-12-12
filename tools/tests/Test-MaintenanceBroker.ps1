#Requires -Version 5.1
# ============================================================
# Test-MaintenanceBroker.ps1
#
# Behavioural tests for tools/maintenance-broker/broker.ps1 on Windows PowerShell 5.1:
# closed catalogue, parameter rules, pinned action hashes, duplicate ids, paused flag,
# host mismatch, timeout, audit hash chain. Temp folder only; no scheduled task,
# no elevation, no real action from the catalogue is executed.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-MaintenanceBroker.ps1
# ============================================================
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$brokerPath = Join-Path $repoRoot 'tools\maintenance-broker\broker.ps1'

$failures = New-Object System.Collections.ArrayList
function Add-Failure([string]$m) { [void]$failures.Add($m); Write-Host "  FAIL: $m" -ForegroundColor Red }
function Add-Pass([string]$m) { Write-Host "  ok  : $m" -ForegroundColor Green }
function Assert-True([bool]$Condition, [string]$Message) { if ($Condition) { Add-Pass $Message } else { Add-Failure $Message } }
function Write-TestFile([string]$Path, [string]$Content) {
    $dir = Split-Path -Parent $Path
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    [IO.File]::WriteAllText($Path, $Content, (New-Object System.Text.UTF8Encoding($false)))
}

. $brokerPath -LibraryOnly
# broker.ps1 sets StrictMode for itself; the test reads audit lines whose fields differ by event.
Set-StrictMode -Off

$psExe = (Get-Process -Id $PID).Path
$root = Join-Path ([IO.Path]::GetTempPath()) ('ozk-broker-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
foreach ($d in @('inbox', 'done', 'results', 'actions')) { New-Item -ItemType Directory -Force -Path (Join-Path $root $d) | Out-Null }
$marker = Join-Path $root 'marker.txt'

Write-TestFile (Join-Path $root 'actions\echo.ps1') @"
param([string]`$Mode, [string]`$Target = '')
[IO.File]::AppendAllText('$marker', `$Mode + '|' + `$Target + [Environment]::NewLine)
Write-Output ('ran ' + `$Mode)
if (`$Mode -eq 'Fail') { exit 7 }
exit 0
"@
Write-TestFile (Join-Path $root 'actions\slow.ps1') "Start-Sleep -Seconds 30`r`nexit 0"
Write-TestFile (Join-Path $root 'catalog.json') @'
{
  "actions": {
    "echo": { "script": "echo.ps1", "timeoutSeconds": 60,
              "params": { "Mode": { "required": true, "enum": ["Run", "Fail"] },
                          "Target": { "pattern": "[0-9a-f]{40}" } } },
    "slow": { "script": "slow.ps1", "timeoutSeconds": 2, "params": {} },
    "off":  { "script": "echo.ps1", "enabled": false, "params": {} },
    "unpinned": { "script": "echo.ps1", "params": {} }
  }
}
'@
function Write-Pins([string]$EchoHash) {
    $slow = (Get-FileHash -LiteralPath (Join-Path $root 'actions\slow.ps1') -Algorithm SHA256).Hash.ToLowerInvariant()
    Write-TestFile (Join-Path $root 'pins.json') ('{ "actions": { "echo": "' + $EchoHash + '", "slow": "' + $slow + '", "off": "' + $EchoHash + '" } }')
}
$echoHash = (Get-FileHash -LiteralPath (Join-Path $root 'actions\echo.ps1') -Algorithm SHA256).Hash.ToLowerInvariant()
Write-Pins $echoHash

function Submit([string]$Json, [string]$Name = '') {
    if (-not $Name) { $Name = [guid]::NewGuid().ToString('N') + '.json' }
    Write-TestFile (Join-Path (Join-Path $root 'inbox') $Name) $Json
}
function Run-Cycle { return (Invoke-BrokerCycle $root 20 $psExe 0) }
function Result([string]$Id) {
    $p = Join-Path (Join-Path $root 'results') ($Id + '.json')
    if (-not (Test-Path -LiteralPath $p)) { return $null }
    return (Get-Content -LiteralPath $p -Raw | ConvertFrom-Json)
}
function Req([string]$Id, [string]$Action, [string]$ParamsJson = '{}', [string]$Reason = 'test') {
    return ('{ "schema": 1, "id": "' + $Id + '", "action": "' + $Action + '", "params": ' + $ParamsJson + ', "reason": "' + $Reason + '", "requestedBy": "test" }')
}

try {
    Write-Host 'valid request runs the pinned action'
    Submit (Req 'req-valid-0001' 'echo' '{ "Mode": "Run", "Target": "0123456789abcdef0123456789abcdef01234567" }')
    [void](Run-Cycle)
    $r = Result 'req-valid-0001'
    Assert-True ($null -ne $r -and $r.outcome -eq 'OK') 'outcome OK'
    Assert-True ((Get-Content -LiteralPath $marker -Raw) -match 'Run\|0123456789abcdef0123456789abcdef01234567') 'action received validated parameters'
    Assert-True ($r.stdoutTail -match 'ran Run') 'stdout tail captured in result'
    Assert-True (@(Get-ChildItem (Join-Path $root 'inbox')).Count -eq 0) 'inbox emptied'

    Write-Host 'non-zero exit is FAIL'
    Submit (Req 'req-fail-0001' 'echo' '{ "Mode": "Fail" }')
    [void](Run-Cycle)
    $r = Result 'req-fail-0001'
    Assert-True ($r.outcome -eq 'FAIL' -and $r.exitCode -eq 7) 'FAIL with exit code 7'

    Write-Host 'closed catalogue and parameter rules'
    $cases = @(
        @{ id = 'req-unknown-act'; json = (Req 'req-unknown-act' 'run-anything' '{ "Command": "whoami" }'); expect = 'UNKNOWN_ACTION:run-anything' },
        @{ id = 'req-unknown-par'; json = (Req 'req-unknown-par' 'echo' '{ "Mode": "Run", "Command": "x" }'); expect = 'UNKNOWN_PARAM:Command' },
        @{ id = 'req-enum-miss01'; json = (Req 'req-enum-miss01' 'echo' '{ "Mode": "run" }'); expect = 'PARAM_NOT_ALLOWED:Mode' },
        @{ id = 'req-pattern-bad'; json = (Req 'req-pattern-bad' 'echo' '{ "Mode": "Run", "Target": "abc" }'); expect = 'PARAM_NOT_ALLOWED:Target' },
        @{ id = 'req-inject-0001'; json = (Req 'req-inject-0001' 'echo' '{ "Mode": "Run;calc" }'); expect = 'PARAM_FORBIDDEN_CHAR:Mode' },
        @{ id = 'req-missing-req'; json = (Req 'req-missing-req' 'echo' '{ }'); expect = 'MISSING_PARAM:Mode' },
        @{ id = 'req-not-string1'; json = (Req 'req-not-string1' 'echo' '{ "Mode": 5 }'); expect = 'PARAM_NOT_STRING:Mode' },
        @{ id = 'req-disabled-01'; json = (Req 'req-disabled-01' 'off'); expect = 'ACTION_DISABLED:off' },
        @{ id = 'req-no-reason-1'; json = '{ "schema": 1, "id": "req-no-reason-1", "action": "echo", "params": { "Mode": "Run" } }'; expect = 'MISSING_REASON' },
        @{ id = 'req-extra-field'; json = '{ "schema": 1, "id": "req-extra-field", "action": "echo", "params": { "Mode": "Run" }, "reason": "x", "script": "C:\\x.ps1" }'; expect = 'UNKNOWN_FIELD:script' },
        @{ id = 'req-unpinned-01'; json = (Req 'req-unpinned-01' 'unpinned'); expect = 'PIN_MISMATCH' }
    )
    $before = (Get-Content -LiteralPath $marker).Count
    foreach ($c in $cases) { Submit $c.json }
    [void](Run-Cycle)
    foreach ($c in $cases) {
        $r = Result $c.id
        Assert-True ($null -ne $r -and $r.outcome -eq 'REJECT' -and $r.detail -eq $c.expect) ('REJECT ' + $c.expect)
    }
    Assert-True ((Get-Content -LiteralPath $marker).Count -eq $before) 'no rejected request reached the action'

    Write-Host 'bad id, path-like id and non-JSON never write a result file'
    Submit '{ "schema": 1, "id": "..\\..\\evil", "action": "echo", "params": { "Mode": "Run" }, "reason": "x" }'
    Submit 'not json at all' 'garbage.json'
    Submit 'x' 'note.txt'
    [void](Run-Cycle)
    Assert-True (-not (Test-Path (Join-Path $root 'evil.json'))) 'no file outside results'
    $audit = @(Get-Content -LiteralPath (Join-Path $root 'audit.jsonl') | ForEach-Object { $_ | ConvertFrom-Json })
    Assert-True (@($audit | Where-Object { $_.detail -eq 'BAD_ID' }).Count -ge 1) 'BAD_ID audited'
    Assert-True (@($audit | Where-Object { $_.detail -eq 'NOT_JSON_FILE' }).Count -eq 1) 'non-JSON file rejected'
    Assert-True (@(Get-ChildItem (Join-Path $root 'inbox')).Count -eq 0) 'inbox emptied after rejects'

    Write-Host 'duplicate id is rejected and the first result is kept'
    Submit (Req 'req-valid-0001' 'echo' '{ "Mode": "Fail" }')
    [void](Run-Cycle)
    $r = Result 'req-valid-0001'
    Assert-True ($r.outcome -eq 'OK') 'original result untouched'
    $audit = @(Get-Content -LiteralPath (Join-Path $root 'audit.jsonl') | ForEach-Object { $_ | ConvertFrom-Json })
    Assert-True (@($audit | Where-Object { $_.detail -eq 'DUPLICATE_ID' }).Count -eq 1) 'DUPLICATE_ID audited'
    Submit (Req 'req-valid-0001' 'no-such-action')
    [void](Run-Cycle)
    Assert-True ((Result 'req-valid-0001').outcome -eq 'OK') 'an invalid request reusing the id cannot overwrite the result'

    Write-Host 'tampered action file is refused'
    Add-Content -LiteralPath (Join-Path $root 'actions\echo.ps1') -Value '# tampered'
    Submit (Req 'req-tamper-0001' 'echo' '{ "Mode": "Run" }')
    [void](Run-Cycle)
    Assert-True ((Result 'req-tamper-0001').detail -eq 'PIN_MISMATCH') 'PIN_MISMATCH after edit'
    Write-Pins ((Get-FileHash -LiteralPath (Join-Path $root 'actions\echo.ps1') -Algorithm SHA256).Hash.ToLowerInvariant())

    Write-Host 'timeout kills the action'
    Submit (Req 'req-slow-000001' 'slow')
    [void](Run-Cycle)
    Assert-True ((Result 'req-slow-000001').outcome -eq 'TIMEOUT') 'TIMEOUT'

    Write-Host 'paused flag and host mismatch stop processing'
    Write-TestFile (Join-Path $root 'paused.flag') 'x'
    Submit (Req 'req-paused-0001' 'echo' '{ "Mode": "Run" }')
    Assert-True ((Run-Cycle) -eq 'PAUSED') 'PAUSED'
    Assert-True ($null -eq (Result 'req-paused-0001')) 'request left in inbox while paused'
    Remove-Item -LiteralPath (Join-Path $root 'paused.flag')
    $cat = Get-Content -LiteralPath (Join-Path $root 'catalog.json') -Raw
    Write-TestFile (Join-Path $root 'catalog.json') ($cat -replace '^\s*\{', '{ "expectedHost": "NOT-THIS-HOST",')
    Assert-True ((Run-Cycle) -eq 'STOP') 'STOP on host mismatch'
    Assert-True ($null -eq (Result 'req-paused-0001')) 'nothing ran on the wrong host'
    Write-TestFile (Join-Path $root 'catalog.json') $cat
    [void](Run-Cycle)
    Assert-True ((Result 'req-paused-0001').outcome -eq 'OK') 'request runs once unpaused on the right host'

    Write-Host 'stale request is rejected, never run late'
    Submit (Req 'req-stale-00001' 'echo' '{ "Mode": "Run" }') 'stale.json'
    (Get-Item -LiteralPath (Join-Path $root 'inbox\stale.json')).LastWriteTime = (Get-Date).AddMinutes(-30)
    $before = (Get-Content -LiteralPath $marker).Count
    [void](Run-Cycle)
    Assert-True ((Result 'req-stale-00001').detail -eq 'STALE') 'STALE'
    Assert-True ((Get-Content -LiteralPath $marker).Count -eq $before) 'stale request did not reach the action'

    Write-Host 'safe stop after consecutive failures'
    foreach ($n in 1..4) { Submit (Req ('req-streak-000' + $n) 'echo' '{ "Mode": "Fail" }') ('streak-' + $n + '.json'); Start-Sleep -Milliseconds 50 }
    Assert-True ((Run-Cycle) -eq 'AUTO_PAUSED') 'broker pauses itself after 3 failures in a row'
    Assert-True (Test-Path -LiteralPath (Join-Path $root 'paused.flag')) 'paused.flag written'
    Assert-True ($null -eq (Result 'req-streak-0004')) 'the 4th request did not run'
    Assert-True ((Run-Cycle) -eq 'PAUSED') 'stays paused until the owner removes the flag'
    Remove-Item -LiteralPath (Join-Path $root 'paused.flag')
    Remove-Item -LiteralPath (Join-Path $root 'broker-state.json')
    [void](Run-Cycle)
    Assert-True ((Result 'req-streak-0004').outcome -eq 'FAIL') 'queued request processed after the owner resumes'
    Remove-Item -LiteralPath (Join-Path $root 'broker-state.json')

    Write-Host 'exclusive lock'
    $held = [IO.File]::Open((Join-Path $root 'broker.lock'), 'OpenOrCreate', 'ReadWrite', 'None')
    try { Assert-True ((Run-Cycle) -eq 'LOCKED') 'second broker exits LOCKED' } finally { $held.Dispose() }

    Write-Host 'audit hash chain'
    $lines = @(Get-Content -LiteralPath (Join-Path $root 'audit.jsonl') -Encoding UTF8)
    $chainOk = $true
    for ($i = 1; $i -lt $lines.Count; $i++) {
        if (($lines[$i] | ConvertFrom-Json).prev -ne (Get-TextSha256 $lines[$i - 1])) { $chainOk = $false }
    }
    Assert-True ($chainOk -and $lines.Count -gt 10) ('chain intact over ' + $lines.Count + ' lines')

    Write-Host 'every broker script parses on 5.1; shipped catalogue is valid'
    foreach ($f in @(Get-ChildItem -LiteralPath (Join-Path $repoRoot 'tools\maintenance-broker') -Recurse -Filter '*.ps1')) {
        $perr = $null
        [void][Management.Automation.Language.Parser]::ParseFile($f.FullName, [ref]$null, [ref]$perr)
        Assert-True (@($perr).Count -eq 0) ('parses: ' + $f.Name + ' ' + ((@($perr) | ForEach-Object { $_.Message }) -join '; '))
    }
    $notifier = Join-Path $repoRoot 'tools\maintenance-broker\protected\send-telegram-protected.ps1'
    $envOk = Join-Path $root 'env-ok.env'; Write-TestFile $envOk "SUPABASE_URL=https://example-ref.supabase.co`nSUPABASE_SERVICE_KEY=dummy-not-a-key  # comment`nPATH=C:\evil"
    $saved = $env:SUPABASE_SERVICE_KEY; $env:SUPABASE_SERVICE_KEY = $null
    $out = (& $notifier -Message 'x' -EnvFile $envOk -DryRun 2>&1 6>&1 | Out-String)
    Assert-True ($out -match 'DRYRUN READY \(service-key\) host=example-ref\.supabase\.co') ('notifier dry run reads .env as data: ' + $out.Trim())
    Assert-True ($env:PATH -notmatch 'C:\\evil') 'notifier never sets environment variables from .env'
    $out = (& $notifier -Message 'x' -EnvFile (Join-Path $root 'missing.env') -DryRun 2>&1 6>&1 | Out-String)
    Assert-True ($out -match 'DRYRUN NOT READY' -and $out -notmatch 'NOTIFY OK') 'notifier without credentials is NOT READY and never claims OK'
    $env:SUPABASE_SERVICE_KEY = 'from-environment'
    $out = (& $notifier -Message 'x' -EnvFile (Join-Path $root 'missing.env') -DryRun 2>&1 6>&1 | Out-String)
    Assert-True ($out -match 'DRYRUN READY \(service-key\)') 'notifier falls back to the environment like the repo script'
    $env:SUPABASE_SERVICE_KEY = $saved
    $man = Get-Content -LiteralPath (Join-Path $repoRoot 'tools\maintenance-broker\install-manifest.json') -Raw | ConvertFrom-Json
    foreach ($f in $man.files.PSObject.Properties) {
        $fp = Join-Path (Join-Path $repoRoot 'tools\maintenance-broker') ($f.Name -replace '/', '\')
        $raw = [IO.File]::ReadAllBytes($fp)
        $lf = New-Object Collections.Generic.List[byte]
        for ($i = 0; $i -lt $raw.Length; $i++) { if (-not ($raw[$i] -eq 13 -and ($i + 1) -lt $raw.Length -and $raw[$i + 1] -eq 10)) { $lf.Add($raw[$i]) } }
        $h = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($lf.ToArray()) | ForEach-Object { $_.ToString('x2') })
        Assert-True ($h -eq [string]$f.Value) ('install-manifest.json is current for ' + $f.Name)
    }
    $shipped = Get-Content -LiteralPath (Join-Path $repoRoot 'tools\maintenance-broker\catalog.ozk2026.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ([string]$shipped.expectedHost -eq 'OZK2026') 'shipped catalogue host'
    Assert-True ($shipped.actions.'install-component'.enabled -eq $false) 'install-component disabled in phase 1'
    Assert-True ($shipped.actions.'service-control'.enabled -eq $false) 'service-control disabled'
    Assert-True ($shipped.actions.'deploy-gate'.enabled -eq $false) 'deploy-gate disabled in phase 1 (git in a writable checkout)'
    foreach ($a in $shipped.actions.PSObject.Properties) {
        Assert-True (Test-Path -LiteralPath (Join-Path $repoRoot ('tools\maintenance-broker\actions\' + $a.Value.script))) ('action script exists: ' + $a.Name)
    }

    Write-Host 'the shipped catalogue: disabled actions are rejected by the broker and never run'
    # The shipped catalogue as installed, with only expectedHost set to this runner. The action
    # scripts are harmless stubs (pinned, so a PIN check cannot be the reason for the rejection):
    # if a disabled action were ever dispatched, the stub would write the marker.
    $shippedRaw = Get-Content -LiteralPath (Join-Path $repoRoot 'tools\maintenance-broker\catalog.ozk2026.json') -Raw -Encoding UTF8
    $cat = $shippedRaw | ConvertFrom-Json
    $cat.expectedHost = $env:COMPUTERNAME
    Write-TestFile (Join-Path $root 'catalog.json') ($cat | ConvertTo-Json -Depth 10)
    $stubMarker = Join-Path $root 'disabled-marker.txt'
    $pinList = @()
    foreach ($a in $cat.actions.PSObject.Properties) {
        $stub = Join-Path $root ('actions\' + $a.Value.script)
        Write-TestFile $stub ("[IO.File]::AppendAllText('" + $stubMarker + "', '" + $a.Name + "' + [Environment]::NewLine)`r`nexit 0")
        $pinList += ('"' + $a.Name + '": "' + (Get-FileHash -LiteralPath $stub -Algorithm SHA256).Hash.ToLowerInvariant() + '"')
    }
    Write-TestFile (Join-Path $root 'pins.json') ('{ "actions": { ' + ($pinList -join ', ') + ' } }')
    $disabledCases = @(
        @{ id = 'shipped-dg-dryrun'; json = (Req 'shipped-dg-dryrun' 'deploy-gate' '{ "Mode": "DryRun" }'); expect = 'ACTION_DISABLED:deploy-gate' },
        @{ id = 'shipped-dg-deploy'; json = (Req 'shipped-dg-deploy' 'deploy-gate' '{ "Mode": "Deploy", "To": "0123456789abcdef0123456789abcdef01234567" }'); expect = 'ACTION_DISABLED:deploy-gate' },
        @{ id = 'shipped-ic-dryrun'; json = (Req 'shipped-ic-dryrun' 'install-component' '{ "Component": "ManualA4Print", "Mode": "DryRun" }'); expect = 'ACTION_DISABLED:install-component' },
        @{ id = 'shipped-ic-apply1'; json = (Req 'shipped-ic-apply1' 'install-component' '{ "Component": "ManualA4Print", "Mode": "Apply" }'); expect = 'ACTION_DISABLED:install-component' },
        @{ id = 'shipped-sc-restart'; json = (Req 'shipped-sc-restart' 'service-control' '{ "Name": "Spooler", "Operation": "Restart" }'); expect = 'ACTION_DISABLED:service-control' }
    )
    foreach ($c in $disabledCases) { Submit $c.json }
    [void](Run-Cycle)
    foreach ($c in $disabledCases) {
        $r = Result $c.id
        Assert-True ($null -ne $r -and $r.outcome -eq 'REJECT' -and $r.detail -eq $c.expect) ('shipped catalogue REJECT ' + $c.expect + ' (' + $c.id + ')')
    }
    Assert-True (-not (Test-Path -LiteralPath $stubMarker)) 'no disabled action script ran'
    Submit (Req 'shipped-diag-ok1' 'collect-diagnostics' '{ "Scope": "tasks" }')
    [void](Run-Cycle)
    $r = Result 'shipped-diag-ok1'
    Assert-True ($null -ne $r -and $r.outcome -eq 'OK') 'control: an enabled action of the same catalogue still runs'

    Write-Host 'host-readonly-audit.ps1 never prints argument values (passwords, tokens, connection strings)'
    $auditScript = Join-Path $repoRoot 'tools\maintenance-broker\host-readonly-audit.ps1'
    $secrets = @('Hunter2PassValue', 'tok_ABCDEF123456', 'SqlPw9876', 'sk-live-XYZ789')
    $taskArgs = '-NoProfile -File C:\OzkAuditProbe\run.ps1 -Password Hunter2PassValue -Token=tok_ABCDEF123456 -ConnectionString "Server=.;User Id=sa;Password=SqlPw9876" -Log C:\OzkAuditProbe\out.txt /apikey:sk-live-XYZ789 -File2 C:\OzkAuditProbe\second.ps1'
    $probeTask = 'OZK Audit Secret Probe ' + [guid]::NewGuid().ToString('N').Substring(0, 6)
    $registered = $false
    try {
        $act = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $taskArgs
        $set = New-ScheduledTaskSettingsSet
        Register-ScheduledTask -TaskName $probeTask -TaskPath '\' -Action $act -Settings $set -Description 'test only' | Out-Null
        Disable-ScheduledTask -TaskName $probeTask -TaskPath '\' | Out-Null
        $registered = $true
    } catch { Add-Failure ('could not register the audit probe task: ' + $_.Exception.Message) }
    if ($registered) {
        $auditOut = Join-Path $root 'host-audit.txt'
        & $psExe -NoProfile -ExecutionPolicy Bypass -File $auditScript -Out $auditOut | Out-Null
        $report = Get-Content -LiteralPath $auditOut -Raw
        $line = @(Get-Content -LiteralPath $auditOut | Where-Object { $_ -like ('*' + $probeTask + '*') })
        Assert-True ($line.Count -eq 1) 'audit lists the probe task'
        foreach ($s in $secrets) { Assert-True ($report -notmatch [regex]::Escape($s)) ('audit report does not contain the value ' + $s.Substring(0, 3) + '...') }
        Assert-True ($report -notmatch 'User Id=sa') 'audit report does not contain connection string parts'
        Assert-True ($line.Count -eq 1 -and $line[0] -match '-Password' -and $line[0] -match 'C:\\OzkAuditProbe\\run\.ps1' -and $line[0] -match 'C:\\OzkAuditProbe\\second\.ps1') 'audit still reports the script files and parameter names'
    }
    if ($registered) { Unregister-ScheduledTask -TaskName $probeTask -TaskPath '\' -Confirm:$false }
} finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures.Count -gt 0) { Write-Host ("FAILED: " + $failures.Count) -ForegroundColor Red; exit 1 }
Write-Host 'Test-MaintenanceBroker: all passed' -ForegroundColor Green
exit 0
