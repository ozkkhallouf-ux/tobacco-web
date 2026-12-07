# Inspect an installed ADO.NET provider for NexusDB (for example the official NexusDB provider) BEFORE any
# connection is made. ASCII only (Windows PowerShell 5.1). Read-only:
#   * loads the assembly from the given path in THIS process only (nothing registered, GAC/machine.config untouched);
#   * never creates or opens a connection, never reads any secret, never contacts the Edari server or any network;
#   * reads the Edari server exe file version from disk (service image path), nothing else on the server;
#   * writes only the report and a SUGGESTED lab provider config into -OutDir (refuses C:\ProgramData\OZK-TOBACCO).
#
#   .\tools\edari-lab\inspect-adonet-provider.ps1 -AssemblyPath 'C:\Program Files\...\X.dll' -OutDir C:\OZK-MIG\edari-lab\provider
#     [-ConnectionType Namespace.Type] [-ConnectionTemplate '...{server}...{port}...{alias}...'] [-ParameterPrefix '@']
#     [-ServerServiceName EdariNXServer] [-ServerExePath <exe>] [-MinServerVersion 3.05]
#
# Output: <OutDir>\adonet-provider-report.json and <OutDir>\edari-connection.adonet.lab.json.
# The suggested config keeps every value that is not PROVEN as null (connectionTemplate / parameterPrefix unless the
# owner passes them from the vendor documentation): nothing is guessed. The lab (Invoke-EdariLab.ps1) then proves it.
# Exit code: 0 report written and the provider looks usable, 2 report written with blocking findings, 1 refused/error.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$AssemblyPath,
  [Parameter(Mandatory)][string]$OutDir,
  [string]$ConnectionType,
  [string]$ConnectionTemplate,
  [string]$ParameterPrefix = '',
  [string]$ServerServiceName = 'EdariNXServer',
  [string]$ServerExePath,
  # Lowest NexusDB server line the vendor supports for this provider (NexusDB: the V4 ADO.NET provider supports
  # NexusDB V3.05 and later). Below it => blocking. The provider's own assembly version may follow its own numbering.
  [string]$MinServerVersion = '3.05'
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'

function Get-VersionParts([string]$Text) {
  if ($Text -match '(\d+)\.(\d+)') { return [ordered]@{ major = [int]$Matches[1]; minor = [int]$Matches[2]; text = $Text.Trim() } }
  return $null
}

function Get-FileFacts([string]$Path) {
  $vi = (Get-Item -LiteralPath $Path).VersionInfo
  $sig = $null
  try { $s = Get-AuthenticodeSignature -LiteralPath $Path; $sig = [ordered]@{ status = [string]$s.Status; signer = $(if ($s.SignerCertificate) { $s.SignerCertificate.Subject } else { $null }) } } catch { $sig = [ordered]@{ status = 'unknown'; signer = $null } }
  return [ordered]@{
    path = $Path
    sha256 = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
    sizeBytes = (Get-Item -LiteralPath $Path).Length
    fileVersion = $vi.FileVersion
    productVersion = $vi.ProductVersion
    productName = $vi.ProductName
    companyName = $vi.CompanyName
    signature = $sig
  }
}

$findings = New-Object System.Collections.ArrayList
function Add-Finding([string]$Level, [string]$Code, [string]$Text) { [void]$findings.Add([ordered]@{ level = $Level; code = $Code; text = $Text }) }

# ---- refusals ----------------------------------------------------------------------------------------
if (-not (Test-Path -LiteralPath $AssemblyPath -PathType Leaf)) { throw "inspect: assembly not found: $AssemblyPath" }
if ([IO.Path]::GetExtension($AssemblyPath) -ne '.dll') { throw 'inspect: -AssemblyPath must be a .dll' }
$outFull = [IO.Path]::GetFullPath($OutDir)
if ($outFull -like 'C:\ProgramData\OZK-TOBACCO*') { throw 'inspect: -OutDir must not be the production config folder (C:\ProgramData\OZK-TOBACCO)' }
if ($ParameterPrefix -and $ParameterPrefix -notin @('@', ':', '?')) { throw 'inspect: -ParameterPrefix must be @, : or ?' }
if ($ConnectionType -and $ConnectionType -notmatch '^[A-Za-z_][A-Za-z0-9_.]{1,200}$') { throw 'inspect: -ConnectionType invalid' }
if ($ConnectionTemplate -and $ConnectionTemplate -notmatch '\{alias\}') { throw 'inspect: -ConnectionTemplate must contain {alias}' }
if ($ConnectionTemplate -and $ConnectionTemplate -match '(?i)(password|pwd)\s*=\s*[^;{]') { throw 'inspect: -ConnectionTemplate must not carry a password' }

$report = [ordered]@{
  schema = 'ozk.edari-adonet-inspect.v1'
  generatedAt = (Get-Date).ToUniversalTime().ToString('o')
  host = [ordered]@{ computer = $env:COMPUTERNAME; psVersion = $PSVersionTable.PSVersion.ToString(); clr = [Environment]::Version.ToString(); is64BitProcess = [Environment]::Is64BitProcess }
  assembly = $null
  server = $null
  types = $null
  connectionStringKeys = $null
  compatibility = [ordered]@{}
  findings = $findings
}

# ---- assembly file + metadata ------------------------------------------------------------------------
$asmFull = [IO.Path]::GetFullPath($AssemblyPath)
$report.assembly = Get-FileFacts $asmFull
$asmName = [Reflection.AssemblyName]::GetAssemblyName($asmFull)
$report.assembly.name = $asmName.FullName
$report.assembly.processorArchitecture = [string]$asmName.ProcessorArchitecture

# Bitness: an x86-only provider cannot load in the 64-bit PowerShell the scheduled tasks use (and vice versa).
$arch = [string]$asmName.ProcessorArchitecture
if ($arch -eq 'X86' -and [Environment]::Is64BitProcess) { Add-Finding 'block' 'BITNESS' 'x86-only provider in a 64-bit PowerShell: use the provider''s x64/AnyCPU build or run the tasks under 32-bit PowerShell (SysWOW64)' }
if ($arch -eq 'Amd64' -and -not [Environment]::Is64BitProcess) { Add-Finding 'block' 'BITNESS' 'x64-only provider in a 32-bit PowerShell' }

$asm = $null
try { $asm = [Reflection.Assembly]::LoadFrom($asmFull) } catch { Add-Finding 'block' 'LOAD_FAILED' ('assembly does not load in Windows PowerShell 5.1 / .NET Framework: ' + $_.Exception.Message) }

if ($asm) {
  $report.assembly.imageRuntimeVersion = $asm.ImageRuntimeVersion
  $tfm = $null
  try { $a = $asm.GetCustomAttributes([Runtime.Versioning.TargetFrameworkAttribute], $false); if ($a.Count -gt 0) { $tfm = $a[0].FrameworkName } } catch { $tfm = $null }
  $report.assembly.targetFramework = $tfm
  # Windows PowerShell 5.1 hosts .NET Framework 4.x only. A .NETCoreApp/.NET 5+ build needs PowerShell 7 instead.
  if ($tfm -and $tfm -match '^\.NETCoreApp') { Add-Finding 'block' 'TARGET_FRAMEWORK' "provider targets ${tfm}: not loadable by Windows PowerShell 5.1 (needs the .NET Framework 4.x build of the provider)" }
  if ($asm.ImageRuntimeVersion -notmatch '^v4\.') { Add-Finding 'warn' 'RUNTIME' ("image runtime " + $asm.ImageRuntimeVersion) }
  $report.assembly.references = @($asm.GetReferencedAssemblies() | ForEach-Object { $_.FullName })

  $types = @()
  try { $types = @($asm.GetExportedTypes()) }
  catch [Reflection.ReflectionTypeLoadException] {
    $ex = $_.Exception
    $types = @($ex.Types | Where-Object { $_ -ne $null -and $_.IsPublic })
    $missing = @($ex.LoaderExceptions | ForEach-Object { $_.Message } | Select-Object -Unique)
    Add-Finding 'block' 'DEPENDENCY_MISSING' ('some types need assemblies that are not next to the provider: ' + ($missing -join ' | '))
  }
  catch { Add-Finding 'block' 'TYPES_UNREADABLE' $_.Exception.Message }

  $pick = {
    param([Type]$Base)
    @($types | Where-Object { -not $_.IsAbstract -and $Base.IsAssignableFrom($_) } | ForEach-Object { $_.FullName } | Sort-Object)
  }
  $report.types = [ordered]@{
    connection = & $pick ([System.Data.Common.DbConnection])
    command = & $pick ([System.Data.Common.DbCommand])
    parameter = & $pick ([System.Data.Common.DbParameter])
    transaction = & $pick ([System.Data.Common.DbTransaction])
    factory = & $pick ([System.Data.Common.DbProviderFactory])
    connectionStringBuilder = & $pick ([System.Data.Common.DbConnectionStringBuilder])
  }

  # Connection type: owner-given, else the single DbConnection type the assembly exports. Several => owner chooses.
  $conns = @($report.types.connection)
  if ($ConnectionType) {
    if ($conns -notcontains $ConnectionType) { Add-Finding 'block' 'CONNECTION_TYPE' "-ConnectionType $ConnectionType is not a DbConnection exported by the assembly" }
    $chosen = $ConnectionType
  } elseif ($conns.Count -eq 1) { $chosen = $conns[0] }
  else {
    $chosen = $null
    if ($conns.Count -eq 0) { Add-Finding 'block' 'CONNECTION_TYPE' 'no DbConnection type exported: not an ADO.NET provider usable by tools\edari-read\edari-connection.ps1' }
    else { Add-Finding 'block' 'CONNECTION_TYPE' ('several DbConnection types; pass -ConnectionType: ' + ($conns -join ', ')) }
  }
  $report.chosenConnectionType = $chosen

  # Connection string keys from the provider's own builder (constructing a builder opens nothing).
  $keys = @()
  foreach ($bt in @($report.types.connectionStringBuilder)) {
    try {
      $b = [Activator]::CreateInstance(($types | Where-Object { $_.FullName -eq $bt } | Select-Object -First 1))
      $keys += @($b.Keys | ForEach-Object { [string]$_ })
    } catch { Add-Finding 'warn' 'BUILDER' ("$bt : " + $_.Exception.Message) }
  }
  $keys = @($keys | Sort-Object -Unique)
  $report.connectionStringKeys = [ordered]@{
    all = $keys
    # Only a hint for the owner reading the vendor documentation; the template is never built from it.
    likelyServer = @($keys | Where-Object { $_ -match '(?i)server|host|address' })
    likelyPort = @($keys | Where-Object { $_ -match '(?i)port' })
    likelyDatabase = @($keys | Where-Object { $_ -match '(?i)database|alias|catalog' })
    likelyReadOnly = @($keys | Where-Object { $_ -match '(?i)read.?only' })
    likelyTransport = @($keys | Where-Object { $_ -match '(?i)transport|protocol|compress|encrypt' })
  }
}

# ---- Edari server version (file on disk only) ---------------------------------------------------------
$serverExe = $ServerExePath
if (-not $serverExe -and $ServerServiceName) {
  try {
    $svc = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + ($ServerServiceName -replace "'", '') + "'") -ErrorAction Stop
    if ($svc -and $svc.PathName) {
      $p = [string]$svc.PathName
      if ($p -match '^"([^"]+)"') { $serverExe = $Matches[1] } elseif ($p -match '^(\S+\.exe)') { $serverExe = $Matches[1] }
    }
  } catch { $serverExe = $null }
}
if ($serverExe -and (Test-Path -LiteralPath $serverExe -PathType Leaf)) {
  $report.server = Get-FileFacts $serverExe
  $report.server.service = $ServerServiceName
} else {
  Add-Finding 'warn' 'SERVER_UNKNOWN' 'Edari server exe not found (pass -ServerExePath): version compatibility cannot be checked here'
}

# ---- compatibility: provider version family vs server (NexusDB client and server must be the same major line) --
$pv = $null; $sv = $null
if ($report.assembly) { $pv = Get-VersionParts ([string]$report.assembly.productVersion); if (-not $pv) { $pv = Get-VersionParts ([string]$report.assembly.fileVersion) } }
if ($report.server) { $sv = Get-VersionParts ([string]$report.server.productVersion); if (-not $sv) { $sv = Get-VersionParts ([string]$report.server.fileVersion) } }
$report.compatibility.provider = $pv
$report.compatibility.server = $sv
$minSv = Get-VersionParts $MinServerVersion
$report.compatibility.minServerVersion = $MinServerVersion
$report.compatibility.serverSupported = $null
if ($sv -and $minSv) {
  $report.compatibility.serverSupported = ($sv.major -gt $minSv.major -or ($sv.major -eq $minSv.major -and $sv.minor -ge $minSv.minor))
  if (-not $report.compatibility.serverSupported) { Add-Finding 'block' 'SERVER_TOO_OLD' ("Edari server $($sv.text) is below the provider's supported line $MinServerVersion (do NOT upgrade the Edari server; ask NexusDB)") }
}
if ($pv -and $sv) {
  $report.compatibility.sameMajor = ($pv.major -eq $sv.major)
  $report.compatibility.sameMinor = ($pv.major -eq $sv.major -and $pv.minor -eq $sv.minor)
  # Indicative only: the vendor states the supported server range, and the provider assembly may carry its own numbering.
  if (-not $report.compatibility.sameMajor) { Add-Finding 'warn' 'VERSION_MAJOR' ("provider $($pv.text) vs Edari server $($sv.text): different version numbers; within the vendor's supported range the sandbox lab is the proof") }
  elseif (-not $report.compatibility.sameMinor) { Add-Finding 'warn' 'VERSION_MINOR' ("provider $($pv.text) vs Edari server $($sv.text): same major, different minor; the sandbox lab must pass before any use") }
} else { $report.compatibility.sameMajor = $null; $report.compatibility.sameMinor = $null }
# The file version of an Edari-branded server exe may be Edari's, not NexusDB's: the lab connection is the real proof.
$report.compatibility.note = 'File versions are indicative only (the server exe may carry Edari''s own version). The sandbox lab (parity/switch/write/soak) is the proof.'

# ---- suggested lab provider config (never the production file) -----------------------------------------
$suggest = [ordered]@{
  schema = 'ozk.edari-connection.v1'
  provider = 'adonet'
  adonet = [ordered]@{
    assemblyPath = $asmFull
    connectionType = $(if ($report.Contains('chosenConnectionType')) { $report.chosenConnectionType } else { $null })
    connectionTemplate = $(if ($ConnectionTemplate) { $ConnectionTemplate } else { $null })
    embeddedTemplate = $null
    parameterPrefix = $(if ($ParameterPrefix) { $ParameterPrefix } else { $null })
  }
  _readme = 'LAB ONLY. Point lab.config.json providers.adonet at these values. null = not proven: take it from the vendor documentation, then let Invoke-EdariLab.ps1 prove it on the sandbox. Do not copy to C:\ProgramData\OZK-TOBACCO without the owner''s go.'
}
if (-not $suggest.adonet.connectionTemplate) { Add-Finding 'todo' 'TEMPLATE' 'connectionTemplate unknown: write it from the vendor documentation with {server} {port} {alias} (no password), then re-run with -ConnectionTemplate' }
# NexusDB: the ADO.NET provider talks to the server through the ADO Connector Transport, which must be enabled on the
# SERVER. Not checked here (read-only). The production Edari server is never changed for the lab: the sandbox server
# enables it; production only on the owner's explicit go.
Add-Finding 'todo' 'SERVER_TRANSPORT' 'the provider needs the ADO Connector Transport enabled on the NexusDB server: enable it on the SANDBOX server only; the production Edari server is changed only on the owner''s go'
if (-not $suggest.adonet.parameterPrefix) { Add-Finding 'todo' 'PARAM_PREFIX' 'parameterPrefix unknown (@, : or ?): the lab write suite proves it on the sandbox' }

New-Item -ItemType Directory -Path $outFull -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
$reportPath = Join-Path $outFull 'adonet-provider-report.json'
$suggestPath = Join-Path $outFull 'edari-connection.adonet.lab.json'
[IO.File]::WriteAllText($reportPath, ($report | ConvertTo-Json -Depth 8), $utf8)
[IO.File]::WriteAllText($suggestPath, ($suggest | ConvertTo-Json -Depth 6), $utf8)

$blocking = @($findings | Where-Object { $_.level -eq 'block' })
Write-Host ("inspect: report  -> " + $reportPath)
Write-Host ("inspect: suggest -> " + $suggestPath)
foreach ($f in $findings) { Write-Host ("inspect: [" + $f.level + "] " + $f.code + " - " + $f.text) }
if ($blocking.Count -gt 0) { exit 2 }
exit 0
