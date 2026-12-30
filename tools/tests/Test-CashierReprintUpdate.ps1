#Requires -Version 5.1
# Behaviour of tools/cashier-reprint/update-app.ps1 in a temp folder only. No ProgramData, no network, no printer.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script = [IO.Path]::Combine($repo, 'tools', 'cashier-reprint', 'update-app.ps1')
$fail = 0; $pass = 0
function Check([bool]$Ok, [string]$What) { if ($Ok) { $script:pass++; "  ok  : $What" } else { $script:fail++; "  FAIL: $What" } }
function Refused([scriptblock]$Do, [string]$Want) { try { & $Do | Out-Null; return $false } catch { return $_.Exception.Message -like "*$Want*" } }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('ozk-cru-' + [guid]::NewGuid().ToString('N'))
try {
    $root = Join-Path $tmp 'CashierReprint'
    $workerDir = [IO.Path]::Combine($root, 'edari', 'remote', 'accounting-provider', 'workers')
    foreach ($d in (Join-Path $root 'app'), $workerDir, ([IO.Path]::Combine($root, 'agent', 'inbox'))) { New-Item -ItemType Directory -Force -Path $d | Out-Null }
    $worker = Join-Path $workerDir 'edari-reprint-remote.js'
    $edariPs = [IO.Path]::Combine($root, 'app', 'cashier-reprint-edari.ps1')
    [IO.File]::WriteAllText($worker, '// old')
    [IO.File]::WriteAllText($edariPs, '# old')
    $cfgPath = Join-Path $root 'config.json'
    $cfg = @{ mode = 'local'; printerName = 'Test'; edari = @{ alias = 'edari2026'; remoteUrl = 'https://192.0.2.1:47617'; workerScript = $worker; ledgerMode = 'off' } }
    [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 5))
    $before = [IO.File]::ReadAllText($cfgPath)

    & $script -Root $root -DryRun | Out-Null
    Check ([IO.File]::ReadAllText($worker) -eq '// old' -and -not (Test-Path (Join-Path $root 'backup'))) 'dry run writes nothing'

    $ticket = [IO.Path]::Combine($root, 'agent', 'inbox', 't.json'); [IO.File]::WriteAllText($ticket, '{}')
    Check (Refused { & $script -Root $root } 'in progress') 'refused while a print request is in progress'
    Remove-Item $ticket

    $out = @(& $script -Root $root)
    $name = [regex]::Match(($out -join "`n"), 'backup=(app-\d{8}-\d{6})').Groups[1].Value
    Check ([bool]$name) 'updated with a named backup'
    $list = (Get-Content ([IO.Path]::Combine($repo, 'tools', 'cashier-reprint', 'edari-worker-files.json')) -Raw | ConvertFrom-Json).files
    $bad = @($list | Where-Object { $t = [IO.Path]::Combine($root, 'edari', 'remote', $_); -not (Test-Path $t) -or (Get-FileHash $t).Hash -ne (Get-FileHash (Join-Path $repo $_)).Hash })
    Check ($bad.Count -eq 0) "all $($list.Count) node files match the source"
    $now = Get-Content $cfgPath -Raw | ConvertFrom-Json
    Check ($null -eq $now.edari.PSObject.Properties['alias'] -and $now.edari.remoteUrl -eq $cfg.edari.remoteUrl -and $now.printerName -eq 'Test') 'only edari.alias left the config'
    & node $worker role | Out-Null
    $text = (& node $worker resolve --number 1 2>&1 | Out-String)
    Check ($text -notmatch 'Cannot find module') 'the installed worker loads on its own'
    Check ((@(& $script -Root $root) -join "`n") -match 'change=0') 'a second run changes nothing'

    & $script -Root $root -Rollback $name | Out-Null
    $gone = [IO.Path]::Combine($root, 'edari', 'remote', 'accounting-provider', 'config', 'fiscal-years.json')
    Check ([IO.File]::ReadAllText($worker) -eq '// old' -and [IO.File]::ReadAllText($edariPs) -eq '# old' -and [IO.File]::ReadAllText($cfgPath) -eq $before -and -not (Test-Path $gone)) 'rollback restores every file and removes new ones'

    $cfg.edari.Remove('remoteUrl'); [IO.File]::WriteAllText($cfgPath, ($cfg | ConvertTo-Json -Depth 5))
    Check (Refused { & $script -Root $root } 'accountant device only') 'refused on a device without the listener'
} finally { if (Test-Path $tmp) { Remove-Item $tmp -Recurse -Force } }
"Test-CashierReprintUpdate: $pass PASS, $fail FAIL"
if ($fail) { exit 1 }
# The worker is run above without Edari and exits non-zero on purpose; do not leak that code to the runner.
exit 0
