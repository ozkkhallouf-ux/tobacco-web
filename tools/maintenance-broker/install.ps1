#Requires -Version 5.1
# ============================================================
# install.ps1 - ONE-TIME setup of the OZK Maintenance Broker. Run by the OWNER,
# in an elevated Windows PowerShell 5.1, on the target machine. Never run by an agent.
#
#   # preview only (default): prints the plan, changes nothing
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -ExpectedHost OZK2026 -Requester LOQ
#   # apply
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -ExpectedHost OZK2026 -Requester LOQ -Apply
#   # after install, as LOQ (NOT elevated): prove the requester cannot change anything
#   powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\OZK-TOBACCO\Maintenance\probe-requester-access.ps1
#   # stop the mechanism (keeps every file and the audit log; nothing is deleted)
#   powershell -NoProfile -ExecutionPolicy Bypass -File install.ps1 -ExpectedHost OZK2026 -Disable -Apply
#
# What -Apply does:
#   1. C:\ProgramData\OZK-TOBACCO\Maintenance (protected ACL: SYSTEM + Administrators
#      full control, Users read/execute). Copies broker.ps1, actions\*.ps1, catalog.json.
#      An existing catalog.json is kept unless -ReplaceCatalog.
#   2. pins.json = SHA256 of every installed action file named by the catalogue.
#   3. inbox\  : the requester account may CREATE and write new files only
#                (no read of other requests, no delete, no rename, no ACL change).
#      results\: Users read. done\: SYSTEM/Administrators only.
#   4. Scheduled task "OZK Maintenance Broker": SYSTEM, RunLevel Highest, every
#      minute, IgnoreNew, 2h limit, action = the INSTALLED broker.ps1 only.
# It does NOT touch UAC, Defender, firewall, accounts, passwords, SSH or any other task.
# ============================================================
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$ExpectedHost,
    [string[]]$Requester = @(),
    [string]$Root = '',
    [string]$CatalogPath = '',
    [switch]$ReplaceCatalog,
    [switch]$Disable,
    [switch]$NoTask,
    [switch]$Apply,
    # SHA256 of install-manifest.json (CRLF normalised to LF) from a TRUSTED channel: the value
    # published with the reviewed commit, never computed from this (requester-writable) checkout.
    [string]$ManifestSha256 = '',
    # allow a -CatalogPath that is not listed in the manifest (tests only); its hash is printed
    [switch]$UnlistedCatalog
)
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$TaskName = 'OZK Maintenance Broker'
if (-not $Root) { $Root = Join-Path $env:ProgramData 'OZK-TOBACCO\Maintenance' }
$src = $PSScriptRoot
if (-not $CatalogPath) { $CatalogPath = Join-Path $src ('catalog.' + $ExpectedHost.ToLowerInvariant() + '.json') }

if ($env:COMPUTERNAME -ne $ExpectedHost) { throw ('host is ' + $env:COMPUTERNAME + ', expected ' + $ExpectedHost) }
$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'run from an elevated (Administrator) PowerShell' }

function Get-NormalizedSha256([string]$Path) {
    $bytes = [IO.File]::ReadAllBytes($Path)
    $ms = New-Object IO.MemoryStream
    for ($i = 0; $i -lt $bytes.Length; $i++) {
        if ($bytes[$i] -eq 13 -and ($i + 1) -lt $bytes.Length -and $bytes[$i + 1] -eq 10) { continue }
        $ms.WriteByte($bytes[$i])
    }
    $sha = [Security.Cryptography.SHA256]::Create()
    $hex = -join ($sha.ComputeHash($ms.ToArray()) | ForEach-Object { $_.ToString('x2') })
    $ms.Dispose(); $sha.Dispose()
    return $hex
}
function Step([string]$Text) { if ($Apply) { Write-Host ('APPLY  ' + $Text) } else { Write-Host ('PLAN   ' + $Text) } }

if ($Disable) {
    Step ('disable scheduled task "' + $TaskName + '" and create paused.flag (no file is deleted)')
    if ($Apply) {
        if (Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue) { Disable-ScheduledTask -TaskName $TaskName | Out-Null }
        if (Test-Path -LiteralPath $Root) { [IO.File]::WriteAllText((Join-Path $Root 'paused.flag'), (Get-Date).ToUniversalTime().ToString('o')) }
    }
    return
}

if (-not (Test-Path -LiteralPath $CatalogPath)) { throw ('catalogue not found: ' + $CatalogPath) }
$catalog = Get-Content -LiteralPath $CatalogPath -Raw | ConvertFrom-Json
if ([string]$catalog.expectedHost -ne $ExpectedHost) { throw 'catalogue expectedHost does not match -ExpectedHost' }
if ($Requester.Count -eq 0) { throw 'name at least one -Requester account (for example LOQ)' }
foreach ($r in $Requester) { [void](New-Object Security.Principal.NTAccount($r)).Translate([Security.Principal.SecurityIdentifier]) }

$manifestPath = Join-Path $src 'install-manifest.json'
if (-not (Test-Path -LiteralPath $manifestPath)) { throw ('install-manifest.json not found next to install.ps1') }
$manifestHash = Get-NormalizedSha256 $manifestPath
$manifest = Get-Content -LiteralPath $manifestPath -Raw | ConvertFrom-Json
Write-Host ('manifest sha256 (LF-normalised) = ' + $manifestHash)
$catalogLeaf = Split-Path -Leaf $CatalogPath
$catalogListed = $null -ne $manifest.files.PSObject.Properties[$catalogLeaf]
foreach ($f in $manifest.files.PSObject.Properties) {
    $local = Join-Path $src ($f.Name -replace '/', '\')
    $state = 'MISSING'
    if (Test-Path -LiteralPath $local) { if ((Get-NormalizedSha256 $local) -eq [string]$f.Value) { $state = 'ok' } else { $state = 'DIFFERS' } }
    Write-Host ('  source ' + $f.Name + ': ' + $state)
}
if ($Apply) {
    if ($ManifestSha256 -notmatch '^[0-9a-fA-F]{64}$') { throw 'pass -ManifestSha256 <64 hex> taken from the reviewed commit (not from this checkout)' }
    if ($manifestHash -ne $ManifestSha256.ToLowerInvariant()) { throw ('install-manifest.json does not match -ManifestSha256: the checkout differs from the reviewed commit') }
    if (-not $catalogListed -and -not $UnlistedCatalog) { throw ('catalogue ' + $catalogLeaf + ' is not in the manifest') }
}

$dirs = @('inbox', 'done', 'results', 'actions')
Step ('create ' + $Root + ' and ' + ($dirs -join ', '))
Step 'copy broker.ps1, submit-request.ps1 and actions\*.ps1; write pins.json'
Step ('catalog.json from ' + $CatalogPath + $(if ((Test-Path (Join-Path $Root 'catalog.json')) -and -not $ReplaceCatalog) { ' (existing kept)' } else { '' }))
Step ('ACL: protected root (SYSTEM/Administrators full, Users read); inbox create-only for ' + ($Requester -join ', '))
Step ('register "' + $TaskName + '" as SYSTEM / Highest / every minute')
if (-not $Apply) { Write-Host 'preview only. Re-run with -Apply to install.'; return }

foreach ($d in @($Root) + ($dirs | ForEach-Object { Join-Path $Root $_ })) { if (-not (Test-Path -LiteralPath $d)) { New-Item -ItemType Directory -Path $d | Out-Null } }

$sysSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-18')
$admSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-544')
$usrSid = New-Object Security.Principal.SecurityIdentifier('S-1-5-32-545')
$ownerRights = New-Object Security.Principal.SecurityIdentifier('S-1-3-4')
$inh = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$none = [Security.AccessControl.PropagationFlags]::None
function New-Rule($Sid, $Rights, $Inherit = $inh, $Prop = $none) {
    return New-Object Security.AccessControl.FileSystemAccessRule($Sid, [Security.AccessControl.FileSystemRights]$Rights, $Inherit, $Prop, 'Allow')
}
function Set-ProtectedAcl([string]$Path, $Rules) {
    $acl = New-Object Security.AccessControl.DirectorySecurity
    $acl.SetAccessRuleProtection($true, $false)
    $acl.SetOwner($admSid)
    foreach ($r in $Rules) { $acl.AddAccessRule($r) }
    Set-Acl -LiteralPath $Path -AclObject $acl
}
$base = @((New-Rule $sysSid 'FullControl'), (New-Rule $admSid 'FullControl'))
Set-ProtectedAcl $Root ($base + @(New-Rule $usrSid 'ReadAndExecute'))
Set-ProtectedAcl (Join-Path $Root 'actions') ($base + @(New-Rule $usrSid 'ReadAndExecute'))
Set-ProtectedAcl (Join-Path $Root 'results') ($base + @(New-Rule $usrSid 'ReadAndExecute'))
Set-ProtectedAcl (Join-Path $Root 'done') $base
# OWNER RIGHTS strips the implicit WRITE_DAC/READ_CONTROL a file creator would otherwise keep.
$inboxRules = $base + @(New-Rule $ownerRights 'ReadPermissions, Synchronize')
foreach ($r in $Requester) {
    $sid = (New-Object Security.Principal.NTAccount($r)).Translate([Security.Principal.SecurityIdentifier])
    # folder: add files only (no listing, no subfolders, no delete); files: write, never read back or delete
    $inboxRules += New-Rule $sid 'CreateFiles, ReadAttributes, ReadPermissions, Traverse, Synchronize' ([Security.AccessControl.InheritanceFlags]::None) $none
    $inboxRules += New-Rule $sid 'WriteData, AppendData, WriteAttributes, WriteExtendedAttributes, ReadAttributes, ReadPermissions, Synchronize' ([Security.AccessControl.InheritanceFlags]::ObjectInherit) ([Security.AccessControl.PropagationFlags]::InheritOnly)
}
Set-ProtectedAcl (Join-Path $Root 'inbox') $inboxRules

Copy-Item -LiteralPath (Join-Path $src 'broker.ps1') -Destination (Join-Path $Root 'broker.ps1') -Force
Copy-Item -LiteralPath (Join-Path $src 'submit-request.ps1') -Destination (Join-Path $Root 'submit-request.ps1') -Force
Copy-Item -LiteralPath (Join-Path $src 'probe-requester-access.ps1') -Destination (Join-Path $Root 'probe-requester-access.ps1') -Force
Get-ChildItem -LiteralPath (Join-Path $src 'actions') -Filter '*.ps1' | ForEach-Object { Copy-Item -LiteralPath $_.FullName -Destination (Join-Path (Join-Path $Root 'actions') $_.Name) -Force }
$installedCatalog = Join-Path $Root 'catalog.json'
$catalogWasThere = Test-Path -LiteralPath $installedCatalog
if ($ReplaceCatalog -or -not (Test-Path -LiteralPath $installedCatalog)) { Copy-Item -LiteralPath $CatalogPath -Destination $installedCatalog -Force }
$catalog = Get-Content -LiteralPath $installedCatalog -Raw | ConvertFrom-Json

# Verify the INSTALLED copies (protected folder) against the manifest: a file changed in the
# checkout before or during the copy is caught here, before any task can run it.
$bad = New-Object System.Collections.ArrayList
foreach ($f in $manifest.files.PSObject.Properties) {
    if ($f.Name -like 'catalog.*.json') { continue }
    $installed = Join-Path $Root ($f.Name -replace '/', '\')
    if (-not (Test-Path -LiteralPath $installed) -or (Get-NormalizedSha256 $installed) -ne [string]$f.Value) { [void]$bad.Add($f.Name) }
}
foreach ($a in @(Get-ChildItem -LiteralPath (Join-Path $Root 'actions') -Filter '*.ps1')) {
    if ($null -eq $manifest.files.PSObject.Properties[('actions/' + $a.Name)]) { [void]$bad.Add('unlisted actions/' + $a.Name) }
}
if ($ReplaceCatalog -or -not $catalogWasThere) {
    if ($catalogListed) { if ((Get-NormalizedSha256 $installedCatalog) -ne [string]$manifest.files.$catalogLeaf) { [void]$bad.Add($catalogLeaf) } }
    else { Write-Host ('unlisted catalogue installed, sha256 (LF-normalised) = ' + (Get-NormalizedSha256 $installedCatalog)) }
}
if ($bad.Count -gt 0) {
    [IO.File]::WriteAllText((Join-Path $Root 'paused.flag'), ('manifest mismatch at install ' + (Get-Date).ToUniversalTime().ToString('o')))
    throw ('installed files do not match the manifest (broker paused, no task registered): ' + ($bad -join ', '))
}
Write-Host ('installed files match the manifest (' + @($manifest.files.PSObject.Properties).Count + ' entries)')

$pins = [ordered]@{}
foreach ($p in $catalog.actions.PSObject.Properties) {
    $file = Join-Path (Join-Path $Root 'actions') ([string]$p.Value.script)
    if (-not (Test-Path -LiteralPath $file)) { throw ('catalogue action ' + $p.Name + ' has no file ' + $file) }
    $pins[$p.Name] = (Get-FileHash -LiteralPath $file -Algorithm SHA256).Hash.ToLowerInvariant()
}
[IO.File]::WriteAllText((Join-Path $Root 'pins.json'), ([pscustomobject]@{ pinnedAt = (Get-Date).ToUniversalTime().ToString('o'); pinnedBy = $env:USERNAME; actions = [pscustomobject]$pins } | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
$pausedFlag = Join-Path $Root 'paused.flag'
if (Test-Path -LiteralPath $pausedFlag) { Write-Host ('note: ' + $pausedFlag + ' exists; the broker stays paused until the owner removes it') }

if ($NoTask) { Write-Host ('installed without scheduled task (test mode). pins: ' + (($pins.Keys) -join ', ')); return }
$ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $ps -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "' + (Join-Path $Root 'broker.ps1') + '"')
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 1) -RepetitionDuration (New-TimeSpan -Days 3650)
$taskPrincipal = New-ScheduledTaskPrincipal -UserId 'SYSTEM' -LogonType ServiceAccount -RunLevel Highest
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2) -StartWhenAvailable
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $taskPrincipal -Settings $settings -Description 'OZK closed-catalogue maintenance broker (see tools/maintenance-broker/README.md)' -Force | Out-Null
Write-Host ('installed. pins: ' + (($pins.Keys) -join ', '))
