#Requires -Version 5.1
# ============================================================
# Test-EdariRemoteBoot.ps1
#
# Boot-time Edari listener of the manual A4 tool (tools/manual-a4-print/edari-remote-boot-lib.ps1,
# edari-remote-setup.ps1 -Role ServerBoot / BootRollback; owner decision 2026-12-12):
#   1. tool folder ACL: protected, Administrators/SYSTEM full, Users read & execute only, no write for anyone else;
#      a ProgramData folder before hardening is writable by Users (the hole being closed);
#   2. secret file ACL: Administrators/SYSTEM full + LOCAL SERVICE read, nobody else (not Users, not the old reader);
#   3. data file: one LOCAL SERVICE read rule added, existing rules kept, idempotent;
#   4. backup -> change -> restore gives back the exact DACLs (directory, file) and the exact task;
#   5. a real task built by New-ListenerBootTaskParts: startup trigger, LOCAL SERVICE, ServiceAccount, Limited,
#      restart on failure, one instance; started on demand it runs as LOCAL SERVICE, not administrator,
#      with nobody logged on as that account and no password;
#   6. edari-remote-setup.ps1 parses on PowerShell 5.1 and offers ServerBoot / BootRollback.
# Temporary folders and one temporary task only (removed at the end). No real tool path is touched.
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-EdariRemoteBoot.ps1
# ============================================================
[CmdletBinding()]
param()
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch { Write-Verbose 'console encoding unchanged' }

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$toolDir = Join-Path $repoRoot 'tools\manual-a4-print'
. (Join-Path $toolDir 'edari-remote-boot-lib.ps1')

$script:pass = 0
$script:fail = 0
function Assert-True([bool]$Condition, [string]$Message) {
    if ($Condition) { $script:pass++; Write-Host "  ok  : $Message" }
    else { $script:fail++; Write-Host "  FAIL: $Message" -ForegroundColor Red }
}
function Get-Rules([string]$Path, [bool]$Inherited = $true) {
    return @((Get-Acl -LiteralPath $Path).GetAccessRules($true, $Inherited, [System.Security.Principal.SecurityIdentifier]))
}
function Get-Dacl([string]$Path) { return (Get-Acl -LiteralPath $Path).GetSecurityDescriptorSddlForm('Access') }

$isAdmin = (New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) { throw 'Test-EdariRemoteBoot needs an elevated shell (CI windows runner is)' }

$tag = [guid]::NewGuid().ToString('N').Substring(0, 8)
# Under ProgramData on purpose: it carries the real default "Users: create files/folders" inheritance.
$base = Join-Path $env:ProgramData ('ozk-boot-test-' + $tag)
$taskName = 'OZK Test Edari Remote Boot ' + $tag
$fsr = [System.Security.AccessControl.FileSystemRights]
$ls = 'S-1-5-19'

try {
    New-Item -ItemType Directory -Force -Path (Join-Path $base 'root\app\tools') | Out-Null
    $root = Join-Path $base 'root'
    $code = Join-Path $root 'app\tools\server.js'
    [IO.File]::WriteAllText($code, '// code')
    $secret = Join-Path $root 'edari-remote.token'
    [IO.File]::WriteAllText($secret, 'x' * 40)
    $data = Join-Path $base 'modes.json'
    [IO.File]::WriteAllText($data, '{}')

    Write-Host '== 1. tool folder read-only for non-administrators'
    Assert-True (@(Get-NonAdminWriteRules $root).Count -gt 0) 'before: a ProgramData folder is writable by non-administrators (the hole)'
    $sec = New-ToolRootSecurity
    Assert-True $sec.AreAccessRulesProtected 'tool root ACL is protected (no ProgramData inheritance)'
    $rules = @($sec.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))
    Assert-True ($rules.Count -eq 3) 'exactly three rules (Administrators, SYSTEM, Users)'
    foreach ($sid in 'S-1-5-32-544', 'S-1-5-18') { Assert-True (@($rules | Where-Object { $_.IdentityReference.Value -eq $sid -and $_.FileSystemRights -eq $fsr::FullControl }).Count -eq 1) "$sid full control" }
    # Windows adds Synchronize to an allow rule (ReadAndExecute, Synchronize): compare by bits, not by equality.
    $usersRules = @($rules | Where-Object { $_.IdentityReference.Value -eq 'S-1-5-32-545' })
    $rx = [int]$fsr::ReadAndExecute
    $writeBits = [int]($fsr::Write -bor $fsr::Delete -bor $fsr::DeleteSubdirectoriesAndFiles -bor $fsr::ChangePermissions -bor $fsr::TakeOwnership)
    Assert-True ($usersRules.Count -eq 1 -and (([int]$usersRules[0].FileSystemRights) -band $rx) -eq $rx -and (([int]$usersRules[0].FileSystemRights) -band $writeBits) -eq 0) 'Users read & execute only (no write, delete, permission or ownership bit)'
    $before = @{ root = (Get-Dacl $root); app = (Get-Dacl (Join-Path $root 'app')); code = (Get-Dacl $code); secret = (Get-Dacl $secret); data = (Get-Dacl $data) }
    $backup = Save-BootBackup (Join-Path $base 'backups') @($root, (Join-Path $root 'app'), $code, $secret, $data, (Join-Path $base 'missing.json')) ''
    Assert-True (Test-Path (Join-Path $backup 'backup.json')) 'backup written before any change'
    Assert-True (@((Read-BootBackup $backup).acls).Count -eq 5) 'backup holds the five existing paths (a missing one is skipped)'
    Set-ToolRootReadOnly $root
    foreach ($p in @($root, (Join-Path $root 'app'), $code)) { Assert-True (@(Get-NonAdminWriteRules $p).Count -eq 0) "after: no non-administrator write on $(Split-Path -Leaf $p)" }
    Assert-True (Test-AclGrantsRead $code $ls -IncludeUsers) 'after: code still readable through Users (LOCAL SERVICE, the tool user)'

    Write-Host '== 2. secret file: LOCAL SERVICE read, nobody else'
    Set-SecretFileReader $secret $ls
    $sr = @(Get-Rules $secret)
    Assert-True ((Get-Acl -LiteralPath $secret).AreAccessRulesProtected) 'secret ACL protected (tool root inheritance ignored)'
    Assert-True ($sr.Count -eq 3) 'exactly three rules'
    Assert-True (Test-AclGrantsRead $secret $ls) 'LOCAL SERVICE can read'
    Assert-True (-not (Test-AclGrantsRead $secret 'S-1-5-32-545')) 'Users cannot read'
    Assert-True (@($sr | Where-Object { $_.IdentityReference.Value -eq $ls -and (([int]$_.FileSystemRights) -band [int]$fsr::Write) -ne 0 }).Count -eq 0) 'LOCAL SERVICE cannot write'

    Write-Host '== 3. data file: one read rule added, nothing removed'
    $n0 = @(Get-Rules $data).Count
    Assert-True (Add-FileReadRule $data $ls) 'rule added'
    Assert-True (@(Get-Rules $data).Count -eq ($n0 + 1)) 'existing rules kept'
    Assert-True (-not (Add-FileReadRule $data $ls)) 'second call adds nothing'
    Assert-True (Test-AclGrantsRead $data $ls) 'LOCAL SERVICE can read'

    Write-Host '== 4. restore gives back the exact DACLs'
    $restored = @(Restore-BootAcls (Read-BootBackup $backup))
    Assert-True ($restored.Count -eq 5) 'five paths restored'
    Assert-True ((Get-Dacl $root) -eq $before.root) 'root DACL identical'
    Assert-True ((Get-Dacl (Join-Path $root 'app')) -eq $before.app) 'app DACL identical'
    Assert-True ((Get-Dacl $code) -eq $before.code) 'code file DACL identical (inheritance re-applied)'
    Assert-True ((Get-Dacl $secret) -eq $before.secret) 'secret DACL identical'
    Assert-True ((Get-Dacl $data) -eq $before.data) 'data file DACL identical'

    Write-Host '== 5. real task: startup, LOCAL SERVICE, least privilege'
    $out = Join-Path $base 'out'
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    $outItem = Get-Item -LiteralPath $out
    $oa = $outItem.GetAccessControl('Access')
    $oa.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((New-Object System.Security.Principal.SecurityIdentifier($ls)), 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow')))
    $outItem.SetAccessControl($oa)
    $probe = Join-Path $base 'probe.ps1'
    $probeText = @'
$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
$adm = (New-Object System.Security.Principal.WindowsPrincipal($id)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
[IO.File]::WriteAllText((Join-Path $args[0] 'who.txt'), ($id.User.Value + '|' + $adm + '|' + $env:LOCALAPPDATA))
'@
    [IO.File]::WriteAllText($probe, $probeText)
    $parts = New-ListenerBootTaskParts 'powershell.exe' ("-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$probe`" `"$out`"") $base
    Register-ScheduledTask -TaskName $taskName -Action $parts.Action -Trigger $parts.Trigger -Principal $parts.Principal -Settings $parts.Settings | Out-Null
    $t = Get-ScheduledTask -TaskName $taskName
    $sid = (New-Object System.Security.Principal.NTAccount($t.Principal.UserId)).Translate([System.Security.Principal.SecurityIdentifier]).Value
    Assert-True ($sid -eq $ls) 'principal is LOCAL SERVICE'
    Assert-True ([string]$t.Principal.LogonType -eq 'ServiceAccount') 'logon type ServiceAccount (no password stored)'
    Assert-True ([string]$t.Principal.RunLevel -eq 'Limited') 'run level Limited'
    Assert-True (@($t.Triggers).Count -eq 1 -and $t.Triggers[0].CimClass.CimClassName -eq 'MSFT_TaskBootTrigger') 'one trigger: Windows startup (no logon trigger)'
    Assert-True ($t.Settings.RestartCount -eq 999 -and [string]$t.Settings.RestartInterval -eq 'PT1M') 'restart every minute on failure'
    Assert-True ([string]$t.Settings.MultipleInstances -eq 'IgnoreNew') 'one instance only'
    Assert-True ([string]$t.Settings.ExecutionTimeLimit -eq 'PT0S') 'no time limit (long-running listener)'
    Start-ScheduledTask -TaskName $taskName
    $who = Join-Path $out 'who.txt'
    $deadline = (Get-Date).AddSeconds(60)
    while (-not (Test-Path $who) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
    $w = if (Test-Path $who) { ([IO.File]::ReadAllText($who)).Split('|') } else { @('', '', '') }
    Assert-True ($w[0] -eq $ls) "the task ran as LOCAL SERVICE ($($w[0]))"
    Assert-True ($w[1] -eq 'False') 'not an administrator'
    Assert-True ($w[2] -match 'ServiceProfiles\\LocalService') 'its own profile (LOCALAPPDATA of LOCAL SERVICE)'

    Write-Host '== 4b. task backup -> replace -> restore'
    $tb = Save-BootBackup (Join-Path $base 'backups') @() $taskName
    $xmlBefore = Export-ScheduledTask -TaskName $taskName
    $logon = New-ScheduledTaskTrigger -AtLogOn
    Register-ScheduledTask -TaskName $taskName -Action $parts.Action -Trigger $logon -Principal $parts.Principal -Settings $parts.Settings -Force | Out-Null
    Assert-True ((Get-ScheduledTask -TaskName $taskName).Triggers[0].CimClass.CimClassName -eq 'MSFT_TaskLogonTrigger') 'task replaced (logon trigger)'
    $name = Restore-BootTask $tb (Read-BootBackup $tb)
    Assert-True ($name -eq $taskName) 'task restored by name'
    $xmlAfter = Export-ScheduledTask -TaskName $taskName
    $strip = { param($x) ($x -replace '<Date>[^<]*</Date>', '' -replace '<URI>[^<]*</URI>', '') }
    Assert-True ((& $strip $xmlAfter) -eq (& $strip $xmlBefore)) 'restored task XML identical to the saved one'

    Write-Host '== 6. setup script'
    $setup = Join-Path $toolDir 'edari-remote-setup.ps1'
    $errs = $null
    [void][System.Management.Automation.Language.Parser]::ParseFile($setup, [ref]$null, [ref]$errs)
    Assert-True (@($errs).Count -eq 0) 'edari-remote-setup.ps1 parses'
    $txt = [IO.File]::ReadAllText($setup)
    Assert-True ($txt -match "'ServerBoot'" -and $txt -match "'BootRollback'") 'roles ServerBoot and BootRollback exist'
    Assert-True ($txt -match 'Invoke-BootRollback \$backup') 'ServerBoot rolls back automatically on failure'
    Assert-True ($txt -notmatch 'Password\s*=' -and $txt -notmatch '-Password\s+\$') 'no password handled by the boot mode'
    $bundle = [IO.File]::ReadAllText((Join-Path $toolDir 'bundle-files.json')) | ConvertFrom-Json
    Assert-True (@($bundle.files) -contains 'tools/manual-a4-print/edari-remote-boot-lib.ps1') 'boot lib shipped in the tool bundle'
} finally {
    if (Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue) {
        Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }
    if (Test-Path -LiteralPath $base) { Remove-Item -LiteralPath $base -Recurse -Force -ErrorAction SilentlyContinue }
}

Write-Host ""
Write-Host "pass=$script:pass fail=$script:fail"
if ($script:fail -gt 0) { exit 1 }
exit 0
