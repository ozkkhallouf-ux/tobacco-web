# Edari driver lab: copies a VERIFIED Edari backup into a fresh sandbox folder (ASCII only: PS 5.1).
#
#   .\tools\edari-lab\prepare-sandbox.ps1 -ConfigPath C:\OZK-MIG\edari-lab\lab.config.json
#   .\tools\edari-lab\prepare-sandbox.ps1 -ConfigPath ... -VerifyOnly       # hashes only, no copy
#
# 1. Every file of source.backupPath is checked against source.manifestPath (SHA256 + size); a missing,
#    changed or unlisted file refuses the whole run. The source is only read, never written.
# 2. The files are copied to C:\OZK-MIG\edari-lab\sandbox-<utc>\data\ and verified again after the copy.
# 3. The manual steps to serve that folder through an ISOLATED NexusDB server are printed. This script never
#    starts, stops or configures any server: that is a separate step approved by the owner.

[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$ConfigPath,
  [switch]$VerifyOnly,
  [switch]$AllowOtherHost
)

$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'edari-lab-lib.ps1')
Assert-EdariLabEnvironment -AllowOtherHost:$AllowOtherHost
$lab = Read-EdariLabConfig -Path $ConfigPath

$src = $lab.source.backupPath
$man = $lab.source.manifestPath
if (-not $src -or -not (Test-Path -LiteralPath $src -PathType Container)) { throw "edari lab: source.backupPath not found: '$src'" }
if (-not $man -or -not (Test-Path -LiteralPath $man -PathType Leaf)) { throw "edari lab: source.manifestPath not found: '$man'" }
$srcFull = [IO.Path]::GetFullPath($src).TrimEnd('\')
# A backup copy only: the live Edari data folders are refused even for reading.
if ($srcFull -match '(?i)\\Edari429(\\|$)|\\idari') { throw "edari lab: source looks like the live Edari folder: $srcFull" }
if ($srcFull -match '(?i)\\sandbox') { throw 'edari lab: source must be a backup, not a sandbox copy' }
$manFull = [IO.Path]::GetFullPath($man)
if ($manFull.StartsWith($srcFull + '\', [StringComparison]::OrdinalIgnoreCase)) { throw 'edari lab: keep the manifest outside the backup folder' }

Write-Host "verifying $srcFull against $manFull ..."
$check = Test-EdariLabBackupManifest -BackupPath $srcFull -ManifestPath $manFull
if (-not $check.ok) {
  $check.problems | ForEach-Object { Write-Host ("  " + $_) }
  throw ("edari lab: backup verification failed (" + @($check.problems).Count + " problem(s)); nothing copied")
}
Write-Host ("  ok: " + @($check.files).Count + " file(s) match the manifest")
if ($VerifyOnly) { return }

$stamp = (Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssZ')
$sandbox = Join-Path 'C:\OZK-MIG\edari-lab' ('sandbox-' + $stamp)
$data = Join-Path $sandbox 'data'
if (-not (Test-EdariLabSandboxPath -Path $data)) { throw "edari lab: internal: $data is not a sandbox path" }
if (Test-Path -LiteralPath $sandbox) { throw "edari lab: $sandbox already exists" }
New-Item -ItemType Directory -Path $data -Force | Out-Null

foreach ($f in $check.files) {
  $from = Join-Path $srcFull $f.path
  $to = Join-Path $data $f.path
  $dir = Split-Path -Parent $to
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
  Copy-Item -LiteralPath $from -Destination $to
  # A read-only attribute from the backup would make the sandbox unusable for the write suite.
  $item = Get-Item -LiteralPath $to
  if ($item.IsReadOnly) { $item.IsReadOnly = $false }
}

# Same manifest against the copy: proves the sandbox is the verified backup, byte for byte.
$after = Test-EdariLabBackupManifest -BackupPath $data -ManifestPath $manFull
if (-not $after.ok) {
  $after.problems | ForEach-Object { Write-Host ("  " + $_) }
  throw "edari lab: the copy in $data does not match the manifest; do not use it"
}

$report = [ordered]@{
  schema = 'ozk.edari-lab-sandbox.v1'
  createdAt = (Get-Date).ToUniversalTime().ToString('o')
  host = [string]$env:COMPUTERNAME
  source = $srcFull
  manifest = $manFull
  manifestSha256 = (Get-FileHash -LiteralPath $manFull -Algorithm SHA256).Hash
  sandboxData = $data
  files = $after.files
}
Write-EdariLabJson -Path (Join-Path $sandbox 'sandbox.json') -Object $report

Write-Host ''
Write-Host "sandbox ready: $data"
Write-Host ''
Write-Host 'NEXT STEPS (manual, each one approved by the owner; this script starts nothing):'
Write-Host '  A) Embedded, Devart ODBC only (write suite baseline):'
Write-Host ("     set target.mode = embedded and target.embeddedDataPath = " + $data)
Write-Host '  B) Isolated NexusDB server (needed for every ODBC vs ADO.NET comparison):'
Write-Host '     1. Use a SEPARATE NexusDB 4.75 server instance (its own folder and settings), never the live'
Write-Host '        Edari server. Do not add aliases to the live server on port 16000.'
Write-Host '     2. Give it a free TCP port other than 16000 (for example 16100) and bind it to 127.0.0.1 only.'
Write-Host ("     3. Add ONE alias named ozk_sandbox_<name> pointing at: " + $data)
Write-Host '     4. Put the same port and alias in the lab config (target.mode = server, target.port, target.alias).'
Write-Host '     5. Stop that server and delete the sandbox folder when the lab is finished.'
Write-Host '  Invoke-EdariLab.ps1 refuses port 16000, the alias edari2026, and a sandbox port served by the live server process.'
Write-Output $data
