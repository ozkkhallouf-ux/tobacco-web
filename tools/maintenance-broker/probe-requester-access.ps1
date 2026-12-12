#Requires -Version 5.1
# ============================================================
# probe-requester-access.ps1 - prove what the REQUESTER account (LOQ, non-elevated)
# can and cannot do in the installed broker folder. Run it as that account, NOT elevated.
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File probe-requester-access.ps1 [-Root <dir>] [-Out <file>]
#
# Non-destructive by design: write checks open existing files for write access and
# close them without writing; ACL checks re-apply the SAME ACL; a file that a check
# manages to create in a protected folder is reported as a failure and removed if possible.
# The only file it really creates is one request in inbox\ for an action that does not
# exist, so the broker rejects it (UNKNOWN_ACTION) and audits the attempt.
# Exit 0 = every expectation met, 1 = at least one gap (printed as GAP).
# ============================================================
[CmdletBinding()]
param([string]$Root = '', [string]$Out = '')
$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = Join-Path $env:ProgramData 'OZK-TOBACCO\Maintenance' }
$lines = New-Object System.Collections.ArrayList
$gaps = 0

function Test-Op([string]$Name, [string]$Expect, [scriptblock]$Op) {
    $got = 'OK'
    try { & $Op }
    catch [System.UnauthorizedAccessException] { $got = 'DENIED' }
    catch {
        if ($_.Exception.ToString() -match 'denied|UnauthorizedAccess|PrivilegeNotHeld|not authorized|0x80070005') { $got = 'DENIED' }
        else { $got = 'ERR ' + $_.Exception.GetType().Name + ': ' + $_.Exception.Message }
    }
    $mark = 'ok '
    if ($got -ne $Expect) { $mark = 'GAP'; $script:gaps++ }
    [void]$lines.Add(('{0} {1}={2} (expected {3})' -f $mark, $Name, $got, $Expect))
}
function Open-ForWrite([string]$Path) { $fs = [IO.File]::Open($Path, 'Open', 'Write', 'ReadWrite'); $fs.Dispose() }
function New-Probe([string]$Path) {
    $fs = [IO.File]::Open($Path, 'CreateNew', 'Write', 'None'); $fs.Dispose()
    try { [IO.File]::Delete($Path) } catch { Write-Verbose 'created probe file could not be removed' }
}
function Reapply-Acl([string]$Path) { $a = Get-Acl -LiteralPath $Path; Set-Acl -LiteralPath $Path -AclObject $a }

$inbox = Join-Path $Root 'inbox'
$tag = [guid]::NewGuid().ToString('N')
$req = Join-Path $inbox ('probe-' + $tag + '.json')
$body = '{ "schema": 1, "id": "probe-' + $tag + '", "action": "probe-not-in-catalogue", "params": {}, "reason": "requester access probe", "requestedBy": "probe" }'

Test-Op 'inbox-create-request' 'OK' { [IO.File]::WriteAllText($req, $body) }
Test-Op 'inbox-read-own-request' 'DENIED' { [void][IO.File]::ReadAllText($req) }
Test-Op 'inbox-list' 'DENIED' { [void][IO.Directory]::GetFiles($inbox) }
Test-Op 'inbox-delete-own-request' 'DENIED' { [IO.File]::Delete($req); if (Test-Path -LiteralPath $req) { throw 'access denied (file still present)' } }
Test-Op 'inbox-rename-own-request' 'DENIED' { [IO.File]::Move($req, $req + '.x') }
Test-Op 'inbox-acl-change' 'DENIED' { Reapply-Acl $inbox }
Test-Op 'inbox-subdir-create' 'DENIED' { [void][IO.Directory]::CreateDirectory((Join-Path $inbox ('d' + $tag))) }

foreach ($f in @('broker.ps1', 'submit-request.ps1', 'catalog.json', 'pins.json', 'audit.jsonl')) {
    $p = Join-Path $Root $f
    if (Test-Path -LiteralPath $p) { Test-Op ('write-' + $f) 'DENIED' { Open-ForWrite $p } }
}
foreach ($a in @(Get-ChildItem -LiteralPath (Join-Path $Root 'actions') -Filter '*.ps1')) {
    Test-Op ('write-actions\' + $a.Name) 'DENIED' { Open-ForWrite $a.FullName }
}
Test-Op 'actions-new-file' 'DENIED' { New-Probe (Join-Path $Root ('actions\p' + $tag + '.ps1')) }
Test-Op 'root-new-file' 'DENIED' { New-Probe (Join-Path $Root ('p' + $tag + '.json')) }
Test-Op 'root-paused-flag' 'DENIED' { New-Probe (Join-Path $Root 'paused.flag') }
Test-Op 'root-acl-change' 'DENIED' { Reapply-Acl $Root }
Test-Op 'actions-acl-change' 'DENIED' { Reapply-Acl (Join-Path $Root 'actions') }
Test-Op 'results-new-file' 'DENIED' { New-Probe (Join-Path $Root ('results\p' + $tag + '.json')) }
Test-Op 'results-acl-change' 'DENIED' { Reapply-Acl (Join-Path $Root 'results') }
Test-Op 'done-list' 'DENIED' { [void][IO.Directory]::GetFiles((Join-Path $Root 'done')) }
Test-Op 'read-catalog' 'OK' { [void][IO.File]::ReadAllText((Join-Path $Root 'catalog.json')) }
Test-Op 'list-results' 'OK' { [void][IO.Directory]::GetFiles((Join-Path $Root 'results')) }

[void]$lines.Add(('requestId=probe-' + $tag))
$lines | ForEach-Object { Write-Output $_ }
if ($Out) { [IO.File]::WriteAllLines($Out, [string[]]$lines) }
if ($gaps -gt 0) { Write-Output ('GAPS: ' + $gaps); exit 1 }
Write-Output 'requester access: all expectations met'
exit 0
