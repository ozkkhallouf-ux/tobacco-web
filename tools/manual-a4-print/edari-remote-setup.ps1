# OZK manual A4 print - Edari read through OZK2026 for a PC without the Edari server (accountant PC OZKUSER).
# Owner decision 2026-12-10: the only Edari reader stays on OZK2026 (edari-snapshot.ps1 on 127.0.0.1, SELECT only).
# This script only edits the tool's config.json (backup first), a token file, a TLS certificate, one firewall rule
# and one task. The connection is always TLS with OZK2026's own certificate pinned on the accountant PC.
# It never touches Edari, Ameen, the 80mm cashier, the autoprint worker, or any other task.
#
#   OZK2026 (admin):  .\edari-remote-setup.ps1 -Role Server [-AllowFrom 192.168.1.0/24,100.127.19.47] [-Port 47617]
#                     token + certificate are generated once; a pairing code is copied to the clipboard.
#   OZKUSER (admin):  .\edari-remote-setup.ps1 -Role Client [-Url https://192.168.1.200:47617]   (asks for the pairing code)
#   Check only:       .\edari-remote-setup.ps1 -Role Check
#   Rollback:         .\edari-remote-setup.ps1 -Role Rollback   (restores the last config backup; Server: removes rule + task)
#   Task runner:      -Role Run (used by the scheduled task on OZK2026 only)
[CmdletBinding()]
param(
    [ValidateSet('Server', 'Client', 'Check', 'Rollback', 'Run')]
    [Parameter(Mandatory)][string]$Role,
    [string[]]$AllowFrom = @('192.168.1.0/24', '100.127.19.47'),
    [int]$Port = 47617,
    [string]$Url = 'https://192.168.1.200:47617'
)
$ErrorActionPreference = 'Stop'
$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CfgFile = Join-Path $AppDir 'config.json'
$DataRoot = Join-Path $env:ProgramData 'OZK\ManualA4Print'
$TokenFile = Join-Path $DataRoot 'edari-remote.token'
$CertFile = Join-Path $DataRoot 'edari-remote.cert.pem'
$PfxFile = Join-Path $DataRoot 'edari-remote.pfx'
$PfxPassFile = Join-Path $DataRoot 'edari-remote.pfxpass'
$TaskName = 'OZK Edari Remote A4'
$RuleName = 'OZK Edari Remote A4'

function Test-Admin {
    $p = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
    return $p.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Find-Node {
    $n = Join-Path $AppDir '..\..\runtime\node.exe'
    if (Test-Path $n) { return (Resolve-Path $n).Path }
    $c = Get-Command node.exe -ErrorAction SilentlyContinue
    if (-not $c) { throw 'node.exe not found (runtime\node.exe or PATH)' }
    return $c.Source
}
function Read-Config {
    if (-not (Test-Path $CfgFile)) { return [pscustomobject]@{} }
    return (Get-Content -Raw -Encoding UTF8 $CfgFile | ConvertFrom-Json)
}
function Save-Config($cfg) {
    if (Test-Path $CfgFile) {
        $bak = "$CfgFile.bak-edari-remote-" + (Get-Date -Format 'yyyyMMddTHHmmss')
        Copy-Item -LiteralPath $CfgFile -Destination $bak
        Write-Host "BACKUP: $bak"
    }
    $json = $cfg | ConvertTo-Json -Depth 10
    [IO.File]::WriteAllText($CfgFile, $json, (New-Object Text.UTF8Encoding($false)))
}
function Set-Prop($obj, [string]$name, $value) {
    if ($obj.PSObject.Properties[$name]) { $obj.$name = $value } else { $obj | Add-Member -NotePropertyName $name -NotePropertyValue $value }
}
# Secret files: Administrators + SYSTEM full, the tool user read. No inheritance.
function Write-SecretFile([string]$file, [string]$text, [string]$readerUser) {
    New-Item -ItemType Directory -Force -Path $DataRoot | Out-Null
    [IO.File]::WriteAllText($file, $text, (New-Object Text.UTF8Encoding($false)))
    Protect-SecretFile $file $readerUser
}
function Protect-SecretFile([string]$file, [string]$readerUser) {
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @('BUILTIN\Administrators', 'NT AUTHORITY\SYSTEM')) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'Allow')))
    }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($readerUser, 'Read', 'Allow')))
    Set-Acl -LiteralPath $file -AclObject $acl
}
function New-RandomText([int]$bytes) {
    $b = New-Object byte[] $bytes
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    return [Convert]::ToBase64String($b).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}
# SecureString built char by char from a freshly generated random value (no plain-text conversion cmdlet).
function New-SecureText([string]$text) {
    $sec = New-Object Security.SecureString
    foreach ($ch in $text.ToCharArray()) { $sec.AppendChar($ch) }
    $sec.MakeReadOnly()
    return $sec
}
# Self-signed TLS certificate for OZK2026 (5 years). Exported to a PFX (random password, ACL) for node, and to a
# public PEM that the accountant PC pins. Removed from the certificate store after export.
function New-ServerCertificate([string]$readerUser) {
    $cert = New-SelfSignedCertificate -Subject 'CN=OZK2026 Edari Remote A4' -DnsName 'OZK2026' -KeyAlgorithm RSA -KeyLength 2048 `
        -HashAlgorithm SHA256 -NotAfter (Get-Date).AddYears(5) -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy Exportable
    try {
        $pass = New-RandomText 24
        Export-PfxCertificate -Cert $cert -FilePath $PfxFile -Password (New-SecureText $pass) | Out-Null
        Protect-SecretFile $PfxFile $readerUser
        Write-SecretFile $PfxPassFile $pass $readerUser
        $pem = "-----BEGIN CERTIFICATE-----`n" + [Convert]::ToBase64String($cert.RawData, 'InsertLineBreaks') + "`n-----END CERTIFICATE-----`n"
        [IO.File]::WriteAllText($CertFile, $pem, (New-Object Text.UTF8Encoding($false)))
    } finally {
        Remove-Item -LiteralPath ("Cert:\CurrentUser\My\" + $cert.Thumbprint) -DeleteKey -ErrorAction SilentlyContinue
    }
}
function Invoke-NodePing {
    Push-Location $AppDir
    # Continue here: under Stop, PS 5.1 turns node's stderr line into a terminating error, so the Client
    # role never reached its config.json restore after a failed ping.
    $ErrorActionPreference = 'Continue'
    try { $out = & (Find-Node) server.js --edari-remote-ping 2>&1; return @{ code = $LASTEXITCODE; text = ($out -join ' ') } } finally { Pop-Location }
}
function Test-Listening([int]$p) {
    $c = New-Object Net.Sockets.TcpClient
    try { return $c.ConnectAsync('127.0.0.1', $p).Wait(3000) } catch { return $false } finally { $c.Close() }
}
function Test-TokenText([string]$t) { return ($t -match '^[A-Za-z0-9_-]{32,256}$') }
function Stop-ToolServer {
    # Only this tool's UI server (node.exe running server.js on the tool port); it restarts from the shortcut with the new config.
    $toolPort = 47616
    $cfg = Read-Config
    if ($cfg.port) { $toolPort = [int]$cfg.port }
    $ids = @(Get-NetTCPConnection -LocalPort $toolPort -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($procId in $ids) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
        if ($p -and $p.Name -eq 'node.exe' -and $p.CommandLine -match 'server\.js' -and $p.CommandLine -notmatch 'serve-edari-remote') {
            Stop-Process -Id $procId -Force
            Write-Host "STOPPED_TOOL_SERVER: pid $procId (reopen the desktop shortcut)"
        }
    }
}

switch ($Role) {
    'Run' {
        $log = Join-Path $env:LOCALAPPDATA 'OZK\ManualA4Print'
        New-Item -ItemType Directory -Force -Path $log | Out-Null
        Set-Location $AppDir
        & (Find-Node) server.js --serve-edari-remote *>> (Join-Path $log 'edari-remote.log')
        exit $LASTEXITCODE
    }
    'Server' {
        if (-not (Test-Admin)) { throw 'run as Administrator' }
        if ($env:COMPUTERNAME -ne 'OZK2026') { throw "Server role is for OZK2026 only (this is $env:COMPUTERNAME)" }
        $user = "$env:USERDOMAIN\$env:USERNAME"
        if (Test-Path $TokenFile) {
            $token = (Get-Content -Raw $TokenFile).Trim()
            if (-not (Test-TokenText $token)) { throw "existing token file is invalid: $TokenFile" }
            Write-Host 'TOKEN: kept existing'
        } else {
            $token = New-RandomText 36
            Write-SecretFile $TokenFile $token $user
            Write-Host 'TOKEN: new'
        }
        if ((Test-Path $PfxFile) -and (Test-Path $PfxPassFile) -and (Test-Path $CertFile)) { Write-Host 'TLS: kept existing certificate' }
        else { New-ServerCertificate $user; Write-Host 'TLS: new self-signed certificate (5 years)' }
        $cfg = Read-Config
        Set-Prop $cfg 'edariRemoteServe' ([pscustomobject]@{ bind = '0.0.0.0'; port = $Port; tokenFile = $TokenFile; pfxFile = $PfxFile; pfxPassFile = $PfxPassFile; allowFrom = @($AllowFrom) })
        Save-Config $cfg
        Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
        New-NetFirewallRule -DisplayName $RuleName -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress $AllowFrom -Action Allow -Profile Any | Out-Null
        Write-Host "FIREWALL: inbound TCP $Port from $($AllowFrom -join ', ')"
        $action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument ("-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"" + $MyInvocation.MyCommand.Path + "`" -Role Run") -WorkingDirectory $AppDir
        $trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
        $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Force | Out-Null
        Start-ScheduledTask -TaskName $TaskName
        Start-Sleep -Seconds 4
        Write-Host ("LISTENER: " + $(if (Test-Listening $Port) { "OK on TCP $Port (TLS)" } else { "NOT LISTENING - see %LOCALAPPDATA%\OZK\ManualA4Print\edari-remote.log" }))
        # Pairing code = token + public certificate (no private key). Paste it on the accountant PC.
        # [IO.File] read: a PS 5.1 Get-Content string carries PSPath note properties, and ConvertTo-Json then
        # writes the certificate as an object instead of the PEM text (the accountant PC rejected it).
        $pair = @{ v = 1; token = $token; cert = [IO.File]::ReadAllText($CertFile) } | ConvertTo-Json -Compress
        Set-Clipboard -Value ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pair)))
        Write-Host 'NEXT: the pairing code is on the clipboard. On OZKUSER (admin): .\edari-remote-setup.ps1 -Role Client, then paste it.'
    }
    'Client' {
        if (-not (Test-Admin)) { throw 'run as Administrator' }
        if ($env:COMPUTERNAME -eq 'OZK2026') { throw 'Client role is for the accountant PC, not OZK2026' }
        $sec = Read-Host -AsSecureString 'Paste the pairing code from OZK2026'
        $code = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
        try { $pair = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($code)) | ConvertFrom-Json } catch { throw 'pairing code is invalid' }
        if ($pair.v -ne 1 -or -not (Test-TokenText ([string]$pair.token)) -or $pair.cert -isnot [string] -or $pair.cert -notmatch '^-----BEGIN CERTIFICATE-----') { throw 'pairing code is invalid' }
        if ($Url -notmatch '^https://') { throw 'Url must be https://' }
        $reader = (Get-CimInstance Win32_ComputerSystem).UserName
        if (-not $reader) { $reader = 'BUILTIN\Users' }
        Write-SecretFile $TokenFile ([string]$pair.token) $reader
        [IO.File]::WriteAllText($CertFile, [string]$pair.cert, (New-Object Text.UTF8Encoding($false)))
        $cfg = Read-Config
        Set-Prop $cfg 'edariRemote' ([pscustomobject]@{ url = $Url; tokenFile = $TokenFile; certFile = $CertFile })
        Save-Config $cfg
        $p = Invoke-NodePing
        if ($p.code -ne 0) {
            $bak = Get-ChildItem -LiteralPath $AppDir -Filter 'config.json.bak-edari-remote-*' | Sort-Object Name | Select-Object -Last 1
            if ($bak) { Copy-Item -LiteralPath $bak.FullName -Destination $CfgFile -Force }
            throw "OZK2026 did not accept this PC; config.json restored. $($p.text)"
        }
        Write-Host "PING: OK $($p.text)"
        Stop-ToolServer
        Write-Host "CLIENT: config.json -> edariRemote $Url (token readable by $reader)"
    }
    'Check' {
        $cfg = Read-Config
        Write-Host "HOST: $env:COMPUTERNAME  APP: $AppDir"
        if ($cfg.edariRemote) {
            $p = Invoke-NodePing
            Write-Host "CLIENT_PING: exit=$($p.code) $($p.text)"
        }
        if ($cfg.edariRemoteServe) {
            $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Write-Host ("SERVER_TASK: " + $(if ($t) { $t.State } else { 'missing' }))
            Write-Host ("SERVER_LISTEN: " + $(if (Test-Listening ([int]$cfg.edariRemoteServe.port)) { 'yes (TLS)' } else { 'no' }))
        }
        if (-not $cfg.edariRemote -and -not $cfg.edariRemoteServe) { Write-Host 'NOT_CONFIGURED' }
    }
    'Rollback' {
        if (-not (Test-Admin)) { throw 'run as Administrator' }
        $bak = Get-ChildItem -LiteralPath $AppDir -Filter 'config.json.bak-edari-remote-*' | Sort-Object Name | Select-Object -Last 1
        if ($bak) { Copy-Item -LiteralPath $bak.FullName -Destination $CfgFile -Force; Write-Host "RESTORED: $($bak.Name)" } else { Write-Host 'NO_BACKUP: config.json unchanged' }
        if ($env:COMPUTERNAME -eq 'OZK2026') {
            Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue | ForEach-Object { Stop-ScheduledTask -TaskName $TaskName; Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false }
            Get-NetFirewallRule -DisplayName $RuleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
            Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -match 'serve-edari-remote' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
            Write-Host 'SERVER: task, firewall rule and listener removed'
        } else { Stop-ToolServer }
    }
}
