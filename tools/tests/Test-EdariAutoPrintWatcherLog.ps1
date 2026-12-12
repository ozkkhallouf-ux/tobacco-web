# Edari autoprint watcher log (tools/edari-read/run-edari-autoprint.ps1) under Windows PowerShell 5.1 (ASCII only).
# Live window 2026-12-10 19:01Z: a reader held worker-<month>.log, Add-Content threw, the error handler's own log
# line threw again and the watcher exited. Proves, on the real functions taken from the script by the parser:
#   * a reader that shares write (tail-like) never blocks a line;
#   * a reader that blocks writers makes the line wait in memory, never throw; it goes out, in order, with the
#     next line once the reader lets go;
#   * a line still waiting at exit goes to a new side file; nothing is lost.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$src = Join-Path $repoRoot 'tools\edari-read\run-edari-autoprint.ps1'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($src, [ref]$tokens, [ref]$errs)
Assert 'script parses under 5.1' ($errs.Count -eq 0)
$wanted = @('Write-LogBytes', 'Write-WorkerLog', 'Close-WorkerLog')
$defs = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $wanted -contains $n.Name }, $true))
Assert 'the three log functions exist' ($defs.Count -eq 3)
foreach ($d in $defs) { . ([scriptblock]::Create($d.Extent.Text)) }

$dir = Join-Path ([IO.Path]::GetTempPath()) ('ozk-watchlog-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$logFile = Join-Path $dir 'worker-2026-12.log'
$script:logPending = New-Object System.Collections.Generic.List[string]
function Read-Log { if (Test-Path -LiteralPath $logFile) { return @([IO.File]::ReadAllLines($logFile)) } else { return @() } }

try {
  Write-WorkerLog 'one'
  Assert 'plain write' (@(Read-Log).Count -eq 1 -and @(Read-Log)[0].EndsWith(' one'))

  # tail-like reader: read access, shares read/write
  $tail = [IO.File]::Open($logFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite)
  try { Write-WorkerLog 'two' } finally { $tail.Dispose() }
  Assert 'a sharing reader never blocks a line' (@(Read-Log).Count -eq 2 -and $script:logPending.Count -eq 0)

  # reader that blocks writers (shares read only): no throw, the line waits
  $lock = [IO.File]::Open($logFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  $threw = $false
  try { Write-WorkerLog 'three' } catch { $threw = $true } finally { $lock.Dispose() }
  Assert 'a blocking reader never throws' (-not $threw)
  Assert 'the blocked line waits in memory' ($script:logPending.Count -eq 1)
  Write-WorkerLog 'four'
  $lines = @(Read-Log)
  Assert 'waiting line goes out first, nothing lost' ($lines.Count -eq 4 -and $lines[2].EndsWith(' three') -and $lines[3].EndsWith(' four') -and $script:logPending.Count -eq 0)

  # still blocked at exit: side file
  $lock = [IO.File]::Open($logFile, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
  try {
    Write-WorkerLog 'five'
    Close-WorkerLog
  } finally { $lock.Dispose() }
  $side = @(Get-ChildItem -LiteralPath $dir -Filter 'worker-2026-12.pending-*.log')
  Assert 'exit while blocked writes a side file' ($side.Count -eq 1 -and ([IO.File]::ReadAllText($side[0].FullName)).Contains(' five') -and $script:logPending.Count -eq 0)
  Assert 'the main log was not touched while blocked' (@(Read-Log).Count -eq 4)
} finally {
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ('{0} passed, {1} failed' -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
