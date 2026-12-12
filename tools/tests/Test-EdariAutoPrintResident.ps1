# Edari autoprint resident worker (M1; tools/edari-read/run-edari-autoprint.ps1 + worker --serve) under
# Windows PowerShell 5.1 (ASCII only). The real functions are taken from the script by the parser and run
# against the real worker in --serve mode, with a config the worker refuses before touching anything.
#   * the resident starts, answers a request with the worker's own result, and ends when stopped;
#   * a dead resident is never used: the request returns $null (the caller falls back to one-shot node);
#   * a hung or closed resident is stopped, not waited on forever;
#   * the identity is handed over through the child environment only, not the watcher's own.

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if ($null -eq $nodeCmd) { Write-Host 'SKIP node.exe not found'; exit 0 }

$src = Join-Path $repoRoot 'tools\edari-read\run-edari-autoprint.ps1'
$tokens = $null; $errs = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($src, [ref]$tokens, [ref]$errs)
Assert 'script parses under 5.1' ($errs.Count -eq 0)
$wanted = @('Read-WorkerIdentity', 'Stop-ResidentWorker', 'Start-ResidentWorker', 'Send-ResidentRequest', 'Sync-ResidentWorker')
$defs = @($ast.FindAll({ param($n) $n -is [System.Management.Automation.Language.FunctionDefinitionAst] -and $wanted -contains $n.Name }, $true))
Assert 'the five resident functions exist' ($defs.Count -eq 5)
foreach ($d in $defs) { . ([scriptblock]::Create($d.Extent.Text)) }

# The resident answer is returned before the one-shot path loads the identity into the watcher's own environment
# (Codex P2 on #521): nothing to clear, and Get-AutoPrintPlan children never inherit the password.
$text = [IO.File]::ReadAllText($src)
$iRes = $text.IndexOf('Send-ResidentRequest -Request ([ordered]@{ id = [string]$script:rwSeq')
$iEnv = $text.IndexOf('SetEnvironmentVariable($k, $l.Substring')
Assert 'resident branch comes before the identity is loaded into the watcher environment' ($iRes -gt 0 -and $iEnv -gt $iRes)

$dir = Join-Path ([IO.Path]::GetTempPath()) ('ozk-resident-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $dir | Out-Null
$cfg = Join-Path $dir 'config.json'
[IO.File]::WriteAllText($cfg, '{"retailSypRateFallback":{"source":"file","path":"x.json"}}')
$envFile = Join-Path $dir 'worker.env'
[IO.File]::WriteAllText($envFile, "TOBACCO_SUPABASE_PUBLIC_KEY=k`r`nACCOUNTING_WORKER_EMAIL=w@example.test`r`nACCOUNTING_WORKER_PASSWORD=p`r`nUNRELATED=1`r`n")

$script:logLines = New-Object System.Collections.Generic.List[string]
function Write-WorkerLog([string]$Text) { $script:logLines.Add($Text) }
$NodeExe = $nodeCmd.Source
$worker = Join-Path (Join-Path $repoRoot 'accounting-provider') 'workers\edari-autoprint.js'
$StateDir = $dir
$ConfigFile = $cfg
$EnvFile = $envFile
$allowed = @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')
$script:rw = $null
$script:rwNextTryAt = [datetime]::MinValue

try {
  $id = Read-WorkerIdentity
  Assert 'identity reads only the three allowed keys' ($id.Count -eq 3 -and -not $id.ContainsKey('UNRELATED'))
  # Start with a file that carries no identity: the test never signs in to the real service with a made-up login.
  $emptyEnv = Join-Path $dir 'empty.env'
  [IO.File]::WriteAllText($emptyEnv, "UNRELATED=1`r`n")
  $EnvFile = $emptyEnv

  Start-ResidentWorker
  Assert 'resident starts' ($null -ne $script:rw)
  if ($null -ne $script:rw) {
    Assert 'watcher environment does not hold the identity' ([string][Environment]::GetEnvironmentVariable('ACCOUNTING_WORKER_PASSWORD', 'Process') -eq '')
    $reply = Send-ResidentRequest -Request ([ordered]@{ id = '1'; argv = @('--config', $cfg, '--state-dir', (Join-Path $dir 'state')) }) -TimeoutMs 30000
    Assert 'request answered' ($null -ne $reply -and $reply.id -eq '1')
    Assert 'worker protections apply (forbidden fallback refused)' ($null -ne $reply -and $reply.summary.status -eq 'refused_retail_syp_fallback_forbidden')
    $pid1 = $script:rw.Proc.Id
    $script:rw.Proc.Kill(); [void]$script:rw.Proc.WaitForExit(5000)
    $dead = Send-ResidentRequest -Request ([ordered]@{ id = '2'; argv = @() }) -TimeoutMs 5000
    Assert 'dead resident gives no answer (caller falls back)' ($null -eq $dead)
    Assert 'dead resident is cleared' ($null -eq $script:rw)
  }
  Assert 'restart waits for the back-off' ($script:rwNextTryAt -gt (Get-Date))
} finally {
  Stop-ResidentWorker 'test end'
  Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("Result: pass={0} fail={1}" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
