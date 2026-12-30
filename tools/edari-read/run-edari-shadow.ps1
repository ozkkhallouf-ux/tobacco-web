#Requires -Version 5.1
# ============================================================
# run-edari-shadow.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED, NOT SCHEDULED. One cycle of the official parallel monitoring
# (shadow) for the read domains items_prices_read, stock and receivables:
#
#   1. Edari: one read-only snapshot (edari-snapshot.ps1 -Profile balances)
#      into "$StateDir\snapshots" (the newest $KeepSnapshots are kept).
#   2. Ameen: read-only extraction straight from AmnDb002 into
#      "$StateDir\ameen-read.json" (schema ozk.ameen-shadow-read.v1):
#        - SQL files tools\edari-read\ameen-queries\*.sql, each checked by
#          Assert-AmeenReadOnlySql (tools\ameen-invoice-events-lib.ps1)
#          before it is sent; ApplicationIntent=ReadOnly; LOCK_TIMEOUT;
#        - connection string ONLY from -AmeenEnvFile (strict, no fallback
#          to process/user environment variables), key
#          AMEEN_SQL_CONNECTION_STRING;
#        - SQL login guard (same probe as the invoice agent): the connected
#          login must be -ExpectedSqlLogin and hold no write or admin right;
#        - database must be -ExpectedDatabase.
#      Ids are Ameen GUIDs (mt000 / st000 / cu000), lower case, as in the
#      signed identity map. Stock is split per item and store.
#   3. node accounting-provider/workers/edari-shadow-run.js (compares, writes
#      "$StateDir\last-report.json") and, only when a domain is in the shadow
#      role (local modes file + verified Edari read access) records the run
#      with the accounting worker (accounting_shadow_record_run +
#      accounting_provider_report_status). Otherwise it is a dry run with no
#      sign-in and no network call.
#
# -ResolveSwitchRequestIds 12,13,14: pass the request ids printed by
# supabase/proposed/shadow-start-read-domains.sql; the worker asks the
# database to resolve them (the database decides from its own evidence).
#
# Nothing is written to Ameen, to Edari, or to any site table.
# Secrets: the worker identity is read from -EnvFile (outside the repo, NTFS
# restricted), only three keys, into this process environment; the Ameen
# connection string stays in this process. Neither is printed or logged.
# ============================================================
[CmdletBinding()]
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$AmeenEnvFile = '',
    [string]$ExpectedSqlLogin = 'tobacco_sync_reader',
    [string]$ExpectedDatabase = 'AmnDb002',
    [string]$Alias = '',
    [string]$StateDir = 'C:\ProgramData\OZK-TOBACCO\EdariShadow',
    [string]$IdentityMapFile = '',
    [string]$ModesPath = '',
    [string]$NodeExe = 'node.exe',
    [int[]]$ResolveSwitchRequestIds = @(),
    # Owner 2026-12-10: Ameen is frozen; compare Edari AS OF this date (yyyy-MM-dd, local) with the frozen Ameen.
    [string]$FreezeAt = '',
    [int]$KeepSnapshots = 48
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$worker = Join-Path $repoRoot 'accounting-provider\workers\edari-shadow-run.js'
$snapshotScript = Join-Path $PSScriptRoot 'edari-snapshot.ps1'
$queryDir = Join-Path $PSScriptRoot 'ameen-queries'
$ameenLib = Join-Path (Split-Path -Parent $PSScriptRoot) 'ameen-invoice-events-lib.ps1'
foreach ($f in @($worker, $snapshotScript, $ameenLib)) {
    if (-not (Test-Path -LiteralPath $f -PathType Leaf)) { throw ('edari shadow: missing ' + $f) }
}
# Company year: the active one of fiscal-years.json; an alias of another year is refused.
. (Join-Path $PSScriptRoot 'edari-fiscal-year.ps1')
$Alias = Resolve-EdariActiveAlias $Alias
if ($Alias -notmatch '^[A-Za-z0-9_]+$') { throw 'edari shadow: invalid alias' }
if ($ExpectedSqlLogin -notmatch '^[A-Za-z0-9_.\\-]{1,128}$') { throw 'edari shadow: invalid ExpectedSqlLogin' }
if ($ExpectedDatabase -notmatch '^[A-Za-z0-9_]{1,128}$') { throw 'edari shadow: invalid ExpectedDatabase' }
if ($KeepSnapshots -lt 2 -or $KeepSnapshots -gt 500) { throw 'edari shadow: KeepSnapshots must be 2..500' }
foreach ($id in $ResolveSwitchRequestIds) { if ($id -lt 1) { throw 'edari shadow: request ids must be positive' } }
$freezeDate = $null
if ($FreezeAt) {
    if ($FreezeAt -notmatch '^\d{4}-\d{2}-\d{2}$') { throw 'edari shadow: FreezeAt must be yyyy-MM-dd' }
    $freezeDate = [datetime]::ParseExact($FreezeAt, 'yyyy-MM-dd', [Globalization.CultureInfo]::InvariantCulture)
}
if (-not $AmeenEnvFile) { $AmeenEnvFile = Join-Path (Split-Path -Parent $PSScriptRoot) '.env' }
if (-not $IdentityMapFile) { $IdentityMapFile = Join-Path $StateDir 'identity-map.json' }

. $ameenLib

if (-not (Test-Path -LiteralPath $StateDir)) { New-Item -ItemType Directory -Path $StateDir -Force | Out-Null }
$snapRoot = Join-Path $StateDir 'snapshots'
$ameenFile = Join-Path $StateDir 'ameen-read.json'
$report = Join-Path $StateDir 'last-report.json'
$logFile = Join-Path $StateDir ('shadow-{0}.log' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM'))
function Write-ShadowLog([string]$Text) {
    $line = '{0} {1}' -f (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ'), $Text
    Add-Content -LiteralPath $logFile -Value $line -Encoding UTF8
}
function Get-SafeError($ErrorRecord) {
    # Exception type and a short message only; anything that looks like a credential is masked.
    $m = [string]$ErrorRecord.Exception.Message
    $m = [regex]::Replace($m, '(?i)\b(password|pwd|user id|uid|secret|token)\s*=\s*[^;,\s]*', '$1=***')
    if ($m.Length -gt 200) { $m = $m.Substring(0, 200) }
    return ($ErrorRecord.Exception.GetType().Name + ': ' + $m)
}

# A previous cycle's Ameen read must never be paired with this cycle's snapshot.
if (Test-Path -LiteralPath $ameenFile) { Remove-Item -LiteralPath $ameenFile -Force }

# ---------------------------------------------------------------- 1. Edari snapshot
$snapDir = ''
try {
    if ($freezeDate) {
        $snapDir = [string](& $snapshotScript -Alias $Alias -Profile freeze -Since $freezeDate -OutRoot $snapRoot | Select-Object -Last 1)
    } else {
        $snapDir = [string](& $snapshotScript -Alias $Alias -Profile balances -OutRoot $snapRoot | Select-Object -Last 1)
    }
    Write-ShadowLog ('snapshot ok ' + (Split-Path -Leaf $snapDir))
} catch {
    Write-ShadowLog ('snapshot FAIL ' + (Get-SafeError $_))
}
try {
    $old = @(Get-ChildItem -LiteralPath $snapRoot -Directory -ErrorAction SilentlyContinue |
        Where-Object { $_.Name -match '^\d{8}T\d{6}Z$' } | Sort-Object Name -Descending | Select-Object -Skip $KeepSnapshots)
    foreach ($d in $old) { Remove-Item -LiteralPath $d.FullName -Recurse -Force }
} catch {
    Write-ShadowLog ('snapshot prune skipped ' + (Get-SafeError $_))
}

# ---------------------------------------------------------------- 2. Ameen read-only extraction
function Invoke-ShadowAmeenSelect($Connection, [string]$Sql) {
    Assert-AmeenReadOnlySql $Sql
    $cmd = $Connection.CreateCommand()
    try {
        $cmd.CommandTimeout = 120
        $cmd.CommandText = 'SET LOCK_TIMEOUT 3000; ' + $Sql
        $reader = $cmd.ExecuteReader()
        try {
            $rows = New-Object System.Collections.Generic.List[object]
            while ($reader.Read()) {
                $row = New-Object 'System.Collections.Generic.Dictionary[string,object]'
                for ($c = 0; $c -lt $reader.FieldCount; $c++) {
                    $v = $reader.GetValue($c)
                    if ($v -is [System.DBNull]) { $v = $null }
                    elseif ($v -is [decimal]) { $v = [double]$v }
                    $row[$reader.GetName($c)] = $v
                }
                $rows.Add($row)
            }
            return , $rows
        } finally { $reader.Close() }
    } finally { $cmd.Dispose() }
}

function Assert-ShadowLoginGuard($Connection, [string]$Database) {
    $q = Get-AmeenLoginGuardQuery -Database $Database
    Assert-AmeenReadOnlySql $q.sql
    $cmd = $Connection.CreateCommand()
    try {
        $cmd.CommandTimeout = 15
        $cmd.CommandText = $q.sql
        foreach ($p in $q.params) {
            $sp = New-Object System.Data.SqlClient.SqlParameter($p.name, [System.Data.SqlDbType]::NVarChar, 256)
            $sp.Value = $p.value
            [void]$cmd.Parameters.Add($sp)
        }
        $da = New-Object System.Data.SqlClient.SqlDataAdapter($cmd)
        $t = New-Object System.Data.DataTable
        [void]$da.Fill($t)
    } finally { $cmd.Dispose() }
    $values = @{}
    if ($t.Rows.Count -eq 1) { foreach ($col in $t.Columns) { $values[$col.ColumnName] = $t.Rows[0][$col.ColumnName] } }
    $r = Test-AmeenLoginGuardResult -Probes $q.probes -Values $values -ExpectedLogin $ExpectedSqlLogin
    if (-not $r.ok) { throw ('SQL login guard refused: ' + (($r.violations | Select-Object -First 12) -join ', ')) }
}

$ameenOk = $false
try {
    $strict = Read-AmeenStrictConnectionSetting -Path $AmeenEnvFile
    if (-not $strict.ok) { throw ('Ameen connection file not usable (' + $strict.reason + ')') }
    Add-Type -AssemblyName 'System.Data'
    $csb = New-Object System.Data.SqlClient.SqlConnectionStringBuilder($strict.value)
    $csb['ApplicationIntent'] = 'ReadOnly'
    $csb['Application Name'] = 'ozk-edari-shadow-ameen-read'
    $conn = New-Object System.Data.SqlClient.SqlConnection($csb.ConnectionString)
    $started = (Get-Date).ToUniversalTime()
    $conn.Open()
    try {
        $db = [string]((Invoke-ShadowAmeenSelect $conn 'SELECT DB_NAME() AS d')[0]['d'])
        if ($db -ne $ExpectedDatabase) { throw ('connected database is not ' + $ExpectedDatabase) }
        Assert-ShadowLoginGuard $conn $db
        $data = @{}
        foreach ($name in @('items', 'stock_by_store', 'party_balances')) {
            $sql = [IO.File]::ReadAllText((Join-Path $queryDir ($name + '.sql')), [Text.Encoding]::UTF8)
            $data[$name] = Invoke-ShadowAmeenSelect $conn $sql
        }
    } finally {
        $conn.Close()
        $conn.Dispose()
    }
    $items = New-Object System.Collections.Generic.List[object]
    foreach ($r in $data['items']) { $items.Add([ordered]@{ itemGuid = $r['item_guid']; itemCode = $r['item_code']; unit2Factor = $r['unit2_factor']; wholesale = $r['wholesale']; retail = $r['retail'] }) }
    $stock = New-Object System.Collections.Generic.List[object]
    foreach ($r in $data['stock_by_store']) { $stock.Add([ordered]@{ itemGuid = $r['item_guid']; storeGuid = $r['store_guid']; qty = $r['qty'] }) }
    $balances = New-Object System.Collections.Generic.List[object]
    foreach ($r in $data['party_balances']) { $balances.Add([ordered]@{ customerGuid = $r['customer_guid']; accountCode = $r['account_code']; balance = $r['balance'] }) }
    $doc = [ordered]@{
        schema = 'ozk.ameen-shadow-read.v1'
        database = $db
        startedAt = $started.ToString('o')
        finishedAt = (Get-Date).ToUniversalTime().ToString('o')
        # Arrays, not List[object]: JavaScriptSerializer under PS 5.1 reports a circular reference on the lists.
        items = $items.ToArray()
        stock = $stock.ToArray()
        balances = $balances.ToArray()
    }
    Add-Type -AssemblyName System.Web.Extensions
    $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
    $serializer.MaxJsonLength = [int]::MaxValue
    $tmp = $ameenFile + '.tmp'
    [IO.File]::WriteAllText($tmp, $serializer.Serialize($doc), (New-Object System.Text.UTF8Encoding($false)))
    Move-Item -LiteralPath $tmp -Destination $ameenFile -Force
    $ameenOk = $true
    Write-ShadowLog ('ameen ok items={0} stock={1} balances={2}' -f $items.Count, $stock.Count, $balances.Count)
} catch {
    Write-ShadowLog ('ameen FAIL ' + (Get-SafeError $_))
}

# ---------------------------------------------------------------- 3. Worker identity + node
if (-not (Get-Command $NodeExe -ErrorAction SilentlyContinue)) {
    Write-ShadowLog 'FAIL node executable not found'
    exit 2
}
$allowed =@('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
if (Test-Path -LiteralPath $EnvFile -PathType Leaf) {
    foreach ($raw in [IO.File]::ReadAllLines($EnvFile)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $k = $l.Substring(0, $i).Trim()
        if ($allowed -notcontains $k) { continue }
        $v = $l.Substring($i + 1).Trim().Trim('"')
        [Environment]::SetEnvironmentVariable($k, $v, 'Process')
    }
} else {
    # A dry run needs no identity; the worker fails only if a domain is in the shadow role.
    Write-ShadowLog 'WARN worker env file missing'
}

# The Ameen file is passed even when the extraction failed: the worker then refuses it
# ("ameen: read file missing") and, in the shadow role, reports the error status.
$nodeArgs = @($worker, '--snapshot-root', $snapRoot, '--ameen', $ameenFile, '--identity-map', $IdentityMapFile, '--report', $report)
if ($ModesPath) { $nodeArgs += @('--modes', $ModesPath) }
if ($FreezeAt) { $nodeArgs += @('--freeze-at', $FreezeAt) }
if ($ResolveSwitchRequestIds.Count -gt 0) { $nodeArgs += @('--resolve-requests', (($ResolveSwitchRequestIds | ForEach-Object { [string]$_ }) -join ',')) }

# Windows PowerShell 5.1 turns native stderr into a terminating error under 'Stop'; the worker
# reports failures on stderr with exit code 2, which must be logged, not thrown.
$global:LASTEXITCODE = 0
$ErrorActionPreference = 'Continue'
try {
    $out = @(& $NodeExe @nodeArgs 2>&1 | ForEach-Object { [string]$_ })
    $code = $LASTEXITCODE
} finally {
    foreach ($k in $allowed) { [Environment]::SetEnvironmentVariable($k, $null, 'Process') }
    $ErrorActionPreference = 'Stop'
}

$summary = ($out | Select-Object -Last 1)
if ($null -eq $summary) { $summary = '' }
if ($summary.Length -gt 600) { $summary = $summary.Substring(0, 600) }
Write-ShadowLog ('cycle ameen={0} exit={1} {2}' -f $ameenOk, $code, $summary)
Write-Output $summary
exit $code
