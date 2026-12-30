# retire-ameen-tasks.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Disables the Al-Ameen scheduled tasks on OZK2026 (owner request 2026-12-22). Run by the owner, as administrator.
#   -Mode Plan      (default) read only: what would change, and any task this list does not know.
#   -Mode Apply     exports every listed task to XML, records its state, then stops and disables it.
#   -Mode Verify    read only: fails if a retired task is enabled or running, or a kept task is not as it was.
#   -Mode Rollback  re-enables only the tasks that -Mode Apply disabled (needs -BackupDir).
#
# A task is only disabled, never deleted: Windows does not re-enable a disabled task at boot or after an update.
# If someone does enable one, its script still does nothing (tools/lib/ameen-retired.ps1).
# Never touched: the Ameen database, its backups and archive, SQL Server, the dongle service, printing, Edari tasks.
[CmdletBinding()]
param(
    [ValidateSet('Plan', 'Apply', 'Verify', 'Rollback')][string]$Mode = 'Plan',
    [string]$BackupDir = '',
    [string]$BackupRoot = '',
    [string]$ExpectedHost = 'OZK2026'
)
$ErrorActionPreference = 'Stop'

# The two monitors go first: they restart Ameen tasks and report them as stopped.
$Retire = @(
    'TOBACCO Sync Watchdog', 'TOBACCO Ameen Invoice Agent Monitor', 'TOBACCO Ameen Read Worker', 'TOBACCO Ameen Invoice Agent',
    'TOBACCO Khalil Audit Sync', 'TOBACCO Approved Prices Pull', 'TOBACCO Customer Movements Push', 'TOBACCO Customer Invoices Push',
    'TOBACCO Invoice Series Push', 'TOBACCO Item Costs Push', 'TOBACCO Item Details Push', 'TOBACCO Item Sales Push', 'TOBACCO Item Numbers Pull',
    'TOBACCO Sales Line Items Push', 'TOBACCO Expense Entries Push', 'TOBACCO Purchase Invoices Pull', 'TOBACCO Ameen Warehouse Reports',
    'TOBACCO Ameen Account Balances Push', 'TOBACCO Ameen Item Snapshot Refresh', 'TOBACCO Supplier Obligations Push',
    'TOBACCO Daily Profit Recompute 30d', 'TOBACCO Daily Profit Recompute Year', 'TOBACCO Ameen Backup Pull', 'TOBACCO Ameen Backup Monitor',
    'OZK Ameen Verified Backup', 'OZK Ameen Backup Health Monitor', 'OZK Ameen Full Backup', 'OZK-AmeenAutoPrint', 'OZK Cost Anomaly Watch',
    'OZK Bill Audit Daily', 'OZK-PriceListSync'
)
# Must keep running. 'TOBACCO Ameen Sync' has an old name but a live Edari job: it copies the Edari stock report into
# approved_price_items.stock_qty, which the price bulletin, the site and the shortage alerts read.
$Keep = @(
    'TOBACCO Ameen Sync', 'TOBACCO Edari Bulletin Stock', 'TOBACCO Edari Report Publisher', 'TOBACCO Edari Price Worker', 'TOBACCO Edari Archive', 'TOBACCO Edari AutoPrint',
    'TOBACCO Edari Control Scan', 'TOBACCO Edari Settings Guard', 'OZK Daily Summary', 'OZK Edari Remote A4', 'TOBACCO Local Web Server',
    'TOBACCO Documents Archive', 'OZK Edari Silent Shadow', 'OZK Maintenance Broker'
)
# An old task that shares its name with nothing else but may share a file with a live one is left for the owner: it is
# listed under UNLISTED and never changed here.

function Get-TaskState([string]$Name) {
    $t = Get-ScheduledTask -TaskName $Name -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($null -eq $t) { return 'Missing' }
    return [string]$t.State
}
function Test-Admin {
    return (New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}
function Write-Json([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 5), (New-Object System.Text.UTF8Encoding($false)))
}
function Read-State([string]$Dir) {
    $file = Join-Path $Dir 'state.json'
    if (-not $Dir -or -not (Test-Path -LiteralPath $file)) { throw "No state.json in -BackupDir '$Dir'." }
    return ([IO.File]::ReadAllText($file) | ConvertFrom-Json)
}
function Get-Unlisted {
    foreach ($t in @(Get-ScheduledTask)) {
        if (($Retire + $Keep) -contains $t.TaskName) { continue }
        $command = (@($t.Actions) | ForEach-Object { '{0} {1}' -f $_.Execute, $_.Arguments }) -join ' '
        if (($t.TaskName + ' ' + $command) -match '(?i)ameen|AmnDb|tobacco|\\OZK|^OZK') { '{0} [{1}]' -f $t.TaskName, $t.State }
    }
}

function Invoke-Retirement {
    if ($env:COMPUTERNAME -ne $ExpectedHost) { throw "This is '$($env:COMPUTERNAME)', not '$ExpectedHost'." }
    if ($Mode -in @('Apply', 'Rollback') -and -not (Test-Admin)) { throw 'Run PowerShell as administrator.' }

    $recordDir = $BackupDir
    if ($Mode -eq 'Plan') {
        foreach ($n in $Retire) { $s = Get-TaskState $n; Write-Host ('{0,-9} {1} [{2}]' -f $(if ($s -in @('Missing', 'Disabled')) { 'NOTHING' } else { 'DISABLE' }), $n, $s) }
        foreach ($n in $Keep) { Write-Host ('KEEP      {0} [{1}]' -f $n, (Get-TaskState $n)) }
        foreach ($u in @(Get-Unlisted)) { Write-Host ('UNLISTED  {0}' -f $u) }
        return 0
    }

    if ($Mode -eq 'Apply') {
        $root = $BackupRoot
        if (-not $root) { $root = Join-Path $env:ProgramData 'OZK-TOBACCO\AmeenRetirement' }
        $dir = Join-Path $root (Get-Date -Format 'yyyyMMdd-HHmmss')
        New-Item -ItemType Directory -Path $dir -Force | Out-Null
        $state = [ordered]@{ retired = [ordered]@{}; kept = [ordered]@{} }
        foreach ($n in $Keep) { $state.kept[$n] = Get-TaskState $n }
        foreach ($n in $Retire) {
            $state.retired[$n] = Get-TaskState $n
            if ($state.retired[$n] -eq 'Missing') { continue }
            $xml = Export-ScheduledTask -TaskName $n
            if (-not $xml) { throw "Could not export '$n'; nothing was changed." }
            [IO.File]::WriteAllText((Join-Path $dir (($n -replace '[^\w\-]', '_') + '.xml')), $xml, [Text.Encoding]::Unicode)
        }
        # The full record exists before the first change.
        Write-Json (Join-Path $dir 'state.json') $state
        Write-Host "BACKUP $dir"
        foreach ($n in $Retire) {
            if ($state.retired[$n] -in @('Missing', 'Disabled')) { continue }
            Disable-ScheduledTask -TaskName $n | Out-Null
            Stop-ScheduledTask -TaskName $n -ErrorAction SilentlyContinue
            Write-Host "DISABLED $n"
        }
        $recordDir = $dir
    }

    $saved = $null
    if ($recordDir) { $saved = Read-State $recordDir }
    if ($Mode -eq 'Rollback') {
        if ($null -eq $saved) { throw '-Mode Rollback needs -BackupDir.' }
        $bad = 0
        foreach ($p in $saved.retired.PSObject.Properties) {
            if ($p.Value -in @('Missing', 'Disabled')) { continue }
            Enable-ScheduledTask -TaskName $p.Name | Out-Null
            if ((Get-TaskState $p.Name) -eq 'Disabled') { $bad++; Write-Host "FAIL still disabled: $($p.Name)" } else { Write-Host "ENABLED $($p.Name)" }
        }
        return [int]($bad -gt 0)
    }

    $problems = @()
    foreach ($n in $Retire) { $s = Get-TaskState $n; if ($s -notin @('Missing', 'Disabled')) { $problems += "$n is $s" } }
    foreach ($n in $Keep) {
        $s = Get-TaskState $n
        if ($saved) { $was = [string]$saved.kept.$n; if (($was -in @('Missing', 'Disabled')) -ne ($s -in @('Missing', 'Disabled'))) { $problems += "$n was $was, now $s" } }
        elseif ($s -in @('Missing', 'Disabled')) { Write-Host "NOTE $n is $s" }
    }
    foreach ($p in $problems) { Write-Host "FAIL $p" }
    if ($problems.Count) { return 1 }
    Write-Host 'VERIFY_OK: every Ameen task is disabled and every kept task is as it was.'
    return 0
}

if ($MyInvocation.InvocationName -ne '.') { exit (Invoke-Retirement) }
