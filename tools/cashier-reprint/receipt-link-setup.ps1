#Requires -Version 5.1
# Persistent receipt link OZKUSER -> OZK2026 (ASCII only, PS 5.1). Owner approval needed on each device.
# Protocol: receipt-link.js. Off until this script runs on both devices.
#
#   OZK2026 (admin):  .\receipt-link-setup.ps1 -Role Server      certificate + token once, one firewall rule (the accountant
#                     PC only), config.json receipt.link + fastPath (backup first); pairing code on the clipboard.
#   OZKUSER (admin):  .\receipt-link-setup.ps1 -Role Client      asks for the pairing code, writes link.json.
#   Either device:    -Role Rollback     OZK2026: restores the config backup, removes the rule. OZKUSER: removes link.json.
#
# Nothing is restarted: the watcher (OZK2026) and the print agent (OZKUSER) read the setting at their next start.
# With only one side done, or the link down, receipts go through ssh exactly as before. Nothing else is touched: not the A4
# listener (47617), its certificate or token, not Edari, not ssh, not the printers.
[CmdletBinding()]
param(
    [ValidateSet('Server', 'Client', 'Rollback')][Parameter(Mandatory)][string]$Role,
    [string]$ServerAddress = '100.111.113.223',
    [string]$ClientAddress = '100.127.19.47',
    [int]$Port = 47621,
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariAutoPrint',
    [string]$CashierRoot = 'C:\ProgramData\OZK\CashierReprint'
)
$ErrorActionPreference = 'Stop'
$server = 'OZK2026'; $client = 'OZKUSER'
$rule = 'OZK Receipt Link'
$dir = Join-Path $StateDir 'link'
$pfx = Join-Path $dir 'link.pfx'; $pass = Join-Path $dir 'link.pfxpass'; $tokenFile = Join-Path $dir 'link.token'; $last = Join-Path $dir 'config-backup.txt'
$cfgFile = Join-Path $StateDir 'config.json'
$linkFile = Join-Path $CashierRoot 'link.json'
$utf8 = New-Object Text.UTF8Encoding($false)

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'run as Administrator' }
$want = @{ Server = @($server); Client = @($client); Rollback = @($server, $client) }[$Role]
if ($want -notcontains $env:COMPUTERNAME) { throw "-Role $Role is for $($want -join ' or '), this is $env:COMPUTERNAME. Nothing changed." }

function New-RandomText([int]$Bytes) {
    $b = New-Object byte[] $Bytes
    [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b)
    return [Convert]::ToBase64String($b).Replace('+', '-').Replace('/', '_').TrimEnd('=')
}
# Administrators + SYSTEM full, one account read, nothing inherited. The protected empty file exists before its content does.
function Protect-File([string]$File, [string]$Reader) {
    if (-not (Test-Path -LiteralPath $File)) { [IO.File]::WriteAllText($File, '') }
    $acl = New-Object Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in 'S-1-5-32-544', 'S-1-5-18') { $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule((New-Object Security.Principal.SecurityIdentifier($sid)), 'FullControl', 'Allow'))) }
    $acl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule($Reader, 'Read', 'Allow')))
    Set-Acl -LiteralPath $File -AclObject $acl
}
function Get-TaskAccount([string]$Name) {
    $u = [string](Get-ScheduledTask -TaskName $Name).Principal.UserId
    if (-not $u) { throw "task account not found: $Name" }
    return $u
}
function Set-Prop($Object, [string]$Name, $Value) { $Object | Add-Member -NotePropertyName $Name -NotePropertyValue $Value -Force }

if ($Role -eq 'Server') {
    $cfg = [IO.File]::ReadAllText($cfgFile) | ConvertFrom-Json
    if ([string]$cfg.receipt.dispatch -ne 'remote' -or -not $cfg.residentWorker) { throw 'config.json: receipt.dispatch=remote and residentWorker=true are required. Nothing changed.' }
    $busy = @(Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue)
    if ($busy.Count -and -not ($cfg.receipt.PSObject.Properties.Name -contains 'link')) { throw "TCP $Port is used by pid $($busy[0].OwningProcess). Nothing changed." }
    $reader = Get-TaskAccount 'TOBACCO Edari AutoPrint'
    New-Item -ItemType Directory -Force -Path $dir | Out-Null
    if (-not ((Test-Path -LiteralPath $pfx) -and (Test-Path -LiteralPath $pass) -and (Test-Path -LiteralPath $tokenFile))) {
        foreach ($f in $pfx, $pass, $tokenFile) { Protect-File $f $reader }
        $cert = New-SelfSignedCertificate -Subject 'CN=OZK2026 Receipt Link' -DnsName $server -KeyAlgorithm RSA -KeyLength 2048 -HashAlgorithm SHA256 `
            -NotAfter (Get-Date).AddYears(5) -CertStoreLocation 'Cert:\CurrentUser\My' -KeyExportPolicy Exportable
        try {
            $secret = New-RandomText 24
            $sec = New-Object Security.SecureString
            foreach ($ch in $secret.ToCharArray()) { $sec.AppendChar($ch) }
            [IO.File]::WriteAllBytes($pfx, $cert.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx, $sec))
            [IO.File]::WriteAllText($pass, $secret, $utf8)
            [IO.File]::WriteAllText($tokenFile, (New-RandomText 36), $utf8)
        } finally { Remove-Item -LiteralPath ('Cert:\CurrentUser\My\' + $cert.Thumbprint) -DeleteKey -ErrorAction SilentlyContinue }
        'SECRETS: new certificate (5 years) and token'
    } else { 'SECRETS: kept' }
    $x = New-Object Security.Cryptography.X509Certificates.X509Certificate2($pfx, [IO.File]::ReadAllText($pass))
    $sha = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($x.RawData)).Replace('-', '')
    $x.Dispose()
    Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $rule -Direction Inbound -Protocol TCP -LocalPort $Port -RemoteAddress $ClientAddress -Action Allow -Profile Any | Out-Null
    "FIREWALL: inbound TCP $Port from $ClientAddress only"
    $bak = "$cfgFile.bak-link-" + (Get-Date -Format 'yyyyMMddTHHmmss')
    Copy-Item -LiteralPath $cfgFile -Destination $bak
    if (-not (Test-Path -LiteralPath $last)) { [IO.File]::WriteAllText($last, $bak, $utf8) }   # rollback = the config before the first run
    Set-Prop $cfg.receipt 'link' ([pscustomobject]@{ enabled = $true; bind = '0.0.0.0'; port = $Port; clientHost = $client; allowFrom = @($ClientAddress); pfxFile = $pfx; pfxPassFile = $pass; tokenFile = $tokenFile })
    Set-Prop $cfg 'fastPath' $true
    [IO.File]::WriteAllText($cfgFile, ($cfg | ConvertTo-Json -Depth 12), $utf8)
    "CONFIG: receipt.link + fastPath (backup $bak)"
    $pair = @{ v = 1; host = $ServerAddress; port = $Port; certSha256 = $sha; token = [IO.File]::ReadAllText($tokenFile) } | ConvertTo-Json -Compress
    Set-Clipboard -Value ([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($pair)))
    'NEXT: pairing code is on the clipboard (secret). OZKUSER: -Role Client. Then restart the watcher task here.'
    return
}
if ($Role -eq 'Client') {
    $code = Read-Host -AsSecureString 'Paste the pairing code from OZK2026'
    try { $pair = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String((New-Object Net.NetworkCredential('', $code)).Password.Trim())) | ConvertFrom-Json } catch { throw 'pairing code is invalid. Nothing changed.' }
    if ($pair.v -ne 1 -or [string]$pair.certSha256 -notmatch '^[0-9A-Fa-f]{64}$' -or [string]$pair.token -notmatch '^[A-Za-z0-9_-]{32,256}$' -or [string]$pair.host -notmatch '^[A-Za-z0-9.-]+$') { throw 'pairing code is invalid. Nothing changed.' }
    if (-not (Test-Path -LiteralPath (Join-Path $CashierRoot 'app\cashier-receipt-link.ps1'))) { throw 'update the cashier tool first (update-app.ps1). Nothing changed.' }
    Protect-File $linkFile (Get-TaskAccount 'OZK Cashier Reprint Agent')
    [IO.File]::WriteAllText($linkFile, ([pscustomobject]@{ host = [string]$pair.host; port = [int]$pair.port; certSha256 = [string]$pair.certSha256; token = [string]$pair.token } | ConvertTo-Json), $utf8)
    "LINK: $linkFile"
    'NEXT: restart the task "OZK Cashier Reprint Agent" when nothing is printing.'
    return
}
if ($env:COMPUTERNAME -eq $client) {
    if (Test-Path -LiteralPath $linkFile) { Remove-Item -LiteralPath $linkFile; "REMOVED: $linkFile" } else { 'link.json absent' }
    'NEXT: restart the task "OZK Cashier Reprint Agent" when nothing is printing.'
    return
}
if (Test-Path -LiteralPath $last) {
    $bak = [IO.File]::ReadAllText($last)
    if (-not (Test-Path -LiteralPath $bak -PathType Leaf)) { throw "backup missing: $bak. Nothing changed." }
    Copy-Item -LiteralPath $bak -Destination $cfgFile -Force
    Remove-Item -LiteralPath $last
    "CONFIG_RESTORED: $bak"
}
Get-NetFirewallRule -DisplayName $rule -ErrorAction SilentlyContinue | Remove-NetFirewallRule
'FIREWALL: rule removed. NEXT: restart the watcher task.'
