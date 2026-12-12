#Requires -Version 5.1
# ============================================================
# host-readonly-audit.ps1 - READ-ONLY security snapshot of a Windows host before any
# maintenance channel is designed for it (used for OZKUSER; same items as the OZK2026 audit).
#
#   powershell -NoProfile -ExecutionPolicy Bypass -File host-readonly-audit.ps1 -Out "$env:USERPROFILE\Desktop\ozk-host-audit.txt"
#
# Changes nothing: no task, service, file, ACL, registry or account is modified; it only
# writes the report file named by -Out. Prints names, states and ACL summaries only: never
# environment values, passwords, keys or connection strings. Works without elevation; when
# run elevated it also lists the COMMENTS (not the keys) of administrators_authorized_keys.
# ============================================================
[CmdletBinding()]
param([Parameter(Mandatory = $true)][string]$Out)
$ErrorActionPreference = 'Continue'
$r = New-Object System.Collections.ArrayList
function Add([string]$s) { [void]$r.Add($s) }
# A script/program path: it may contain spaces, but never crosses a quote, '=', ';' or the start of
# another parameter (" -x" or " /x"), so a value written between two paths is never captured.
$script:PathRx = '[A-Za-z]:\\(?:(?!\s+[-/])[^"''|<>=;\r\n])+?\.(ps1|vbs|bat|cmd|js|exe)\b'
function Acl-Summary([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return 'missing' }
    try {
        $a = Get-Acl -LiteralPath $Path
        $w = @($a.Access | Where-Object { $_.AccessControlType -eq 'Allow' -and ($_.FileSystemRights.ToString() -match 'FullControl|Modify|Write|CreateFiles|AppendData|ChangePermissions|TakeOwnership') -and $_.IdentityReference.Value -notmatch 'SYSTEM$|Administrators$|TrustedInstaller$' } | ForEach-Object { $_.IdentityReference.Value + ':' + $_.FileSystemRights })
        return ('owner=' + $a.Owner + ' nonAdminWrite=[' + ($w -join '; ') + ']')
    } catch { return ('acl-unreadable: ' + $_.Exception.Message) }
}

$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$elevated = (New-Object Security.Principal.WindowsPrincipal($id)).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
Add ('== identity: host=' + $env:COMPUTERNAME + ' user=' + $id.Name + ' elevated=' + $elevated + ' at=' + (Get-Date).ToUniversalTime().ToString('o'))
Add ('== local administrators: ' + ((@(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction SilentlyContinue) | ForEach-Object { $_.Name }) -join ', '))
Add ('== local users: ' + ((@(Get-LocalUser -ErrorAction SilentlyContinue) | ForEach-Object { $_.Name + '(' + $(if ($_.Enabled) { 'on' } else { 'off' }) + ')' }) -join ', '))

$uac = Get-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System' -ErrorAction SilentlyContinue
Add ('== UAC: EnableLUA=' + $uac.EnableLUA + ' ConsentPromptBehaviorAdmin=' + $uac.ConsentPromptBehaviorAdmin + ' PromptOnSecureDesktop=' + $uac.PromptOnSecureDesktop + ' LocalAccountTokenFilterPolicy=' + $uac.LocalAccountTokenFilterPolicy)
try { $mp = Get-MpComputerStatus -ErrorAction Stop; Add ('== Defender: RealTime=' + $mp.RealTimeProtectionEnabled + ' AV=' + $mp.AntivirusEnabled) } catch { Add '== Defender: status unreadable' }
Add ('== Firewall: ' + ((@(Get-NetFirewallProfile -ErrorAction SilentlyContinue) | ForEach-Object { $_.Name + '=' + $_.Enabled }) -join ' '))
Add ('== ExecutionPolicy: ' + ((Get-ExecutionPolicy -List | ForEach-Object { $_.Scope.ToString() + '=' + $_.ExecutionPolicy }) -join ' '))

Add '== scheduled tasks (OZK/TOBACCO/Ameen/Edari/Print/Khalil): path\name | state | user | logon | runlevel | execute files params (no argument values)'
Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { ($_.TaskName + $_.TaskPath) -match 'OZK|TOBACCO|Ameen|Edari|Print|Khalil|Cashier|Bridge' -and $_.TaskPath -notmatch '^\\Microsoft\\' } | ForEach-Object {
    # Argument VALUES are never reported (a task may carry a credential as a value): only the
    # executable, the script/program paths it references and the parameter names it passes.
    $acts = @($_.Actions | ForEach-Object {
        $argText = [string]$_.Arguments
        $files = @([regex]::Matches($argText, $script:PathRx) | ForEach-Object { $_.Value })
        $names = @([regex]::Matches($argText, '(?<=^|\s)[-/][A-Za-z][A-Za-z0-9]{0,40}(?=\s|$|:)') | ForEach-Object { $_.Value })
        $_.Execute + ' files=[' + ($files -join '; ') + '] params=[' + ($names -join ' ') + ']'
    }) -join ' || '
    Add ('  ' + $_.TaskPath + $_.TaskName + ' | ' + $_.State + ' | ' + $_.Principal.UserId + ' | ' + $_.Principal.LogonType + ' | ' + $_.Principal.RunLevel + ' | ' + $acts)
    foreach ($a in $_.Actions) {
        $paths = @([regex]::Matches(($a.Execute + ' ' + $a.Arguments), $script:PathRx) | ForEach-Object { $_.Value })
        foreach ($p in $paths) { if ($p -notmatch '\\Windows\\') { Add ('      file ' + $p + ' -> ' + (Acl-Summary $p)); Add ('      dir  ' + (Split-Path -Parent $p) + ' -> ' + (Acl-Summary (Split-Path -Parent $p))) } }
    }
}

Add '== services (Amn/Ameen/Nexus/Edari/Print/sshd/WinRM/OZK)'
Get-CimInstance Win32_Service -ErrorAction SilentlyContinue | Where-Object { $_.Name -match 'Amn|Ameen|Nexus|NXDB|Edari|Spooler|sshd|WinRM|OZK|Claude|Anydesk|TeamViewer|Rust' } | ForEach-Object { Add ('  ' + $_.Name + ' | ' + $_.State + ' | ' + $_.StartMode + ' | ' + $_.StartName) }

Add '== ProgramData OZK folders'
foreach ($d in @('C:\ProgramData\OZK', 'C:\ProgramData\OZK-TOBACCO')) {
    if (Test-Path -LiteralPath $d) { Add ('  ' + $d + ' -> ' + (Acl-Summary $d)); Get-ChildItem -LiteralPath $d -Directory -ErrorAction SilentlyContinue | ForEach-Object { Add ('    ' + $_.FullName + ' -> ' + (Acl-Summary $_.FullName)) } }
}

Add '== OpenSSH server'
$cfg = 'C:\ProgramData\ssh\sshd_config'
if (Test-Path -LiteralPath $cfg) {
    Get-Content -LiteralPath $cfg | Where-Object { $_ -match '^\s*(PasswordAuthentication|PubkeyAuthentication|AllowUsers|AllowGroups|Match|AuthorizedKeysFile|PermitRootLogin|ForceCommand)' } | ForEach-Object { Add ('  ' + $_.Trim()) }
    $ak = 'C:\ProgramData\ssh\administrators_authorized_keys'
    if ($elevated -and (Test-Path -LiteralPath $ak)) { Get-Content -LiteralPath $ak | Where-Object { $_.Trim() } | ForEach-Object { $parts = @($_.Trim() -split '\s+'); $t = -1; for ($i = 0; $i -lt $parts.Count; $i++) { if ($parts[$i] -match '^(ssh-|ecdsa-|sk-)') { $t = $i; break } }; $comment = '(none)'; if ($t -ge 0 -and $parts.Count -gt ($t + 2)) { $comment = ($parts[($t + 2)..($parts.Count - 1)] -join ' ') }; $type = '(unrecognised line)'; if ($t -ge 0) { $type = $parts[$t] }; $opts = ''; if ($t -gt 0) { $opts = ' options=yes' }; Add ('  admin key: type=' + $type + $opts + ' comment=' + $comment) } }
    elseif (Test-Path -LiteralPath $ak) { Add '  administrators_authorized_keys: present (run elevated to list comments)' }
} else { Add '  sshd_config not found' }
Get-ChildItem -Path 'C:\Users\*\.ssh\authorized_keys' -ErrorAction SilentlyContinue | ForEach-Object { Add ('  user keys: ' + $_.FullName + ' lines=' + @(Get-Content -LiteralPath $_.FullName | Where-Object { $_.Trim() }).Count) }

Add '== Claude Code settings (permission keys only)'
Get-ChildItem -Path 'C:\Users\*\.claude\settings*.json' -ErrorAction SilentlyContinue | ForEach-Object {
    try { $j = Get-Content -LiteralPath $_.FullName -Raw | ConvertFrom-Json; $pm = $j.permissions; Add ('  ' + $_.FullName + ' defaultMode=' + $pm.defaultMode + ' allow=' + @($pm.allow).Count + ' deny=' + @($pm.deny).Count) } catch { Add ('  ' + $_.FullName + ' unreadable') }
}

[IO.File]::WriteAllLines($Out, [string[]]$r)
Write-Output ('written: ' + $Out + ' (' + $r.Count + ' lines). Nothing was changed.')
