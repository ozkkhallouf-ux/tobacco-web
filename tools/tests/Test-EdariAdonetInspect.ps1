# tools\edari-lab\inspect-adonet-provider.ps1 under Windows PowerShell 5.1 (ASCII only).
# No NexusDB, no provider, no network: System.Data.dll (OdbcConnection, OleDbConnection, SqlConnection) stands in for
# the provider assembly, and a .NET Framework dll stands in for the Edari server exe. Proves:
#   * types, connection string keys and versions are discovered without opening anything;
#   * several DbConnection types => blocked until -ConnectionType is given; nothing is guessed;
#   * owner-given template/prefix go to the SUGGESTED lab config only; unknown values stay null;
#   * a server below the vendor's supported line (-MinServerVersion, default 3.05) is blocking; a different
#     numbering inside that range is a warning;
#   * refused: output into C:\ProgramData\OZK-TOBACCO, a template carrying a password, a missing assembly.

$ErrorActionPreference = 'Stop'
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$inspect = Join-Path $repoRoot 'tools\edari-lab\inspect-adonet-provider.ps1'
$psExe = Join-Path $PSHOME 'powershell.exe'

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}
function Run-Inspect([string[]]$ArgList) {
  & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File $inspect @ArgList 2>&1 | Out-Null }
  return $LASTEXITCODE
}
function Read-Json([string]$Path) { return (Get-Content -LiteralPath $Path -Raw -Encoding UTF8 | ConvertFrom-Json) }

$sysData = [System.Data.Odbc.OdbcConnection].Assembly.Location
$sameFamily = [System.Xml.XmlDocument].Assembly.Location
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('edari-adonet-inspect-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null

try {
  # 1) Discovery, several connection types => blocked, nothing guessed.
  $o1 = Join-Path $tmp 'one'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o1, '-ServerExePath', $sameFamily)
  Assert 'several DbConnection types => exit 2' ($rc -eq 2)
  $r = Read-Json (Join-Path $o1 'adonet-provider-report.json')
  Assert 'report schema' ($r.schema -eq 'ozk.edari-adonet-inspect.v1')
  Assert 'finds OdbcConnection' (@($r.types.connection) -contains 'System.Data.Odbc.OdbcConnection')
  Assert 'finds a provider factory' (@($r.types.factory) -contains 'System.Data.Odbc.OdbcFactory')
  Assert 'reads builder keys' (@($r.connectionStringKeys.all) -contains 'Driver')
  Assert 'CONNECTION_TYPE finding' (@($r.findings | Where-Object { $_.code -eq 'CONNECTION_TYPE' -and $_.level -eq 'block' }).Count -eq 1)
  Assert 'assembly sha256 recorded' ([string]$r.assembly.sha256 -match '^[0-9A-F]{64}$')
  $s = Read-Json (Join-Path $o1 'edari-connection.adonet.lab.json')
  Assert 'suggest: provider adonet' ($s.provider -eq 'adonet' -and $s.schema -eq 'ozk.edari-connection.v1')
  Assert 'suggest: connectionType not guessed' ($null -eq $s.adonet.connectionType)
  Assert 'suggest: template not guessed' ($null -eq $s.adonet.connectionTemplate)
  Assert 'suggest: prefix not guessed' ($null -eq $s.adonet.parameterPrefix)

  # 2) Owner-given values, same version family => usable (exit 0) and copied to the suggestion only.
  $o2 = Join-Path $tmp 'two'
  $tpl = 'Server={server};Port={port};Database={alias}'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o2, '-ConnectionType', 'System.Data.Odbc.OdbcConnection', '-ConnectionTemplate', $tpl, '-ParameterPrefix', '@', '-ServerExePath', $sameFamily)
  Assert 'owner-given values, same family => exit 0' ($rc -eq 0)
  $r = Read-Json (Join-Path $o2 'adonet-provider-report.json')
  Assert 'same major + minor' ($r.compatibility.sameMajor -eq $true -and $r.compatibility.sameMinor -eq $true)
  $s = Read-Json (Join-Path $o2 'edari-connection.adonet.lab.json')
  Assert 'suggest: given type' ($s.adonet.connectionType -eq 'System.Data.Odbc.OdbcConnection')
  Assert 'suggest: given template' ($s.adonet.connectionTemplate -eq $tpl)
  Assert 'suggest: given prefix' ($s.adonet.parameterPrefix -eq '@')
  Assert 'suggest: assembly path' ($s.adonet.assemblyPath -eq [IO.Path]::GetFullPath($sysData))

  # 3) A type the assembly does not export => blocked.
  $o3 = Join-Path $tmp 'three'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o3, '-ConnectionType', 'Nope.NxConnection', '-ServerExePath', $sameFamily)
  Assert 'unknown -ConnectionType => exit 2' ($rc -eq 2)

  # 4) Different numbering (powershell.exe file version 10.x vs System.Data 4.x) inside the supported server range
  #    => warning only (the vendor states the range; the provider may number itself differently).
  $o4 = Join-Path $tmp 'four'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o4, '-ConnectionType', 'System.Data.Odbc.OdbcConnection', '-ServerExePath', $psExe)
  Assert 'major difference inside the supported range => exit 0' ($rc -eq 0)
  $r = Read-Json (Join-Path $o4 'adonet-provider-report.json')
  Assert 'VERSION_MAJOR is a warning' (@($r.findings | Where-Object { $_.code -eq 'VERSION_MAJOR' -and $_.level -eq 'warn' }).Count -eq 1)
  Assert 'server supported' ($r.compatibility.serverSupported -eq $true -and $r.compatibility.minServerVersion -eq '3.05')
  Assert 'SERVER_TRANSPORT todo' (@($r.findings | Where-Object { $_.code -eq 'SERVER_TRANSPORT' -and $_.level -eq 'todo' }).Count -eq 1)

  # 4b) Server below the provider's supported line => blocked.
  $o4b = Join-Path $tmp 'fourb'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o4b, '-ConnectionType', 'System.Data.Odbc.OdbcConnection', '-ServerExePath', $sameFamily, '-MinServerVersion', '99.0')
  Assert 'server below the supported line => exit 2' ($rc -eq 2)
  $r = Read-Json (Join-Path $o4b 'adonet-provider-report.json')
  Assert 'SERVER_TOO_OLD finding' (@($r.findings | Where-Object { $_.code -eq 'SERVER_TOO_OLD' -and $_.level -eq 'block' }).Count -eq 1)

  # 5) Refusals: nothing written.
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', 'C:\ProgramData\OZK-TOBACCO\inspect-test')
  Assert 'refuses production config folder' ($rc -eq 1 -and -not (Test-Path 'C:\ProgramData\OZK-TOBACCO\inspect-test'))
  $o5 = Join-Path $tmp 'five'
  $rc = Run-Inspect @('-AssemblyPath', $sysData, '-OutDir', $o5, '-ConnectionTemplate', 'Server={server};Database={alias};Password=x')
  Assert 'refuses a password in the template' ($rc -eq 1 -and -not (Test-Path $o5))
  $rc = Run-Inspect @('-AssemblyPath', (Join-Path $tmp 'missing.dll'), '-OutDir', $o5)
  Assert 'refuses a missing assembly' ($rc -eq 1)

  # 6) Text guards: the inspector never opens a connection and never reads .env secrets.
  $text = Get-Content -LiteralPath $inspect -Raw
  Assert 'no .Open( in the inspector' (-not ($text -match '\.Open\('))
  Assert 'no .env read' (-not ($text -match '\.env'))
  Assert 'inspector is ASCII' (-not ($text -match '[^\x00-\x7F]'))
}
finally {
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("edari adonet inspect: {0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
