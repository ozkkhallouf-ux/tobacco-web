#Requires -Version 5.1
# ============================================================
# run-edari-autoprint.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. One cycle of the Edari automatic print worker
# (accounting-provider/workers/edari-autoprint.js): fresh Edari snapshot ->
# sync-state diff -> new sale invoices -> A4 (wholesale) / 80mm (retail).
# Meant to run from the task registered by tools/register-edari-autoprint-task.ps1,
# through the deploy-gate launcher (run-repo-task.ps1).
#
# Safety (all must hold before any paper is printed):
#   1. The repository mapping print section is filled (owner approval after a
#      paper test). Until then the worker stops with PRINT_UNMAPPED (exit 3).
#   2. The local modes file says print_auto primary = edari with cutoverAt.
#      Otherwise the worker is idle and does not connect to Edari.
#   3. -Print is honoured only while "$StateDir\print-enabled.flag" exists AND
#      the config sets ledgerMode = enforce (the Supabase emitter ledger checks
#      the Supabase modes and blocks duplicates across machines). Otherwise the
#      cycle is a dry run: rendered files only, under $StateDir\out.
#      Rollback of automatic printing = delete that flag.
#   4. History never prints: first run = baseline only; migrated and
#      pre-cutover invoices are suppressed; changed invoices go to manual reprint.
#
# -WhatIf: print the node command line that would run and exit (no snapshot).
# Secrets: only when printing, the accounting worker identity is read from
# -EnvFile (outside the repository); values are never printed or logged.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariAutoPrint',
    [string]$ConfigFile = '',
    [string]$NodeExe = 'node.exe',
    [switch]$Print,
    [switch]$WhatIf
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-autoprint.js'
if (-not (Test-Path -LiteralPath $worker -PathType Leaf)) { throw 'edari autoprint: worker script not found' }
if ($ConfigFile -eq '') { $ConfigFile = Join-Path $StateDir 'config.json' }
if (-not (Test-Path -LiteralPath $ConfigFile -PathType Leaf)) { throw 'edari autoprint: config file missing (see tools/edari-read/edari-autoprint.config.example.json)' }

$flag = Join-Path $StateDir 'print-enabled.flag'
$doPrint = [bool]($Print -and (Test-Path -LiteralPath $flag -PathType Leaf))
$nodeArgs = @($worker, '--config', $ConfigFile, '--state-dir', $StateDir)
if ($doPrint) { $nodeArgs += '--print' }

if ($WhatIf) {
    Write-Output ('WHATIF {0} {1}' -f $NodeExe, ($nodeArgs -join ' '))
    exit 0
}

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
$logFile = Join-Path $StateDir ('worker-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
function Write-WorkerLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}

$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
if ($doPrint) {
    # Worker identity for the emitter ledger: only these three keys are taken from the file.
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { Write-WorkerLog 'FAIL env file missing'; throw 'edari autoprint: worker env file missing' }
    foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $k = $l.Substring(0, $i).Trim()
        if ($allowed -notcontains $k) { continue }
        [Environment]::SetEnvironmentVariable($k, $l.Substring($i + 1).Trim().Trim('"'), 'Process')
    }
}

# Under 5.1 a native command's stderr redirected with 2>&1 becomes a terminating NativeCommandError when
# ErrorActionPreference is Stop, and the worker writes emitter-ledger diagnostics to stderr on every claim:
# 'Continue' for the call itself, Node's exit code decides, and the identity is cleared whatever happens.
$out = @(); $code = 1
try {
    $ErrorActionPreference = 'Continue'
    $global:LASTEXITCODE = 0
    $raw = @(& $NodeExe @nodeArgs 2>&1)
    $code = $LASTEXITCODE
    # The summary is the worker's last STDOUT line; stderr records are kept out of it.
    $out = @($raw | Where-Object { -not ($_ -is [System.Management.Automation.ErrorRecord]) } | ForEach-Object { [string]$_ })
} finally {
    $ErrorActionPreference = 'Stop'
    foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
}

$summary = ($out | Select-Object -Last 1)
if ($null -eq $summary) { $summary = '' }
if ($summary.Length -gt 600) { $summary = $summary.Substring(0, 600) }
Write-WorkerLog ('cycle print={0} exit={1} {2}' -f $doPrint, $code, $summary)
Write-Output $summary
exit $code
