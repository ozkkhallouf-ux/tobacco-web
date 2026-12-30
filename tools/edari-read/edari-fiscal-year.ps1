# Company year of every Edari tool on this machine: one place, the fiscal-years.json below.
# Moving the business to a new year is a reviewed change of 'active' in that file plus a Windows release, and going
# back is the release rollback; no script carries a year of its own. Read only, no connection. PS 5.1.
# Function names start with Edari; nothing here is exported outside the scripts that dot-source it.

function Get-EdariFiscalYears {
  param([string]$File = (Join-Path $PSScriptRoot '..\..\accounting-provider\config\fiscal-years.json'))
  if (-not (Test-Path -LiteralPath $File -PathType Leaf)) { throw 'edari fiscal year: fiscal-years.json missing' }
  $cfg = [IO.File]::ReadAllText($File, [Text.Encoding]::UTF8) | ConvertFrom-Json
  if ([string]$cfg.schema -ne 'ozk.fiscal-years.v1') { throw 'edari fiscal year: ozk.fiscal-years.v1 required' }
  $years = @(foreach ($p in $cfg.years.PSObject.Properties) {
      if ([string]$p.Value.alias -notmatch '^[A-Za-z0-9_]+$' -or [string]$p.Value.status -notin @('founding', 'active', 'closed')) { throw "edari fiscal year: bad entry $($p.Name)" }
      New-Object psobject -Property @{ year = [int]$p.Name; alias = [string]$p.Value.alias; status = [string]$p.Value.status }
    })
  $active = @($years | Where-Object { $_.status -eq 'active' })
  if ($active.Count -ne 1 -or $active[0].year -ne [int]$cfg.active) { throw "edari fiscal year: exactly one active year, equal to 'active'" }
  return $years
}

# Alias of the active company year.
function Get-EdariActiveAlias {
  param([object[]]$Years = @(Get-EdariFiscalYears))
  return [string]@($Years | Where-Object { $_.status -eq 'active' })[0].alias
}

# Company a cashier reprint is looked up in: the year of a date typed by the accountant when that company is open or
# closed here, otherwise the active year. An alias that is no registered year (lab) is used as is.
function Resolve-EdariDocumentAlias {
  param([AllowNull()][AllowEmptyString()][string]$Alias, [AllowNull()][AllowEmptyString()][string]$Date)
  $years = @(Get-EdariFiscalYears)
  if ($Alias -and $Alias -notin @($years | ForEach-Object { $_.alias })) { return $Alias }
  if ($Date -match '^(20\d\d)-') {
    $hit = @($years | Where-Object { $_.year -eq [int]$Matches[1] -and $_.status -ne 'founding' })
    if ($hit.Count -eq 1) { return [string]$hit[0].alias }
  }
  return Get-EdariActiveAlias
}

# Alias a device setting may name (config.json, autoprint.config.json): empty = the active year. A setting left on
# another year is refused, never followed: after the switch it would print or read last year's documents.
function Resolve-EdariActiveAlias {
  param([AllowNull()][AllowEmptyString()][string]$Alias)
  $active = Get-EdariActiveAlias
  if (-not $Alias) { return $active }
  if (($Alias -in @((Get-EdariFiscalYears) | ForEach-Object { $_.alias })) -and $Alias -ne $active) { throw "edari fiscal year: '$Alias' is not the active company year ('$active')" }
  return $Alias
}
