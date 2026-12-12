#Requires -Version 5.1
# ============================================================
# Test-MaintenanceBrokerAcl.ps1
#
# Real-permission test of the maintenance broker install, on Windows PowerShell 5.1:
#   1. install.ps1 -Apply -NoTask into a temp folder (real protected ACLs, no scheduled task),
#   2. probe-requester-access.ps1 runs as a TEMPORARY NON-ADMIN local account (stand-in for
#      LOQ's non-elevated token): it may only create a request; it cannot read, list, delete or
#      rename requests, cannot change broker.ps1, actions, catalogue, pins, audit, results or any ACL,
#      cannot create paused.flag,
#   3. the broker (this elevated runner = stand-in for SYSTEM) then processes the probe request:
#      the out-of-catalogue action is REJECTED and audited, and a catalogue request submitted by the
#      same account through submit-request.ps1 runs OK.
# Needs an Administrator runner (CI). The temporary account and folder are removed at the end.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-MaintenanceBrokerAcl.ps1
# ============================================================
[CmdletBinding()]
param()

$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$srcDir = Join-Path $repoRoot 'tools\maintenance-broker'

$failures = New-Object System.Collections.ArrayList
function Add-Failure([string]$m) { [void]$failures.Add($m); Write-Host "  FAIL: $m" -ForegroundColor Red }
function Add-Pass([string]$m) { Write-Host "  ok  : $m" -ForegroundColor Green }
function Assert-True([bool]$Condition, [string]$Message) { if ($Condition) { Add-Pass $Message } else { Add-Failure $Message } }

$isAdmin = (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    if ($env:CI) { Write-Host 'FAIL: needs an Administrator runner in CI' -ForegroundColor Red; exit 1 }
    Write-Host 'skip: not Administrator (this test runs in CI)' -ForegroundColor Yellow; exit 0
}

$base = Join-Path ([IO.Path]::GetTempPath()) ('ozk-brokeracl-' + [guid]::NewGuid().ToString('N').Substring(0, 8))
$root = Join-Path $base 'Maintenance'
$work = Join-Path $base 'work'
$userName = 'ozkbrk' + [guid]::NewGuid().ToString('N').Substring(0, 8)
$userCreated = $false
$psExe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'

try {
    New-Item -ItemType Directory -Force -Path $base, $work | Out-Null
    $catalogPath = Join-Path $work 'catalog.test.json'
    [IO.File]::WriteAllText($catalogPath, ('{ "schema": 1, "expectedHost": "' + $env:COMPUTERNAME + '", "actions": { "collect-diagnostics": { "script": "collect-diagnostics.ps1", "timeoutSeconds": 120, "params": { "Scope": { "enum": ["gate"] } } } } }'))

    $chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'
    $rng = New-Object Security.Cryptography.RNGCryptoServiceProvider
    $bytes = New-Object byte[] 28
    $rng.GetBytes($bytes)
    $secure = New-Object Security.SecureString
    foreach ($c in [char[]]'Aa1!') { $secure.AppendChar($c) }
    foreach ($b in $bytes) { $secure.AppendChar($chars[$b % $chars.Length]) }
    $secure.MakeReadOnly()
    New-LocalUser -Name $userName -Password $secure -AccountNeverExpires -PasswordNeverExpires -UserMayNotChangePassword -Description 'OZK maintenance broker ACL test (temporary)' | Out-Null
    $userCreated = $true
    $usersGroup = (New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')).Translate([Security.Principal.NTAccount]).Value.Split('\')[-1]
    Add-LocalGroupMember -Group $usersGroup -Member $userName -ErrorAction SilentlyContinue

    $manifestBytes = [IO.File]::ReadAllBytes((Join-Path $srcDir 'install-manifest.json'))
    $lf = New-Object Collections.Generic.List[byte]
    for ($i = 0; $i -lt $manifestBytes.Length; $i++) { if (-not ($manifestBytes[$i] -eq 13 -and ($i + 1) -lt $manifestBytes.Length -and $manifestBytes[$i + 1] -eq 10)) { $lf.Add($manifestBytes[$i]) } }
    $manifestSha = -join ([Security.Cryptography.SHA256]::Create().ComputeHash($lf.ToArray()) | ForEach-Object { $_.ToString('x2') })

    Write-Host '== install refuses a tampered checkout (manifest check on the installed copies)'
    $tamperSrc = Join-Path $work 'src-tampered'
    Copy-Item -LiteralPath $srcDir -Destination $tamperSrc -Recurse
    [IO.File]::AppendAllText((Join-Path $tamperSrc 'broker.ps1'), "`n# tampered`n")
    $tamperRoot = Join-Path $base 'MaintenanceTampered'
    # the refused installs write to stderr; under 'Stop' PS 5.1 turns native stderr into a terminating error
    $savedEap = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
    & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $tamperSrc 'install.ps1') -ExpectedHost $env:COMPUTERNAME -Requester ($env:COMPUTERNAME + '\' + $userName) -Root $tamperRoot -CatalogPath $catalogPath -UnlistedCatalog -ManifestSha256 $manifestSha -NoTask -Apply 2>&1 | Out-Null
    $tamperExit = $LASTEXITCODE
    Assert-True ($tamperExit -ne 0 -and -not (Test-Path -LiteralPath (Join-Path $tamperRoot 'pins.json')) -and (Test-Path -LiteralPath (Join-Path $tamperRoot 'paused.flag'))) 'tampered broker.ps1 => install fails, paused, no pins'
    & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $srcDir 'install.ps1') -ExpectedHost $env:COMPUTERNAME -Requester ($env:COMPUTERNAME + '\' + $userName) -Root $tamperRoot -CatalogPath $catalogPath -UnlistedCatalog -ManifestSha256 ('0' * 64) -NoTask -Apply 2>&1 | Out-Null
    $wrongExit = $LASTEXITCODE
    $ErrorActionPreference = $savedEap
    Assert-True ($wrongExit -ne 0) 'wrong -ManifestSha256 => install refused'

    Write-Host '== install (protected ACLs, no task)'
    & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $srcDir 'install.ps1') -ExpectedHost $env:COMPUTERNAME -Requester ($env:COMPUTERNAME + '\' + $userName) -Root $root -CatalogPath $catalogPath -UnlistedCatalog -ManifestSha256 $manifestSha -NoTask -Apply
    Assert-True ($LASTEXITCODE -eq 0 -and (Test-Path -LiteralPath (Join-Path $root 'pins.json'))) 'install.ps1 -Apply -NoTask succeeded'
    $rootAcl = Get-Acl -LiteralPath $root
    Assert-True ($rootAcl.AreAccessRulesProtected -and $rootAcl.GetOwner([Security.Principal.SecurityIdentifier]).Value -eq 'S-1-5-32-544') 'root ACL protected, owner Administrators'

    # the work dir is where the non-admin account writes its own probe output
    $ws = Get-Acl -LiteralPath $work
    $userSid = (New-Object Security.Principal.NTAccount($env:COMPUTERNAME, $userName)).Translate([Security.Principal.SecurityIdentifier])
    $ws.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($userSid, 'Modify', 'ContainerInherit, ObjectInherit', 'None', 'Allow')))
    Set-Acl -LiteralPath $work -AclObject $ws

    Write-Host '== probe as a temporary non-admin account'
    $cred = New-Object Management.Automation.PSCredential(($env:COMPUTERNAME + '\' + $userName), $secure)
    $probeOut = Join-Path $work 'probe.txt'
    $argLine = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $root 'probe-requester-access.ps1') + '" -Root "' + $root + '" -Out "' + $probeOut + '"'
    $p = Start-Process -FilePath $psExe -ArgumentList $argLine -Credential $cred -WorkingDirectory $work -WindowStyle Hidden -Wait -PassThru
    Assert-True (Test-Path -LiteralPath $probeOut) ('probe ran as the non-admin account (exit ' + $p.ExitCode + ')')
    $probeId = ''
    if (Test-Path -LiteralPath $probeOut) {
        foreach ($l in [IO.File]::ReadAllLines($probeOut)) {
            Write-Host ('    ' + $l)
            if ($l -like 'GAP *') { Add-Failure ('requester access gap: ' + $l) }
            if ($l -like 'requestId=*') { $probeId = $l.Substring(10) }
        }
    }
    Assert-True ($p.ExitCode -eq 0) 'every requester expectation met (create only; no read, list, delete, rename, ACL change or write on broker files)'

    Write-Host '== submit a catalogue request as the same account'
    $subOut = Join-Path $work 'submit.txt'
    $subArgs = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ''' + (Join-Path $root 'submit-request.ps1') + ''' -Root ''' + $root + ''' -Action collect-diagnostics -Param @{ Scope = ''gate'' } -Reason ''acl test'' *> ''' + $subOut + '''"'
    $s = Start-Process -FilePath $psExe -ArgumentList $subArgs -Credential $cred -WorkingDirectory $work -WindowStyle Hidden -Wait -PassThru
    $subId = ''
    if (Test-Path -LiteralPath $subOut) { $m = [regex]::Match([IO.File]::ReadAllText($subOut), 'id=([0-9a-f-]{36})'); if ($m.Success) { $subId = $m.Groups[1].Value } }
    Assert-True ($s.ExitCode -eq 0 -and $subId) 'submit-request.ps1 works for the non-admin account'

    Write-Host '== broker (elevated, stand-in for SYSTEM) processes both requests'
    & $psExe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $root 'broker.ps1') -Root $root -MinFileAgeSeconds 0 | Out-Host
    $read = { param($id) $f = Join-Path $root ('results\' + $id + '.json'); if (Test-Path -LiteralPath $f) { return (Get-Content -LiteralPath $f -Raw | ConvertFrom-Json) }; return $null }
    $r1 = & $read $probeId
    Assert-True ($null -ne $r1 -and $r1.outcome -eq 'REJECT' -and $r1.detail -eq 'UNKNOWN_ACTION:probe-not-in-catalogue') 'out-of-catalogue request from the account is REJECTED'
    $r2 = & $read $subId
    Assert-True ($null -ne $r2 -and $r2.outcome -eq 'OK') 'catalogue request from the account runs OK'
    Assert-True (@(Get-ChildItem -LiteralPath (Join-Path $root 'inbox')).Count -eq 0) 'inbox drained'
    $audit = [IO.File]::ReadAllText((Join-Path $root 'audit.jsonl'))
    Assert-True ($audit -match 'probe-not-in-catalogue' -and $audit -match [regex]::Escape($subId)) 'both requests audited'
} catch {
    Add-Failure ('unexpected error: ' + $_.Exception.Message)
} finally {
    if ($userCreated) { try { Remove-LocalUser -Name $userName } catch { Add-Failure ('could not remove the temporary account: ' + $_.Exception.Message) } }
    if (Test-Path -LiteralPath $base) {
        try { & takeown.exe /F $base /R /D Y 2>&1 | Out-Null } catch { Write-Verbose 'takeown failed' }
        try { & icacls.exe $base /reset /T /C /Q 2>&1 | Out-Null } catch { Write-Verbose 'icacls reset failed' }
        Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue
    }
}

if ($failures.Count -gt 0) { Write-Host ('Maintenance broker ACL: {0} failure(s)' -f $failures.Count) -ForegroundColor Red; exit 1 }
Write-Host 'Maintenance broker ACL: all checks passed' -ForegroundColor Green
exit 0
