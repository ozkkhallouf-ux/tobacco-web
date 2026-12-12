# ============================================================
# edari-autoprint-snapshot.ps1  (ASCII only: Windows PowerShell 5.1)
#
# Dot-sourced AFTER edari-read-lib.ps1. One function: Save-EdariAutoPrintSnapshot, the targeted
# read of the Edari autoprint worker (owner 2026-12-10 16:09Z: read the new invoice alone, not a
# full snapshot, and still fetch the ledger needed to prove the balance).
#
# Two phases over ONE open connection, every statement a guarded single SELECT:
#   1. lines_watermark (+ invoice_heads_raw and invoice_fingerprint on a full pass: deletion check)
#      and autoprint_changed_bills = the bills whose lines were created/modified after -Since
#      (minus the same two-minute safety margin as edari-snapshot.ps1).
#   2. Only those bills: heads, lines, their items, their party accounts, and EVERY journal line
#      of those party accounts (File12n WHERE Acc IN ...), except the cash accounts printed with no
#      balance line at all (-SkipLedgerAccounts = no-balance-parties.json). The balance proof
#      (adapters/edari-odbc/ledger-running.js) needs exactly the whole history of the party account
#      and its card (Tot1/Tot2); nothing else of File12n/File11n/File13n is used for printing.
# The output files keep the names the worker already reads (invoice_heads_changed,
# invoice_lines_changed, items_raw, accounts_raw, ledger_raw), filtered to those bills (plus the small
# currency_rates table whenever a bill changed), so the
# worker, the sync state and the balance proof run unchanged. No changed bill => empty arrays,
# no phase-2 query. More than -BillLimit bills (catch-up after a stop) => the same queries with
# the subquery instead of a literal list (same rows, no huge parameter list).
# Nothing is written to Edari; no transaction; the connection belongs to the caller.
# ============================================================

$script:EdariAutoPrintQueryDir = Join-Path $PSScriptRoot 'queries'

function Read-EdariAutoPrintQuery([string]$Name) {
  if ($Name -notmatch '^[a-z_]{1,40}$') { throw "bad query name: $Name" }
  $file = Join-Path $script:EdariAutoPrintQueryDir ($Name + '.sql')
  if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "query file missing: $Name" }
  return [IO.File]::ReadAllText($file, [Text.Encoding]::UTF8).Trim()
}

function Get-EdariAutoPrintSince([datetime]$Since) {
  # Same rules as edari-snapshot.ps1: local wall-clock time, whole seconds, two-minute margin.
  if ($Since.Kind -eq [DateTimeKind]::Utc) { $Since = $Since.ToLocalTime() }
  $Since = $Since.AddTicks(-($Since.Ticks % [TimeSpan]::TicksPerSecond))
  if ($Since -le [datetime]'1900-01-02') { throw 'autoprint snapshot needs -Since (the sync cursor)' }
  return [pscustomobject]@{ Since = $Since; Safe = $Since.AddMinutes(-2) }
}

function Save-EdariAutoPrintSnapshot {
  param(
    [Parameter(Mandatory)][System.Data.Common.DbConnection]$Connection,
    [Parameter(Mandatory)][string]$OutRoot,
    [Parameter(Mandatory)][datetime]$Since,
    [switch]$FullPass,
    [string]$Alias = '',
    # The worker's plan (JSON text from edari-autoprint.js --plan), stored verbatim in the manifest:
    # the worker uses this snapshot only if its own plan is still exactly the same.
    [string]$Plan = '',
    # Edari Seq of the cash accounts printed without a balance line (no-balance-parties.json).
    [long[]]$SkipLedgerAccounts = @(),
    [ValidateRange(1, 1000)][int]$BillLimit = 200
  )
  $s = Get-EdariAutoPrintSince $Since
  $stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfffZ') + '-ap' + $PID
  $outDir = Join-Path $OutRoot $stamp
  New-Item -ItemType Directory -Path $outDir -Force | Out-Null
  $utf8 = New-Object System.Text.UTF8Encoding($false)
  Add-Type -AssemblyName System.Web.Extensions
  $serializer = New-Object System.Web.Script.Serialization.JavaScriptSerializer
  $serializer.MaxJsonLength = [int]::MaxValue
  $manifest = [ordered]@{
    schema = 'ozk.edari-snapshot.v1'; profile = 'autoprint'; fullPass = [bool]$FullPass; alias = $Alias
    utcOffsetNow = [TimeZoneInfo]::Local.GetUtcOffset((Get-Date)).ToString(); since = $s.Since.ToString('yyyy-MM-ddTHH:mm:ss')
    plan = $Plan; skipLedgerAccounts = @($SkipLedgerAccounts); startedAt = (Get-Date).ToUniversalTime().ToString('o'); queries = [ordered]@{}
  }
  function Save-One([string]$OutName, [string]$Sql, [object[]]$Params) {
    $sw = [Diagnostics.Stopwatch]::StartNew()
    if ([string]::IsNullOrEmpty($Sql)) { $rows = @() }
    else { $rows = Invoke-EdariSelectJson -Connection $Connection -Sql $Sql -Parameters $Params }
    $path = Join-Path $outDir ($OutName + '.json')
    [IO.File]::WriteAllText($path, $serializer.Serialize($rows), $utf8)
    $manifest.queries[$OutName] = [ordered]@{ rows = @($rows).Count; ms = $sw.ElapsedMilliseconds; sha256 = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
    return , $rows
  }
  try {
    $twoSince = @($s.Safe, $s.Safe)
    [void](Save-One 'lines_watermark' (Read-EdariAutoPrintQuery 'lines_watermark') @())
    if ($FullPass) {
      [void](Save-One 'invoice_heads_raw' (Read-EdariAutoPrintQuery 'invoice_heads_raw') @())
      [void](Save-One 'invoice_fingerprint' (Read-EdariAutoPrintQuery 'invoice_fingerprint') @())
    }
    $bills = Save-One 'autoprint_changed_bills' (Read-EdariAutoPrintQuery 'autoprint_changed_bills') $twoSince
    $ids = New-Object System.Collections.Generic.List[object]
    foreach ($r in $bills) {
      $v = $r['BillSeq']
      if ($null -eq $v) { continue }
      $n = [long]$v
      if ($n -lt 0) { throw 'autoprint snapshot: negative bill id' }
      if ($n -le [int]::MaxValue) { $ids.Add([int]$n) } else { $ids.Add($n) }
    }
    $manifest.changedBills = $ids.Count
    $outputs = [ordered]@{}
    if (-not $FullPass) { $outputs['invoice_heads_changed'] = 'autoprint_heads' }
    $outputs['invoice_lines_changed'] = 'autoprint_lines'
    $outputs['items_raw'] = 'autoprint_items'
    $outputs['accounts_raw'] = 'autoprint_accounts'
    $bigSubquery = 'SELECT BillSeq FROM file14n WHERE DtCreated > ? OR DtModified > ?'
    $accounts = @()
    # The user-set SYP rates (File17n, a few rows): a retail invoice saved in USD without a rate in its
    # remarks is printed in SYP at the rate documented here on the invoice date (print-source.js).
    # Read only when there is something to print; idle polls stay at two statements.
    if ($ids.Count -gt 0) { [void](Save-One 'currency_rates' (Read-EdariAutoPrintQuery 'currency_rates') @()) }
    foreach ($outName in $outputs.Keys) {
      $template = Read-EdariAutoPrintQuery $outputs[$outName]
      if (-not $template.Contains('{BILLS}')) { throw "query $($outputs[$outName]) has no bill list" }
      if ($ids.Count -eq 0) { $rows = Save-One $outName $null @() }
      elseif ($ids.Count -le $BillLimit) { $rows = Save-One $outName ($template.Replace('{BILLS}', ((@('?') * $ids.Count) -join ', '))) $ids.ToArray() }
      else { $rows = Save-One $outName ($template.Replace('{BILLS}', $bigSubquery)) $twoSince }
      if ($outName -eq 'accounts_raw') { $accounts = $rows }
    }
    # Journal: every line of each party account of those bills (the balance proof needs the whole
    # history of the account). Accounts in -SkipLedgerAccounts (the cash accounts printed WITHOUT any
    # balance line, no-balance-parties.json) are not read: their balance is never printed, so no proof.
    $skip = @($SkipLedgerAccounts | ForEach-Object { [long]$_ })
    $accIds = New-Object System.Collections.Generic.List[object]
    foreach ($a in $accounts) {
      $v = $a['Seq']
      if ($null -eq $v) { continue }
      $n = [long]$v
      if ($skip -contains $n -or $accIds.Contains($n)) { continue }
      $accIds.Add($n)
    }
    $manifest.ledgerAccounts = $accIds.Count
    $ledgerTemplate = Read-EdariAutoPrintQuery 'autoprint_ledger'
    if (-not $ledgerTemplate.Contains('{ACCOUNTS}')) { throw 'query autoprint_ledger has no account list' }
    if ($accIds.Count -eq 0) { [void](Save-One 'ledger_raw' $null @()) }
    elseif ($accIds.Count -le $BillLimit) {
      $accParams = @($accIds | ForEach-Object { if ($_ -le [int]::MaxValue) { [int]$_ } else { $_ } })
      [void](Save-One 'ledger_raw' ($ledgerTemplate.Replace('{ACCOUNTS}', ((@('?') * $accIds.Count) -join ', '))) $accParams)
    } else {
      [void](Save-One 'ledger_raw' ($ledgerTemplate.Replace('{ACCOUNTS}', 'SELECT Two FROM File15n WHERE Seq IN (' + $bigSubquery + ')')) $twoSince)
    }
  } catch {
    Remove-Item -LiteralPath $outDir -Recurse -Force -ErrorAction SilentlyContinue
    throw
  }
  $manifest.finishedAt = (Get-Date).ToUniversalTime().ToString('o')
  [IO.File]::WriteAllText((Join-Path $outDir 'manifest.json'), (ConvertTo-Json -InputObject $manifest -Depth 5), $utf8)
  return $outDir
}
