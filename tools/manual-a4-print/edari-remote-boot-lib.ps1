# OZK manual A4 print - boot-time Edari listener on OZK2026 (owner decision 2026-12-12, option A).
# Dot-sourced by edari-remote-setup.ps1 (-Role ServerBoot / BootRollback) and by tools\tests\Test-EdariRemoteBoot.ps1.
# Pure helpers: no path of the live machine is hard-coded here, everything is passed in.
#
#   - the listener task runs at Windows startup as NT AUTHORITY\LOCAL SERVICE (S-1-5-19): no password stored or
#     typed, not an administrator, no logon of LOQ needed;
#   - the tool folder (ProgramData\OZK\ManualA4Print and app\) becomes read-only for non-administrators
#     (removes the ProgramData default "Users: create files/folders" + CREATOR OWNER), so nobody but an
#     administrator can plant or change code that LOCAL SERVICE (or the tool user) runs;
#   - secrets (token, pfx, pfx password): Administrators + SYSTEM full, LOCAL SERVICE read, nobody else;
#   - modes.json / no-balance-parties.json: one explicit "LOCAL SERVICE: read" rule added, nothing removed;
#   - every ACL touched and the old task are saved first (Access SDDL + task XML) and restored by Restore-*.

$script:SidAdmins = 'S-1-5-32-544'
$script:SidSystem = 'S-1-5-18'
$script:SidUsers = 'S-1-5-32-545'
$script:SidLocalService = 'S-1-5-19'
$script:BootBackupSchema = 'ozk.edari-remote-boot-backup.v1'

function Get-BootSid([string]$Sid) { return New-Object System.Security.Principal.SecurityIdentifier($Sid) }

# Localised account name of LOCAL SERVICE (task principal UserId).
function Get-LocalServiceName { return (Get-BootSid $script:SidLocalService).Translate([System.Security.Principal.NTAccount]).Value }

# Tool root: protected, Administrators + SYSTEM full, Users read & execute. Inherited by app\ and its files.
# Protected files under it (secrets, sql.secret) keep their own explicit ACL.
function New-ToolRootSecurity {
    $inh = [System.Security.AccessControl.InheritanceFlags]'ContainerInherit,ObjectInherit'
    $none = [System.Security.AccessControl.PropagationFlags]::None
    $sec = New-Object System.Security.AccessControl.DirectorySecurity
    $sec.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($script:SidAdmins, $script:SidSystem)) {
        $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((Get-BootSid $sid), 'FullControl', $inh, $none, 'Allow')))
    }
    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((Get-BootSid $script:SidUsers), 'ReadAndExecute', $inh, $none, 'Allow')))
    return $sec
}

# Secret file: protected, Administrators + SYSTEM full, one reader (SID) read.
function New-SecretFileSecurity([string]$ReaderSid) {
    $sec = New-Object System.Security.AccessControl.FileSecurity
    $sec.SetAccessRuleProtection($true, $false)
    foreach ($sid in @($script:SidAdmins, $script:SidSystem)) {
        $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((Get-BootSid $sid), 'FullControl', 'Allow')))
    }
    $sec.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((Get-BootSid $ReaderSid), 'Read', 'Allow')))
    return $sec
}

# Writes the DACL (and its protection flag) of one path, and nothing else: a fresh security object carrying only the
# Access section, applied with SetAccessControl, so owner / group / audit (SACL) are never written. Set-Acl with a
# Get-Acl object can try to write the SACL too and fail with "SeSecurityPrivilege" (seen on PS 5.1).
function Set-PathDacl([string]$Path, [string]$Sddl) {
    $item = Get-Item -LiteralPath $Path -Force
    $sec = if ($item.PSIsContainer) { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }
    $sec.SetSecurityDescriptorSddlForm($Sddl, 'Access')
    $item.SetAccessControl($sec)
}

function Set-ToolRootReadOnly([string]$Root) { Set-PathDacl $Root ((New-ToolRootSecurity).GetSecurityDescriptorSddlForm('Access')) }

function Set-SecretFileReader([string]$File, [string]$ReaderSid) { Set-PathDacl $File ((New-SecretFileSecurity $ReaderSid).GetSecurityDescriptorSddlForm('Access')) }

# Adds "<sid>: Read" to one file; nothing else changes. No-op when an explicit allow-read rule is already there.
function Add-FileReadRule([string]$File, [string]$Sid) {
    $item = Get-Item -LiteralPath $File -Force
    $acl = $item.GetAccessControl('Access')
    $read = [int][System.Security.AccessControl.FileSystemRights]::Read
    foreach ($r in @($acl.GetAccessRules($true, $false, [System.Security.Principal.SecurityIdentifier]))) {
        if ($r.IdentityReference.Value -eq $Sid -and $r.AccessControlType -eq 'Allow' -and (([int]$r.FileSystemRights) -band $read) -eq $read) { return $false }
    }
    $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule((Get-BootSid $Sid), 'Read', 'Allow')))
    $item.SetAccessControl($acl)
    return $true
}

# Can <sid> read this file according to its ACL (allow rules, explicit or inherited, for the SID itself or BUILTIN\Users)?
# Used by the checks; deny rules are not used anywhere in this design.
function Test-AclGrantsRead([string]$Path, [string]$Sid, [switch]$IncludeUsers) {
    $read = [int][System.Security.AccessControl.FileSystemRights]::Read
    $ids = @($Sid); if ($IncludeUsers) { $ids += $script:SidUsers }
    foreach ($r in @((Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
        if ($ids -contains $r.IdentityReference.Value -and $r.AccessControlType -eq 'Allow' -and (([int]$r.FileSystemRights) -band $read) -eq $read) { return $true }
    }
    return $false
}

# Any non-administrator write right (write data, append/create folders, delete, change permissions, take ownership)
# granted on this path to anyone other than Administrators / SYSTEM?
function Get-NonAdminWriteRules([string]$Path) {
    $mask = [int]([System.Security.AccessControl.FileSystemRights]'WriteData,AppendData,WriteExtendedAttributes,WriteAttributes,Delete,DeleteSubdirectoriesAndFiles,ChangePermissions,TakeOwnership')
    $out = @()
    foreach ($r in @((Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))) {
        if ($r.AccessControlType -ne 'Allow') { continue }
        if (@($script:SidAdmins, $script:SidSystem) -contains $r.IdentityReference.Value) { continue }
        if ((([int]$r.FileSystemRights) -band $mask) -ne 0) { $out += ($r.IdentityReference.Value + ':' + $r.FileSystemRights) }
    }
    return $out
}

# Backup: Access SDDL of each existing path + the current task XML, in a new folder under $BackupRoot.
function Save-BootBackup([string]$BackupRoot, [string[]]$Paths, [string]$TaskName) {
    $dir = Join-Path $BackupRoot ('boot-' + (Get-Date -Format 'yyyyMMddTHHmmss'))
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    $acls = @()
    foreach ($p in $Paths) {
        if (-not (Test-Path -LiteralPath $p)) { continue }
        $acls += [pscustomobject]@{ path = $p; sddl = (Get-Acl -LiteralPath $p).GetSecurityDescriptorSddlForm('Access') }
    }
    $task = $null
    if ($TaskName) {
        $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        if ($t) {
            $xml = Export-ScheduledTask -TaskName $TaskName -TaskPath $t.TaskPath
            [System.IO.File]::WriteAllText((Join-Path $dir 'task.xml'), $xml, (New-Object System.Text.UnicodeEncoding($false, $true)))
            $task = [pscustomobject]@{ name = $TaskName; path = $t.TaskPath; file = 'task.xml' }
        }
    }
    $manifest = [pscustomobject]@{ schema = $script:BootBackupSchema; at = (Get-Date).ToUniversalTime().ToString('o'); host = $env:COMPUTERNAME; acls = $acls; task = $task }
    [System.IO.File]::WriteAllText((Join-Path $dir 'backup.json'), ($manifest | ConvertTo-Json -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
    return $dir
}

function Read-BootBackup([string]$Dir) {
    $file = Join-Path $Dir 'backup.json'
    if (-not (Test-Path -LiteralPath $file)) { throw "boot backup: $file missing" }
    $m = [System.IO.File]::ReadAllText($file) | ConvertFrom-Json
    if ($m.schema -ne $script:BootBackupSchema) { throw "boot backup: unknown schema in $file" }
    return $m
}

# Restores every saved Access SDDL (DACL + protection flag only; owners are never changed).
# Directories first (deepest last), then files, so a restored parent does not override a restored child.
function Restore-BootAcls($Manifest) {
    $restored = @()
    $items = @($Manifest.acls | Where-Object { Test-Path -LiteralPath $_.path })
    $dirs = @($items | Where-Object { Test-Path -LiteralPath $_.path -PathType Container } | Sort-Object { $_.path.Length })
    $files = @($items | Where-Object { Test-Path -LiteralPath $_.path -PathType Leaf })
    foreach ($e in @($dirs + $files)) {
        Set-PathDacl $e.path ([string]$e.sddl)
        $restored += $e.path
    }
    return $restored
}

# Re-registers the task saved by Save-BootBackup (same name, folder and XML: principal, trigger, action, settings).
# Returns the task name, or $null when the backup holds no task.
function Restore-BootTask([string]$Dir, $Manifest) {
    if (-not $Manifest.task) { return $null }
    $xml = [System.IO.File]::ReadAllText((Join-Path $Dir ([string]$Manifest.task.file)))
    Register-ScheduledTask -TaskName ([string]$Manifest.task.name) -TaskPath ([string]$Manifest.task.path) -Xml $xml -Force | Out-Null
    return [string]$Manifest.task.name
}

# Task parts for the listener: Windows startup, LOCAL SERVICE, least privilege, restart on failure, one instance.
function New-ListenerBootTaskParts([string]$Execute, [string]$Argument, [string]$WorkingDirectory) {
    return @{
        Action    = New-ScheduledTaskAction -Execute $Execute -Argument $Argument -WorkingDirectory $WorkingDirectory
        Trigger   = New-ScheduledTaskTrigger -AtStartup
        Principal = New-ScheduledTaskPrincipal -UserId (Get-LocalServiceName) -LogonType ServiceAccount -RunLevel Limited
        Settings  = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
            -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
    }
}

# Owner (SID) of the running listener processes (node.exe ... --serve-edari-remote).
function Get-ListenerProcessOwners {
    $out = @()
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'serve-edari-remote' })) {
        $sid = (Invoke-CimMethod -InputObject $p -MethodName GetOwnerSid -ErrorAction SilentlyContinue).Sid
        $out += [pscustomobject]@{ pid = $p.ProcessId; sid = $sid }
    }
    return $out
}

function Stop-ListenerProcesses {
    foreach ($p in @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -match 'serve-edari-remote' })) {
        Stop-Process -Id $p.ProcessId -Force -ErrorAction SilentlyContinue
    }
}
