# Edari driver lab isolation guards under Windows PowerShell 5.1 (ASCII only).
# No NexusDB, no driver, no network: connection strings are only built (never opened), configs and backups are
# temporary files. Proves:
#   * without OZK_EDARI_LAB the connection layer behaves exactly as before (16000/edari2026 still built);
#   * with OZK_EDARI_LAB=1 it refuses port 16000, alias edari2026, non ozk_sandbox_* aliases, non-sandbox data
#     paths, the owner's ProgramData config, and selects odbc/adonet from the lab config file only;
#   * the lab entry points refuse production secrets, the live port/alias, other hosts, unverified backups,
#     and strip secrets from child processes.

$ErrorActionPreference = 'Stop'
# Expected-failure child runs write to stderr; PS 5.1 turns 2>&1 stderr into a terminating error under 'Stop',
# so those calls run in a child scope with 'Continue' (exit code still checked via $LASTEXITCODE).
$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$conn = Join-Path $repoRoot 'tools\edari-read\edari-connection.ps1'
$readLib = Join-Path $repoRoot 'tools\edari-read\edari-read-lib.ps1'
$labDir = Join-Path $repoRoot 'tools\edari-lab'
$psExe = Join-Path $PSHOME 'powershell.exe'

$script:pass = 0
$script:fail = 0
function Assert($Name, [bool]$Condition) {
  if ($Condition) { $script:pass++; Write-Host "PASS $Name" }
  else { $script:fail++; Write-Host "FAIL $Name" -ForegroundColor Red }
}
function Throws([scriptblock]$Block, [string]$Pattern = '') {
  try { & $Block | Out-Null; return $false } catch { return ($Pattern -eq '' -or $_.Exception.Message -match $Pattern) }
}

foreach ($n in @('OZK_EDARI_LAB', 'OZK_EDARI_LAB_CONNECTION_CONFIG')) { Remove-Item -Path ("Env:" + $n) -ErrorAction SilentlyContinue }
$tmp = Join-Path ([IO.Path]::GetTempPath()) ('edari-lab-test-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmp -Force | Out-Null
$utf8 = New-Object System.Text.UTF8Encoding($false)
function Write-Text([string]$Path, [string]$Text) { [IO.File]::WriteAllText($Path, $Text, $utf8) }

try {
  # 1) Default behaviour (no lab env): unchanged strings, nothing refused that was allowed before.
  . $conn
  $live = New-EdariConnString -Port 16000 -Alias 'edari2026'
  Assert 'default: live string unchanged' ($live -ceq 'DRIVER={Devart ODBC Driver for NexusDB};Server=127.0.0.1;Port=16000;Database=edari2026')
  Assert 'default: embedded string unchanged' ((New-EdariConnString -DataPath 'C:\OZK-MIG\x\sandbox-a\db') -ceq 'DRIVER={Devart ODBC Driver for NexusDB};Database=C:\OZK-MIG\x\sandbox-a\db')
  Assert 'default: lab guard is a no-op' (-not (Throws { Assert-EdariLabTarget -Port 16000 -Alias 'edari2026' }))
  Assert 'default: -ConfigPath override refused outside lab mode' (Throws { Use-EdariConnectionConfig -ConfigPath $conn } 'only allowed under OZK_EDARI_LAB=1')
  Assert 'default: still loopback only' (Throws { New-EdariConnString -ServerHost '10.0.0.1' -Port 16000 -Alias 'edari2026' } 'loopback')
  # Training company isolation (owner 2026-12-07): never reachable by the live tools, lab or not.
  Assert 'training: alias edari_train refused on live port' (Throws { New-EdariConnString -Port 16000 -Alias 'edari_train' } 'training company refused')
  Assert 'training: alias EDARI-TRAINING refused' (Throws { New-EdariConnString -Port 16000 -Alias 'EDARI-TRAINING' } 'training company refused')
  Assert 'training: other port too' (Throws { New-EdariConnString -Port 16100 -Alias 'ozk_train_copy' } 'training company refused')
  Assert 'training: embedded path refused' (Throws { New-EdariConnString -DataPath 'C:\OZK-MIG\x\sandbox-a\edari_train' } 'training company refused')
  # A year that is not in fiscal-years.json: a registered company year stops being unknown the day it is activated.
  Assert 'live port: unknown alias refused' (Throws { New-EdariConnString -Port 16000 -Alias 'edari2099' } 'not a live company alias')
  Assert 'live port: live alias case-insensitive' ((New-EdariConnString -Port 16000 -Alias 'EDARI2026') -match 'Database=EDARI2026')

  # Provider native DLL folder: first on this process PATH, once, nothing else lost.
  $pathBefore = $env:PATH
  Add-EdariProviderSearchPath -AssemblyPath (Join-Path $tmp 'NexusDB.ADOProvider.dll')
  Add-EdariProviderSearchPath -AssemblyPath (Join-Path $tmp 'NexusDB.ADOProvider.dll')
  Assert 'adonet: provider folder is first on the process PATH, once' ($env:PATH -ceq ([IO.Path]::GetFullPath($tmp) + ';' + $pathBefore))
  $env:PATH = $pathBefore

  # 2) Lab mode with an odbc lab config.
  $odbcCfg = Join-Path $tmp 'odbc.edari-connection.json'
  Write-Text $odbcCfg '{ "schema": "ozk.edari-connection.v1", "provider": "odbc" }'
  $env:OZK_EDARI_LAB = '1'
  $env:OZK_EDARI_LAB_CONNECTION_CONFIG = $odbcCfg
  . $conn
  Assert 'lab: port 16000 refused' (Throws { New-EdariConnString -Port 16000 -Alias 'ozk_sandbox_lab' } 'port 16000')
  Assert 'lab: alias edari2026 refused' (Throws { New-EdariConnString -Port 16100 -Alias 'edari2026' } 'edari2026')
  Assert 'lab: alias EDARI2026 refused' (Throws { New-EdariConnString -Port 16100 -Alias 'EDARI2026' } 'edari2026')
  Assert 'lab: any live company year refused' (Throws { New-EdariConnString -Port 16100 -Alias 'edari2027' } 'live alias edari2027')
  Assert 'lab: other alias refused' (Throws { New-EdariConnString -Port 16100 -Alias 'other_alias' } 'ozk_sandbox_')
  Assert 'lab: upper-case sandbox alias refused' (Throws { New-EdariConnString -Port 16100 -Alias 'OZK_SANDBOX_LAB' } 'ozk_sandbox_')
  $sb = New-EdariConnString -Port 16100 -Alias 'ozk_sandbox_lab'
  Assert 'lab: sandbox server string' ($sb -ceq 'DRIVER={Devart ODBC Driver for NexusDB};Server=127.0.0.1;Port=16100;Database=ozk_sandbox_lab')
  Assert 'lab: live data folder refused' (Throws { New-EdariConnString -DataPath 'C:\Edari429\data' } 'sandbox copy')
  Assert 'lab: OZK-MIG without sandbox refused' (Throws { New-EdariConnString -DataPath 'C:\OZK-MIG\edari-lab\copy\data' } 'sandbox copy')
  Assert 'lab: sandbox path naming edari2026 refused' (Throws { New-EdariConnString -DataPath 'C:\OZK-MIG\edari-lab\sandbox-1\edari2026' } 'live Edari folders')
  Assert 'lab: sandbox data path accepted' ((New-EdariConnString -DataPath 'C:\OZK-MIG\edari-lab\sandbox-1\data') -ceq 'DRIVER={Devart ODBC Driver for NexusDB};Database=C:\OZK-MIG\edari-lab\sandbox-1\data')
  Assert 'lab: connection object refuses port 16000' (Throws { New-EdariDbConnection -ConnectionString 'DRIVER={Devart ODBC Driver for NexusDB};Server=127.0.0.1;Port=16000;Database=ozk_sandbox_lab' -NoOpen } 'port 16000')
  Assert 'lab: connection object refuses edari2026' (Throws { New-EdariDbConnection -ConnectionString 'DRIVER={Devart ODBC Driver for NexusDB};Server=127.0.0.1;Port=16100;Database=edari2026' -NoOpen } 'live alias')
  $c = New-EdariDbConnection -ConnectionString $sb -NoOpen
  Assert 'lab: sandbox connection object built, not opened' ($c -is [System.Data.Common.DbConnection] -and $c.State -eq 'Closed')
  $c.Dispose()

  # The read lib builds its own ODBC string: guarded as well.
  . $readLib
  Assert 'lab: read lib refuses port 16000' (Throws { New-EdariConnectionString -Alias 'ozk_sandbox_lab' -Port 16000 } 'port 16000')
  Assert 'lab: read lib refuses edari2026' (Throws { New-EdariConnectionString -Alias 'edari2026' -Port 16100 } 'edari2026')
  Assert 'lab: read lib sandbox string' ((New-EdariConnectionString -Alias 'ozk_sandbox_lab' -Port 16100) -ceq $sb)

  # 3) adonet selected per run by the lab config file only (dummy assembly path, never loaded here).
  $dll = Join-Path $tmp 'Fake.Provider.dll'
  Write-Text $dll 'not a real assembly'
  $adoCfg = Join-Path $tmp 'adonet.edari-connection.json'
  $ado = [ordered]@{ schema = 'ozk.edari-connection.v1'; provider = 'adonet'; adonet = [ordered]@{ assemblyPath = $dll; connectionType = 'Fake.Provider.Connection'; connectionTemplate = 'Server={server};Port={port};Alias={alias}'; parameterPrefix = '@' } }
  Write-Text $adoCfg (ConvertTo-Json -InputObject $ado -Depth 4)
  $sel = Use-EdariConnectionConfig -ConfigPath $adoCfg
  Assert 'lab: -ConfigPath selects adonet' ($sel.provider -eq 'adonet')
  Assert 'lab: adonet sandbox string from the template' ((New-EdariConnString -Port 16100 -Alias 'ozk_sandbox_lab') -ceq 'Server=127.0.0.1;Port=16100;Alias=ozk_sandbox_lab')
  Assert 'lab: adonet refuses port 16000' (Throws { New-EdariConnString -Port 16000 -Alias 'ozk_sandbox_lab' } 'port 16000')
  Assert 'lab: adonet refuses edari2026' (Throws { New-EdariConnString -Port 16100 -Alias 'edari2026' } 'edari2026')
  Assert 'lab: adonet named parameters' ((Convert-EdariSqlParameters -Sql "SELECT 1 FROM File13n WHERE Num = ? AND Name1 <> '?'") -ceq "SELECT 1 FROM File13n WHERE Num = @p0 AND Name1 <> '?'")

  # 3b) Official NexusDB provider behaviour proven on the sandbox (2026-12-07): ':' prefix, dates as text in
  #     CAST(... AS TIMESTAMP), embedded sandbox copies through embeddedTemplate.
  $ado2Cfg = Join-Path $tmp 'adonet2.edari-connection.json'
  $ado2 = [ordered]@{ schema = 'ozk.edari-connection.v1'; provider = 'adonet'; adonet = [ordered]@{ assemblyPath = $dll; connectionType = 'Fake.Provider.Connection'; connectionTemplate = ''; embeddedTemplate = 'ServerType=Embedded;Database={path}'; parameterPrefix = ':'; dateParameters = 'text-cast' } }
  Write-Text $ado2Cfg (ConvertTo-Json -InputObject $ado2 -Depth 4)
  $null = Use-EdariConnectionConfig -ConfigPath $ado2Cfg
  Assert 'lab: adonet embedded string from embeddedTemplate' ((New-EdariConnString -DataPath 'C:\OZK-MIG\edari-lab\sandbox-1\data') -ceq 'ServerType=Embedded;Database=C:\OZK-MIG\edari-lab\sandbox-1\data')
  Assert 'lab: adonet embedded still sandbox only' (Throws { New-EdariConnString -DataPath 'C:\Edari429\data' } 'sandbox copy')
  Assert 'lab: adonet without connectionTemplate refuses a server alias' (Throws { New-EdariConnString -Port 16100 -Alias 'ozk_sandbox_lab' } 'connectionTemplate')
  $d = [datetime]'2026-12-03 10:20:30'
  Assert 'lab: date mark cast as text' ((Convert-EdariSqlParameters -Sql 'SELECT 1 FROM File15n WHERE Num = ? AND Mdate > ?' -Parameters @(5, $d)) -ceq 'SELECT 1 FROM File15n WHERE Num = :p0 AND Mdate > CAST(:p1 AS TIMESTAMP)')
  Assert 'lab: no cast without -Parameters' ((Convert-EdariSqlParameters -Sql 'SELECT 1 FROM File15n WHERE Mdate > ?') -ceq 'SELECT 1 FROM File15n WHERE Mdate > :p0')
  $cmd = (New-Object System.Data.Odbc.OdbcCommand)
  Add-EdariDbParameter -Command $cmd -Value $d
  Assert 'lab: date value sent as text' ($cmd.Parameters[0].Value -ceq '2026-12-03 10:20:30' -and $cmd.Parameters[0].ParameterName -eq 'p0')
  # Build 334 reads CommandTimeout 1..30 as seconds and 31+ as milliseconds: adonet always gets milliseconds.
  $tc = New-Object System.Data.SqlClient.SqlCommand
  Set-EdariCommandTimeout -Command $tc -Seconds 60
  Assert 'lab: adonet timeout 60 s sent as 60000 ms' ($tc.CommandTimeout -eq 60000)
  Set-EdariCommandTimeout -Command $tc -Seconds 1
  Assert 'lab: adonet timeout 1 s sent as 1000 ms' ($tc.CommandTimeout -eq 1000)
  Set-EdariCommandTimeout -Command $tc -Seconds 0
  Assert 'lab: adonet timeout 0 stays no-limit' ($tc.CommandTimeout -eq 0)
  Assert 'lab: timeout above a day refused' (Throws { Set-EdariCommandTimeout -Command $tc -Seconds 86401 } 'out of range')
  Assert 'lab: negative timeout refused' (Throws { Set-EdariCommandTimeout -Command $tc -Seconds -1 } 'out of range')
  $oc = New-Object System.Data.Odbc.OdbcCommand
  Set-EdariCommandTimeout -Command $oc -Seconds 60
  Assert 'lab: odbc command keeps seconds even under adonet config' ($oc.CommandTimeout -eq 60)
  $ado2.adonet.embeddedTemplate = ''
  Write-Text $ado2Cfg (ConvertTo-Json -InputObject $ado2 -Depth 4)
  Assert 'lab: adonet needs one template' (Throws { Use-EdariConnectionConfig -ConfigPath $ado2Cfg } 'connectionTemplate .{1,40} or embeddedTemplate')

  # 3c) SECURITY (2026-12-07 incident): a provider whose failure message dumps the process environment.
  #     The canary must never come out of the connection layer; the error is cut and scrubbed.
  $leakDll = Join-Path $tmp 'Leaky.Provider.dll'
  Add-Type -OutputAssembly $leakDll -OutputType Library -ReferencedAssemblies System.Data -TypeDefinition @'
using System; using System.Data; using System.Data.Common; using System.Collections;
namespace Leaky {
  public class LeakyConnection : DbConnection {
    string cs = "";
    public override string ConnectionString { get { return cs; } set { cs = value; } }
    public override string Database { get { return ""; } }
    public override string DataSource { get { return ""; } }
    public override string ServerVersion { get { return "0"; } }
    public override ConnectionState State { get { return ConnectionState.Closed; } }
    public override void ChangeDatabase(string n) {}
    public override void Close() {}
    public override void Open() {
      var sb = new System.Text.StringBuilder("Unable to load ADOServerConnectorV4_64.dll. Process environment:\n");
      foreach (DictionaryEntry e in Environment.GetEnvironmentVariables()) sb.Append(e.Key).Append('=').Append(e.Value).Append('\n');
      throw new InvalidOperationException(sb.ToString());
    }
    protected override DbTransaction BeginDbTransaction(IsolationLevel l) { throw new NotSupportedException(); }
    protected override DbCommand CreateDbCommand() { throw new NotSupportedException(); }
  }
}
'@
  $leakCfg = Join-Path $tmp 'leaky.edari-connection.json'
  Write-Text $leakCfg (ConvertTo-Json -Depth 4 -InputObject ([ordered]@{ schema = 'ozk.edari-connection.v1'; provider = 'adonet'; adonet = [ordered]@{ assemblyPath = $leakDll; connectionType = 'Leaky.LeakyConnection'; connectionTemplate = 'Server={server};Port={port};Alias={alias}'; parameterPrefix = ':' } }))
  $null = Use-EdariConnectionConfig -ConfigPath $leakCfg
  $canary = 'canary-' + [Guid]::NewGuid().ToString('N')
  $env:OZK_TEST_GITHUB_TOKEN = $canary
  $env:SOMETHING_UNRELATED = 'canary2-' + [Guid]::NewGuid().ToString('N')
  $msg = ''
  try { $null = New-EdariDbConnection -ConnectionString (New-EdariConnString -Port 16100 -Alias 'ozk_sandbox_lab') } catch { $msg = $_.Exception.Message }
  Assert 'security: open failure rethrown by the layer' ($msg -match '^edari connection: open failed: ')
  Assert 'security: credential-like variable value masked' ($msg -notmatch [regex]::Escape($canary))
  Assert 'security: provider text cut' ($msg.Length -le 500)
  Assert 'security: no multi-line dump' ($msg -notmatch "`n")
  Remove-Item Env:OZK_TEST_GITHUB_TOKEN; Remove-Item Env:SOMETHING_UNRELATED
  $t = Protect-EdariErrorText ("x`nAPI_KEY=abc123secret;Password=p4ss`nline3`nline4`nline5")
  Assert 'security: NAME=value of credential names masked' ($t -notmatch 'abc123secret' -and $t -notmatch 'p4ss')
  Assert 'security: first lines only' ($t -notmatch 'line4')

  $sel = Use-EdariConnectionConfig -ConfigPath $odbcCfg
  Assert 'lab: -ConfigPath back to odbc' ($sel.provider -eq 'odbc')
  $tc2 = New-Object System.Data.SqlClient.SqlCommand
  Set-EdariCommandTimeout -Command $tc2 -Seconds 60
  Assert 'lab: odbc config keeps timeout in seconds' ($tc2.CommandTimeout -eq 60)

  # 4) Lab mode without a lab config: the owner's ProgramData file is never used.
  Remove-Item Env:OZK_EDARI_LAB_CONNECTION_CONFIG
  . $conn
  Assert 'lab: owner config path refused' (Throws { New-EdariConnString -Port 16100 -Alias 'ozk_sandbox_lab' } 'owner connection config')

  # 5) Leaving lab mode restores the old behaviour.
  Remove-Item Env:OZK_EDARI_LAB
  . $conn
  Assert 'default again: live string built' ((New-EdariConnString -Port 16000 -Alias 'edari2026') -ceq $live)

  # 6) Lab config validation.
  . (Join-Path $labDir 'edari-lab-lib.ps1')
  $example = Read-EdariLabConfig -Path (Join-Path $labDir 'lab.config.example.json')
  Assert 'config: example parses' ($example.target.port -eq 16100 -and $example.target.alias -eq 'ozk_sandbox_lab')
  Assert 'config: example adonet not ready (owner fills it)' (-not $example.adonet.ready -and $example.adonet.reason -match 'assemblyPath')
  $base = [IO.File]::ReadAllText((Join-Path $labDir 'lab.config.example.json'), [Text.Encoding]::UTF8)
  function Test-Config([string]$Text) { $p = Join-Path $tmp ('cfg-' + [Guid]::NewGuid().ToString('N') + '.json'); Write-Text $p $Text; return $p }
  Assert 'config: port 16000 refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"port": 16100', '"port": 16000')) } '16000')
  Assert 'config: alias edari2026 refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"alias": "ozk_sandbox_lab"', '"alias": "edari2026"')) } 'edari2026')
  Assert 'config: other alias refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"alias": "ozk_sandbox_lab"', '"alias": "prod_copy"')) } 'ozk_sandbox_')
  Assert 'config: non-loopback refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"serverHost": "127.0.0.1"', '"serverHost": "192.168.1.5"')) } 'loopback')
  Assert 'config: output outside C:\OZK-MIG\edari-lab refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace 'C:\\\\OZK-MIG\\\\edari-lab\\\\runs', 'C:\\ProgramData\\OZK\\runs')) } 'outputDir')
  Assert 'config: adonet template naming 16000 refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"connectionTemplate": null', '"connectionTemplate": "Server={server};Port=16000;Alias={alias}"')) } 'live server')
  $emb = $base -replace '"mode": "server"', '"mode": "embedded"'
  Assert 'config: embedded path outside sandbox refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($emb -replace '"embeddedDataPath": null', '"embeddedDataPath": "C:\\Edari429\\data"')) } 'embeddedDataPath')
  $embOk = Read-EdariLabConfig -Path (Test-Config ($emb -replace '"embeddedDataPath": null', '"embeddedDataPath": "C:\\OZK-MIG\\edari-lab\\sandbox-1\\data"'))
  Assert 'config: embedded sandbox accepted' ($embOk.target.mode -eq 'embedded')
  Assert 'config: partial producer inputs refused' (Throws { Read-EdariLabConfig -Path (Test-Config ($base -replace '"identity": null', '"identity": "C:\\OZK-MIG\\edari-lab\\id.json"')) } 'go together')

  # 7) Environment guard.
  $env:SUPABASE_URL = 'https://example.invalid'
  Assert 'env: SUPABASE_* refused' (Throws { Assert-EdariLabEnvironment -AllowOtherHost } 'SUPABASE_URL')
  Remove-Item Env:SUPABASE_URL
  $env:TOBACCO_SUPABASE_PUBLIC_KEY = 'x'
  Assert 'env: TOBACCO_SUPABASE_* refused' (Throws { Assert-EdariLabEnvironment -AllowOtherHost } 'TOBACCO_SUPABASE_PUBLIC_KEY')
  Remove-Item Env:TOBACCO_SUPABASE_PUBLIC_KEY
  $env:ACCOUNTING_WORKER_EMAIL = 'x'
  Assert 'env: ACCOUNTING_WORKER_* refused' (Throws { Assert-EdariLabEnvironment -AllowOtherHost } 'ACCOUNTING_WORKER_EMAIL')
  Remove-Item Env:ACCOUNTING_WORKER_EMAIL
  $env:TELEGRAM_BOT_TOKEN = 'x'
  Assert 'env: TELEGRAM_* refused' (Throws { Assert-EdariLabEnvironment -AllowOtherHost } 'TELEGRAM_BOT_TOKEN')
  Remove-Item Env:TELEGRAM_BOT_TOKEN
  if ($env:COMPUTERNAME -ne 'OZK2026') { Assert 'env: other host refused without -AllowOtherHost' (Throws { Assert-EdariLabEnvironment } 'refused on host') }
  Assert-EdariLabEnvironment -AllowOtherHost
  Assert 'env: lab mode set by the entry guard' ($env:OZK_EDARI_LAB -eq '1')
  Remove-Item Env:OZK_EDARI_LAB

  # 8) Children: secrets stripped, lab variables set.
  $env:TOBACCO_SYNC_PASSWORD = 'secret'
  $env:SUPABASE_SERVICE_KEY = 'secret'
  # Names the old deny-list did not know (2026-12-07 incident): the allowlist removes them all.
  $env:GITHUB_TOKEN = 'secret'; $env:ANTHROPIC_API_KEY = 'secret'; $env:SLACK_BOT_TOKEN = 'secret'; $env:AMEEN_SQL_CONNECTION_STRING = 'secret'; $env:ZZ_ANY_OTHER = 'secret'
  $probe = Join-Path $tmp 'probe.ps1'
  Write-Text $probe "Get-ChildItem Env: | ForEach-Object { `$_.Name + '=' + `$_.Value }"
  $r = Invoke-EdariLabPowerShell -Script $probe -ProviderConfig $odbcCfg -SampleMs 100 -TimeoutSeconds 120
  Remove-Item Env:TOBACCO_SYNC_PASSWORD
  Remove-Item Env:SUPABASE_SERVICE_KEY
  foreach ($n in @('GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'SLACK_BOT_TOKEN', 'AMEEN_SQL_CONNECTION_STRING', 'ZZ_ANY_OTHER')) { Remove-Item -Path ("Env:" + $n) }
  Assert 'child: ran' ($r.exitCode -eq 0)
  Assert 'child: no value "secret" reaches the child' ($r.stdout -notmatch '(?m)=secret\r?$')
  $childNames = @(([string]$r.stdout -split "`r?`n") | Where-Object { $_ -match '^[^=]+=' } | ForEach-Object { ($_ -split '=', 2)[0] })
  $outside = @($childNames | Where-Object { $_ -notmatch $script:EdariLabChildEnvAllow -and $_ -notmatch '^OZK_EDARI_LAB(_CONNECTION_CONFIG)?$' -and $_ -notmatch '^(PSExecutionPolicyPreference)$' })
  Assert ('child: only allowlisted variables (' + ($outside -join ',') + ')') ($outside.Count -eq 0)
  Assert 'child: OZK_EDARI_LAB=1' ($r.stdout -match '(?m)^OZK_EDARI_LAB=1\r?$')
  Assert 'child: lab provider config passed' ($r.stdout -match ('(?m)^OZK_EDARI_LAB_CONNECTION_CONFIG=' + [regex]::Escape($odbcCfg)))
  Assert 'child: TOBACCO_SYNC_PASSWORD stripped' ($r.stdout -notmatch '(?mi)^TOBACCO_SYNC_PASSWORD=')
  Assert 'child: SUPABASE_SERVICE_KEY stripped' ($r.stdout -notmatch '(?mi)^SUPABASE_SERVICE_KEY=')
  Assert 'child: resources sampled' ($null -ne $r.cpuMs -and $r.wallMs -gt 0)
  Assert 'arg quoting: spaces and trailing backslash' ((ConvertTo-EdariLabArg 'C:\a b\') -ceq '"C:\a b\\"')
  Assert 'arg quoting: plain' ((ConvertTo-EdariLabArg 'ozk_sandbox_lab') -ceq 'ozk_sandbox_lab')

  # 9) Backup manifest verification + prepare-sandbox -VerifyOnly (writes nothing).
  $bk = Join-Path $tmp 'backup'
  New-Item -ItemType Directory -Path $bk -Force | Out-Null
  Write-Text (Join-Path $bk 'File13n.nx1') 'items'
  Write-Text (Join-Path $bk 'File11n.nx1') 'accounts'
  $files = @(Get-ChildItem -LiteralPath $bk -File | ForEach-Object { [ordered]@{ path = $_.Name; sha256 = (Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash; bytes = $_.Length } })
  $man = Join-Path $tmp 'backup.manifest.json'
  Write-Text $man (ConvertTo-Json -InputObject ([ordered]@{ schema = 'ozk.edari-backup-manifest.v1'; files = $files }) -Depth 4)
  Assert 'manifest: verified backup ok' ((Test-EdariLabBackupManifest -BackupPath $bk -ManifestPath $man).ok)
  $labCfg = Test-Config (($base -replace 'C:\\\\OZK-MIG\\\\edari-lab\\\\source\\\\edari-backup\.manifest\.json', ($man -replace '\\', '\\')) -replace 'C:\\\\OZK-MIG\\\\edari-lab\\\\source\\\\edari-backup', ($bk -replace '\\', '\\'))
  & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'prepare-sandbox.ps1') -ConfigPath $labCfg -VerifyOnly -AllowOtherHost | Out-Null
  Assert 'prepare: -VerifyOnly passes on a verified backup' ($LASTEXITCODE -eq 0)
  Write-Text (Join-Path $bk 'extra.tmp') 'x'
  $v = Test-EdariLabBackupManifest -BackupPath $bk -ManifestPath $man
  Assert 'manifest: unlisted file refused' (-not $v.ok -and (@($v.problems) -join ';') -match 'not in manifest')
  Remove-Item -LiteralPath (Join-Path $bk 'extra.tmp')
  Write-Text (Join-Path $bk 'File13n.nx1') 'items changed'
  $v = Test-EdariLabBackupManifest -BackupPath $bk -ManifestPath $man
  Assert 'manifest: changed file refused' (-not $v.ok -and (@($v.problems) -join ';') -match 'sha256 mismatch')
  & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'prepare-sandbox.ps1') -ConfigPath $labCfg -VerifyOnly -AllowOtherHost 2>&1 | Out-Null }
  Assert 'prepare: tampered backup refused' ($LASTEXITCODE -ne 0)
  Remove-Item -LiteralPath (Join-Path $bk 'File11n.nx1')
  $v = Test-EdariLabBackupManifest -BackupPath $bk -ManifestPath $man
  Assert 'manifest: missing file refused' (-not $v.ok -and (@($v.problems) -join ';') -match 'missing: File11n')

  # 10) Runner dry run: guards and plan only, nothing opened or written.
  $out = & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'Invoke-EdariLab.ps1') -ConfigPath (Join-Path $labDir 'lab.config.example.json') -DryRun -AllowOtherHost
  Assert 'runner: dry run exits 0' ($LASTEXITCODE -eq 0)
  $plan = ($out -join "`n") | ConvertFrom-Json
  Assert 'runner: plan lists odbc only until adonet is configured' ((@($plan.providers) -join ',') -eq 'odbc' -and -not $plan.adonetReady)
  Assert 'runner: connection-layer self-test ran' (@($plan.guardSelfTest).Count -eq 4)
  & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'Invoke-EdariLab.ps1') -ConfigPath (Test-Config ($base -replace '"port": 16100', '"port": 16000')) -DryRun -AllowOtherHost 2>&1 | Out-Null }
  Assert 'runner: port 16000 config refused' ($LASTEXITCODE -ne 0)
  & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'Invoke-EdariLab.ps1') -ConfigPath (Test-Config ($base -replace '"alias": "ozk_sandbox_lab"', '"alias": "edari2026"')) -DryRun -AllowOtherHost 2>&1 | Out-Null }
  Assert 'runner: edari2026 config refused' ($LASTEXITCODE -ne 0)
  $env:TELEGRAM_CHAT_ID = 'x'
  & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'Invoke-EdariLab.ps1') -ConfigPath (Join-Path $labDir 'lab.config.example.json') -DryRun -AllowOtherHost 2>&1 | Out-Null }
  Assert 'runner: refused with TELEGRAM_* in the environment' ($LASTEXITCODE -ne 0)
  Remove-Item Env:TELEGRAM_CHAT_ID
  if ($env:COMPUTERNAME -ne 'OZK2026') {
    & { $ErrorActionPreference = 'Continue'; & $psExe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $labDir 'Invoke-EdariLab.ps1') -ConfigPath (Join-Path $labDir 'lab.config.example.json') -DryRun 2>&1 | Out-Null }
    Assert 'runner: other host refused without -AllowOtherHost' ($LASTEXITCODE -ne 0)
  }

  # 10b) PS 5.1 pitfalls in the lab helpers (found running the write suite on OZK2026, 2026-12-06).
  $jf = Join-Path $tmp 'rewrite.json'
  Write-EdariLabJson -Path $jf -Object ([ordered]@{ n = 1 })
  Assert 'json: second write over an existing file (File.Replace with a real null)' (-not (Throws { Write-EdariLabJson -Path $jf -Object ([ordered]@{ n = 2 }) }))
  Assert 'json: rewritten content' (([IO.File]::ReadAllText($jf) | ConvertFrom-Json).n -eq 2)
  Assert 'json: no temp file left' (-not (Test-Path -LiteralPath ($jf + '.tmp')))
  Assert 'json array: [] has no elements' (@(ConvertFrom-EdariLabJsonArray '[]').Count -eq 0)
  Assert 'json array: one card' (@(ConvertFrom-EdariLabJsonArray '[{"Num":"0005"}]').Count -eq 1)
  Assert 'json array: two cards' (@(ConvertFrom-EdariLabJsonArray '[{"Num":"1"},{"Num":"2"}]').Count -eq 2)
  Assert 'json array: element fields' ((@(ConvertFrom-EdariLabJsonArray '[{"Num":"0005"}]')[0]).Num -eq '0005')
  Assert 'runner: Read-LabCards uses the array helper' ([IO.File]::ReadAllText((Join-Path $labDir 'Invoke-EdariLab.ps1')) -match 'return @\(ConvertFrom-EdariLabJsonArray')

  # 11) Lab scripts reference only lab, read and write tools (no printer, Telegram or Supabase scripts).
  $allowed = @('edari-lab-lib.ps1', 'edari-connection.ps1', 'edari-read-lib.ps1', 'edari-snapshot.ps1', 'edari-price-write.ps1', 'lab-soak-worker.ps1', 'prepare-sandbox.ps1', 'Invoke-EdariLab.ps1', 'inspect-adonet-provider.ps1')
  foreach ($f in @(Get-ChildItem -LiteralPath $labDir -Filter '*.ps1')) {
    $text = [IO.File]::ReadAllText($f.FullName)
    $refs = @([regex]::Matches($text, '[A-Za-z0-9_.-]+\.ps1') | ForEach-Object { $_.Value } | Sort-Object -Unique)
    $bad = @($refs | Where-Object { $allowed -notcontains $_ })
    Assert ("static: " + $f.Name + " references lab/read/write scripts only") ($bad.Count -eq 0)
    Assert ("static: " + $f.Name + " is ASCII") (-not ($text -match '[^\x00-\x7F]'))
  }
} finally {
  foreach ($n in @('OZK_TEST_GITHUB_TOKEN', 'SOMETHING_UNRELATED', 'GITHUB_TOKEN', 'ANTHROPIC_API_KEY', 'SLACK_BOT_TOKEN', 'AMEEN_SQL_CONNECTION_STRING', 'ZZ_ANY_OTHER', 'OZK_EDARI_LAB', 'OZK_EDARI_LAB_CONNECTION_CONFIG', 'SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'TOBACCO_SYNC_PASSWORD', 'TELEGRAM_CHAT_ID', 'TELEGRAM_BOT_TOKEN', 'ACCOUNTING_WORKER_EMAIL', 'TOBACCO_SUPABASE_PUBLIC_KEY')) { Remove-Item -Path ("Env:" + $n) -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $tmp -Recurse -Force -ErrorAction SilentlyContinue
}

Write-Host ("{0} passed, {1} failed" -f $script:pass, $script:fail)
if ($script:fail -gt 0) { exit 1 }
exit 0
