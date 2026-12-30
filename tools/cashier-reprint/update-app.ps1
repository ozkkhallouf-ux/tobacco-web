#Requires -Version 5.1
# ============================================================
# update-app.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Updates an installed cashier reprint tool that reads Edari through the OZK2026 listener (config edari.remoteUrl):
# the app scripts, and the node files listed in edari-worker-files.json. Prints nothing and restarts nothing by default.
#   powershell -ExecutionPolicy Bypass -File update-app.ps1 -DryRun         plan only
#   powershell -ExecutionPolicy Bypass -File update-app.ps1 -RestartAgent   update, then restart the resident agent
#   powershell -ExecutionPolicy Bypass -File update-app.ps1 -Rollback app-20261231-100000
# Every replaced file is backed up first, every copy is verified by SHA256, and any failure restores the backup.
# config.json: only edari.alias is removed (the year comes from fiscal-years.json). Secrets, logs and requests are not touched.
# ============================================================
[CmdletBinding()]
param(
    [string]$Root = (Join-Path $env:ProgramData 'OZK\CashierReprint'),
    [string]$SourceRoot = '',
    [switch]$DryRun,
    [switch]$RestartAgent,
    [string]$Rollback = '',
    [string]$AgentTask = 'OZK Cashier Reprint Agent'
)
$ErrorActionPreference = 'Stop'
if (-not $SourceRoot) { $SourceRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot) }
$app = Join-Path $Root 'app'
$cfgPath = Join-Path $Root 'config.json'
$utf8 = New-Object Text.UTF8Encoding($false)

function Get-Sha([string]$Path) { (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash }
function Copy-Checked([string]$From, [string]$To) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $To) | Out-Null
    Copy-Item -Force -LiteralPath $From -Destination $To
    if ((Get-Sha $From) -ne (Get-Sha $To)) { throw "copy check failed: $To" }
}
function Assert-AgentIdle {
    $busy = @(foreach ($d in 'inbox', 'processing') { Get-ChildItem -LiteralPath ([IO.Path]::Combine($Root, 'agent', $d)) -Filter *.json -File -ErrorAction SilentlyContinue })
    if ($busy.Count) { throw "the agent has $($busy.Count) print request(s) in progress; try again in a minute. Nothing changed." }
}
# manifest: [{ target, backup }]. An empty backup means the update created the file.
function Restore-Backup([string]$Dir) {
    foreach ($e in @(Get-Content -LiteralPath (Join-Path $Dir 'manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json | ForEach-Object { $_ })) {
        if ($e.backup) { Copy-Checked (Join-Path $Dir $e.backup) $e.target } elseif (Test-Path -LiteralPath $e.target) { Remove-Item -LiteralPath $e.target -Force }
    }
}
function Restart-Agent {
    Assert-AgentIdle
    Stop-ScheduledTask -TaskName $AgentTask
    Start-Sleep -Seconds 2
    Start-ScheduledTask -TaskName $AgentTask
    Start-Sleep -Seconds 5
    'AGENT: ' + (Get-ScheduledTask -TaskName $AgentTask).State
}

Assert-AgentIdle
if ($Rollback) {
    if ($Rollback -notmatch '^app-\d{8}-\d{6}$') { throw 'rollback name must look like app-20261231-100000' }
    Restore-Backup ([IO.Path]::Combine($Root, 'backup', $Rollback))
    "ROLLBACK_OK: $Rollback"
    if ($RestartAgent) { Restart-Agent }
    return
}

$cfg = [IO.File]::ReadAllText($cfgPath).TrimStart([char]0xFEFF) | ConvertFrom-Json
if (-not $cfg.edari -or -not $cfg.edari.remoteUrl) { throw 'config.json has no edari.remoteUrl: this script updates the accountant device only. Nothing changed.' }
$tail = [IO.Path]::Combine('accounting-provider', 'workers', 'edari-reprint-remote.js')
$worker = [string]$cfg.edari.workerScript
if (-not $worker.EndsWith($tail) -or -not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw "unexpected edari.workerScript: $worker. Nothing changed." }
$workerRoot = $worker.Substring(0, $worker.Length - $tail.Length)

$plan = @()
foreach ($n in 'cashier-reprint-lib.ps1', 'cashier-reprint-edari.ps1', 'cashier-reprint.ps1', 'cashier-reprint-ui.ps1') {
    $plan += [pscustomobject]@{ from = [IO.Path]::Combine($SourceRoot, 'tools', 'cashier-reprint', $n); to = Join-Path $app $n }
}
foreach ($rel in (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'edari-worker-files.json') -Raw -Encoding UTF8 | ConvertFrom-Json).files) {
    $native = $rel.Replace('/', [string][IO.Path]::DirectorySeparatorChar)
    $plan += [pscustomobject]@{ from = Join-Path $SourceRoot $native; to = Join-Path $workerRoot $native }
}
$missing = @($plan | Where-Object { -not (Test-Path -LiteralPath $_.from -PathType Leaf) })
if ($missing.Count) { throw "source file missing: $($missing[0].from). Nothing changed." }
$todo = @($plan | Where-Object { -not (Test-Path -LiteralPath $_.to -PathType Leaf) -or (Get-Sha $_.from) -ne (Get-Sha $_.to) })
$dropAlias = $null -ne $cfg.edari.PSObject.Properties['alias']
foreach ($p in $todo) { 'PLAN: ' + $p.to }
if ($dropAlias) { 'PLAN: config.json without edari.alias' }
"PLAN_SUMMARY: change=$($todo.Count) same=$($plan.Count - $todo.Count)"
if ($DryRun) { return }

if ($todo.Count -or $dropAlias) {
    $name = 'app-' + (Get-Date).ToString('yyyyMMdd-HHmmss')
    $bak = [IO.Path]::Combine($Root, 'backup', $name)
    New-Item -ItemType Directory -Path $bak | Out-Null
    $manifest = @(); $i = 0
    foreach ($t in @($todo | ForEach-Object { $_.to }) + @($cfgPath)) {
        $b = ''
        if (Test-Path -LiteralPath $t -PathType Leaf) { $i++; $b = "$i.bak"; Copy-Checked $t (Join-Path $bak $b) }
        $manifest += [pscustomobject]@{ target = $t; backup = $b }
    }
    [IO.File]::WriteAllText((Join-Path $bak 'manifest.json'), (ConvertTo-Json -InputObject $manifest), $utf8)
    try {
        foreach ($p in $todo) { Copy-Checked $p.from $p.to }
        if ($dropAlias) {
            $cfg.edari.PSObject.Properties.Remove('alias')
            [IO.File]::WriteAllText($cfgPath, (ConvertTo-Json -InputObject $cfg -Depth 32), $utf8)
        }
    } catch {
        Restore-Backup $bak
        throw "update failed and the backup was restored: $($_.Exception.Message)"
    }
    "UPDATE_OK: changed=$($todo.Count) backup=$name"
}
if ($RestartAgent) { Restart-Agent } else { 'AGENT: not restarted, it keeps the old code until its task restarts' }
