# OZK manual A4 print - Edari read through OZK2026 for a PC without the Edari server (accountant PC OZKUSER).
# Owner decision 2026-12-10: the only Edari reader stays on OZK2026 (edari-snapshot.ps1 on 127.0.0.1, SELECT only).
# This script only edits the tool's config.json (backup first), a token file, one firewall rule and one task.
# It never touches Edari, Ameen, the 80mm cashier, the autoprint worker, or any other task.
#
#   OZK2026 (admin):  .\edari-remote-setup.ps1 -Role Server [-AllowFrom 192.168.1.0/24,100.127.19.47] [-Port 47617]
#                     token is generated once and copied to the clipboard (paste it on OZKUSER).
#   OZKUSER (admin):  .\edari-remote-setup.ps1 -Role Client [-Url http://192.168.1.200:47617]   (asks for the token)
#   Check only:       .\edari-remote-setup.ps1 -Role Check
#   Rollback:         .\edari-remote-setup.ps1 -Role Rollback   (restores the last config backup; Server: removes rule + task)
#   Task runner:      -Role Run (used by the scheduled task on OZK2026 only)
[CmdletBinding()]
param(
    [ValidateSet('Server', 'Client', 'Check', 'Rollback', 'Run')]
    [Parameter(Mandatory)][string]$Role,
    [string[]]$AllowFrom = @('192.168.1.0/24', '100.127.19.47'),
    [int]$Port = 47617,
    [string]$Url = 'http://192.168.1.200:47617'
)
$ErrorActionPreference = 'Stop'
$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CfgFile = Join-Path $AppDir 'config.json'
$DataRoot = Join-Path $env:ProgramData 'OZK\ManualA4Print'
$TokenFile = Join-Path $DataRoot 'edari-remote.token'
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
# Token file: Administrators + SYSTEM full, the tool user read. No inheritance.
function Write-TokenFile([string]$token, [string]$readerUser) {
    New-Item -ItemType Directory -Force -Path $DataRoot | Out-Null
    [IO.File]::WriteAllText($TokenFile, $token, (New-Object Text.UTF8Encoding($false)))
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($id in @('BUILTIN\Administrators', 'NT AUTHORITY\SYSTEM')) {
        $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($id, 'FullControl', 'Allow')))
    }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($readerUser, 'Read', 'Allow')))
    Set-Acl -LiteralPath $TokenFile -AclObject $acl
}
function Test-TokenText([string]$t) { return ($t -match '^[A-Za-z0-9_-]{32,256}$') }
function Invoke-Ping([string]$base, [string]$token) {
    try {
        $r = Invoke-WebRequest -Uri ($base.TrimEnd('/') + '/edari/ping') -Headers @{ Authorization = "Bearer $token" } -UseBasicParsing -TimeoutSec 10
        return @{ status = [int]$r.StatusCode; body = ($r.Content | ConvertFrom-Json) }
    } catch {
        $code = 0
        if ($_.Exception.Response) { $code = [int]$_.Exception.Response.StatusCode }
        return @{ status = $code; body = $null; error = $_.Exception.Message }
    }
}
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
            $bytes = New-Object byte[] 36
            [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
            $token = [Convert]::ToBase64String($bytes).Replace('+', '-').Replace('/', '_').TrimEnd('=')
            Write-TokenFile $token $user
            Write-Host 'TOKEN: new'
        }
        $cfg = Read-Config
        Set-Prop $cfg 'edariRemoteServe' ([pscustomobject]@{ bind = '0.0.0.0'; port = $Port; tokenFile = $TokenFile; allowFrom = @($AllowFrom) })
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
        # From 127.0.0.1 the listener must answer 403 (address not allowed): proves it listens and filters.
        $r = Invoke-Ping "http://127.0.0.1:$Port" $token
        Write-Host ("LISTENER: " + $(if ($r.status -eq 403) { 'OK (local address refused as expected)' } else { "UNEXPECTED status=$($r.status) $($r.error)" }))
        Set-Clipboard -Value $token
        Write-Host 'NEXT: the token is on the clipboard. On OZKUSER (admin): .\edari-remote-setup.ps1 -Role Client, then paste it.'
    }
    'Client' {
        if (-not (Test-Admin)) { throw 'run as Administrator' }
        if ($env:COMPUTERNAME -eq 'OZK2026') { throw 'Client role is for the accountant PC, not OZK2026' }
        $sec = Read-Host -AsSecureString 'Paste the token from OZK2026'
        $token = [Runtime.InteropServices.Marshal]::PtrToStringBSTR([Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)).Trim()
        if (-not (Test-TokenText $token)) { throw 'token format is invalid' }
        $r = Invoke-Ping $Url $token
        if ($r.status -ne 200) { throw "OZK2026 did not accept this PC (status=$($r.status) $($r.error)). Nothing was changed." }
        Write-Host "PING: OK source=$($r.body.source) cutoverAt=$($r.body.cutoverAt)"
        $reader = (Get-CimInstance Win32_ComputerSystem).UserName
        if (-not $reader) { $reader = 'BUILTIN\Users' }
        Write-TokenFile $token $reader
        $cfg = Read-Config
        Set-Prop $cfg 'edariRemote' ([pscustomobject]@{ url = $Url; tokenFile = $TokenFile })
        Save-Config $cfg
        Stop-ToolServer
        Write-Host "CLIENT: config.json -> edariRemote $Url (token readable by $reader)"
    }
    'Check' {
        $cfg = Read-Config
        Write-Host "HOST: $env:COMPUTERNAME  APP: $AppDir"
        if ($cfg.edariRemote) {
            $token = (Get-Content -Raw $cfg.edariRemote.tokenFile).Trim()
            $r = Invoke-Ping $cfg.edariRemote.url $token
            Write-Host "CLIENT_PING: status=$($r.status) source=$($r.body.source) $($r.error)"
        }
        if ($cfg.edariRemoteServe) {
            $t = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Write-Host ("SERVER_TASK: " + $(if ($t) { $t.State } else { 'missing' }))
            $l = Get-NetTCPConnection -LocalPort ([int]$cfg.edariRemoteServe.port) -State Listen -ErrorAction SilentlyContinue
            Write-Host ("SERVER_LISTEN: " + $(if ($l) { 'yes' } else { 'no' }))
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
