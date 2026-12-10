#Requires -Version 5.1
# ============================================================
# broker.ps1 - OZK Maintenance Broker (reference copy)
#
# Runs ONLY from C:\ProgramData\OZK-TOBACCO\Maintenance\ (Administrators/SYSTEM
# write, everyone else read), started every minute by the scheduled task
# "OZK Maintenance Broker" as SYSTEM. A merge to main never changes the
# installed copy (same trust model as tools/deploy-gate).
#
# What it is:   a closed catalogue of named maintenance actions that need
#               elevation (deploy gate modes, restart of listed tasks,
#               component install from the approved windows-production tree).
# What it is NOT: a command runner. There is no "command", "script" or
#               free-text field anywhere in a request. Unknown action,
#               unknown parameter, value outside its enum/pattern => REJECT.
#
# Request (JSON file dropped by a non-admin account into inbox\):
#   { "schema": 1, "id": "<8-64 [A-Za-z0-9-]>", "action": "<catalogue id>",
#     "params": { "<name>": "<value>" }, "reason": "<1-300 chars>",
#     "requestedBy": "<free label, audit only>" }
#
# Before running an action the broker checks, in order:
#   host name == catalogue.expectedHost, no paused.flag, request shape,
#   duplicate id, action file inside actions\ and its SHA256 == pins.json.
# A request file older than MaxRequestAgeMinutes is REJECTed as STALE (an old
# queued request never runs later by surprise). After catalogue
# maxConsecutiveFailures (default 3) FAIL/TIMEOUT results in a row the broker
# writes paused.flag itself (safe stop) until the owner removes it.
# Every decision (RUN/OK/FAIL/TIMEOUT/REJECT) is appended to audit.jsonl
# with a hash chain (prev = SHA256 of the previous line), and the outcome is
# written to results\<id>.json (readable by the requester).
# ============================================================
[CmdletBinding()]
param(
    [string]$Root = '',
    [switch]$LibraryOnly,
    [int]$MaxRequests = 5,
    [string]$PowerShellExe = '',
    [int]$MinFileAgeSeconds = 3,
    [int]$MaxRequestAgeMinutes = 15
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:IdPattern = '^[A-Za-z0-9-]{8,64}$'
$script:MaxRequestBytes = 16384

function Get-BrokerPaths([string]$BrokerRoot) {
    $r = [IO.Path]::GetFullPath($BrokerRoot).TrimEnd('\', '/')
    return [pscustomobject]@{
        Root       = $r
        Inbox      = Join-Path $r 'inbox'
        Done       = Join-Path $r 'done'
        Results    = Join-Path $r 'results'
        Actions    = Join-Path $r 'actions'
        Catalog    = Join-Path $r 'catalog.json'
        Pins       = Join-Path $r 'pins.json'
        Audit      = Join-Path $r 'audit.jsonl'
        Lock       = Join-Path $r 'broker.lock'
        State      = Join-Path $r 'broker-state.json'
        PausedFlag = Join-Path $r 'paused.flag'
    }
}

function Read-BrokerJson([string]$Path) {
    if (-not (Test-Path -LiteralPath $Path)) { return $null }
    $raw = [IO.File]::ReadAllText($Path)
    if ([string]::IsNullOrWhiteSpace($raw)) { return $null }
    return ($raw | ConvertFrom-Json)
}

function Write-BrokerJson([string]$Path, $Object) {
    $tmp = "$Path.tmp"
    [IO.File]::WriteAllText($tmp, ($Object | ConvertTo-Json -Depth 8), $script:Utf8NoBom)
    Move-Item -LiteralPath $tmp -Destination $Path -Force
}

function Get-TextSha256([string]$Text) {
    $sha = [Security.Cryptography.SHA256]::Create()
    try { $bytes = $sha.ComputeHash($script:Utf8NoBom.GetBytes($Text)) } finally { $sha.Dispose() }
    return (($bytes | ForEach-Object { $_.ToString('x2') }) -join '')
}

function Get-FileSha256([string]$Path) {
    return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
}

function Get-HasProperty($Object, [string]$Name) {
    if ($null -eq $Object) { return $false }
    return [bool]($Object.PSObject.Properties[$Name])
}

function Write-BrokerAudit($Paths, [hashtable]$Record) {
    $prev = ''
    if (Test-Path -LiteralPath $Paths.Audit) {
        $last = Get-Content -LiteralPath $Paths.Audit -Tail 1 -Encoding UTF8
        if ($last) { $prev = Get-TextSha256 ([string]$last) }
    }
    $Record['ts'] = (Get-Date).ToUniversalTime().ToString('o')
    $Record['host'] = $env:COMPUTERNAME
    $Record['prev'] = $prev
    $line = ([pscustomobject]$Record | ConvertTo-Json -Depth 6 -Compress)
    [IO.File]::AppendAllText($Paths.Audit, $line + [Environment]::NewLine, $script:Utf8NoBom)
}

# Returns @{ ok; reason; actionId; action; args }. Never throws on bad input.
function Test-BrokerRequest($Request, $Catalog) {
    $fail = { param($r) return @{ ok = $false; reason = $r; actionId = ''; action = $null; args = @() } }
    if ($null -eq $Request) { return (& $fail 'EMPTY_REQUEST') }
    foreach ($k in $Request.PSObject.Properties.Name) {
        if (@('schema', 'id', 'action', 'params', 'reason', 'requestedBy') -notcontains $k) { return (& $fail ('UNKNOWN_FIELD:' + $k)) }
    }
    if (-not (Get-HasProperty $Request 'schema') -or [string]$Request.schema -ne '1') { return (& $fail 'BAD_SCHEMA') }
    if (-not (Get-HasProperty $Request 'id') -or [string]$Request.id -cnotmatch $script:IdPattern) { return (& $fail 'BAD_ID') }
    if (-not (Get-HasProperty $Request 'reason')) { return (& $fail 'MISSING_REASON') }
    $reason = [string]$Request.reason
    if ($reason.Length -lt 1 -or $reason.Length -gt 300) { return (& $fail 'BAD_REASON') }
    if (-not (Get-HasProperty $Request 'action')) { return (& $fail 'MISSING_ACTION') }
    $actionId = [string]$Request.action
    if ($actionId -cnotmatch '^[a-z0-9-]{3,40}$') { return (& $fail 'BAD_ACTION_ID') }
    if (-not (Get-HasProperty $Catalog.actions $actionId)) { return (& $fail ('UNKNOWN_ACTION:' + $actionId)) }
    $action = $Catalog.actions.$actionId
    if ((Get-HasProperty $action 'enabled') -and -not [bool]$action.enabled) { return (& $fail ('ACTION_DISABLED:' + $actionId)) }

    $given = @{}
    if ((Get-HasProperty $Request 'params') -and $null -ne $Request.params) {
        if ($Request.params -isnot [pscustomobject]) { return (& $fail 'BAD_PARAMS') }
        foreach ($p in $Request.params.PSObject.Properties) { $given[$p.Name] = $p.Value }
    }
    $specs = @{}
    if (Get-HasProperty $action 'params') { foreach ($p in $action.params.PSObject.Properties) { $specs[$p.Name] = $p.Value } }
    foreach ($name in $given.Keys) {
        if (-not $specs.ContainsKey($name)) { return (& $fail ('UNKNOWN_PARAM:' + $name)) }
    }
    $argv = New-Object System.Collections.Generic.List[string]
    foreach ($name in ($specs.Keys | Sort-Object)) {
        $spec = $specs[$name]
        if ($name -cnotmatch '^[A-Za-z][A-Za-z0-9]{0,30}$') { return (& $fail ('BAD_PARAM_NAME_IN_CATALOG:' + $name)) }
        $required = (Get-HasProperty $spec 'required') -and [bool]$spec.required
        if (-not $given.ContainsKey($name)) {
            if ($required) { return (& $fail ('MISSING_PARAM:' + $name)) }
            continue
        }
        $value = $given[$name]
        if ($value -isnot [string]) { return (& $fail ('PARAM_NOT_STRING:' + $name)) }
        $max = 200
        if (Get-HasProperty $spec 'maxLength') { $max = [int]$spec.maxLength }
        if ($value.Length -lt 1 -or $value.Length -gt $max) { return (& $fail ('PARAM_LENGTH:' + $name)) }
        # Defence in depth: values never carry quoting, shell or control characters.
        if ($value -match '["''`$;&|<>\r\n\t\x00]') { return (& $fail ('PARAM_FORBIDDEN_CHAR:' + $name)) }
        $matched = $false
        if (Get-HasProperty $spec 'enum') {
            foreach ($e in @($spec.enum)) { if ([string]$e -ceq $value) { $matched = $true } }
        } elseif (Get-HasProperty $spec 'pattern') {
            $matched = $value -cmatch ('^(?:' + [string]$spec.pattern + ')$')
        } else {
            return (& $fail ('PARAM_WITHOUT_RULE_IN_CATALOG:' + $name))
        }
        if (-not $matched) { return (& $fail ('PARAM_NOT_ALLOWED:' + $name)) }
        $argv.Add('-' + $name)
        $argv.Add($value)
    }
    return @{ ok = $true; reason = ''; actionId = $actionId; action = $action; args = $argv.ToArray() }
}

function Resolve-BrokerActionScript($Paths, $Action) {
    $rel = [string]$Action.script
    if ([string]::IsNullOrWhiteSpace($rel) -or $rel -match '\.\.' -or [IO.Path]::IsPathRooted($rel)) { return $null }
    $full = [IO.Path]::GetFullPath((Join-Path $Paths.Actions $rel))
    if (-not $full.StartsWith($Paths.Actions + [IO.Path]::DirectorySeparatorChar, [StringComparison]::OrdinalIgnoreCase)) { return $null }
    if (-not (Test-Path -LiteralPath $full -PathType Leaf)) { return $null }
    return $full
}

function Invoke-BrokerAction($Paths, [string]$Id, [hashtable]$Checked, $Pins, [string]$Exe) {
    $actionId = $Checked.actionId
    $scriptPath = Resolve-BrokerActionScript $Paths $Checked.action
    if (-not $scriptPath) { return @{ outcome = 'REJECT'; detail = 'ACTION_SCRIPT_MISSING'; exitCode = $null; sha = '' } }
    $sha = Get-FileSha256 $scriptPath
    $pinned = ''
    if ($null -ne $Pins -and (Get-HasProperty $Pins 'actions') -and (Get-HasProperty $Pins.actions $actionId)) { $pinned = ([string]$Pins.actions.$actionId).ToLowerInvariant() }
    if (-not $pinned -or $pinned -ne $sha) { return @{ outcome = 'REJECT'; detail = 'PIN_MISMATCH'; exitCode = $null; sha = $sha } }

    $timeout = 600
    if (Get-HasProperty $Checked.action 'timeoutSeconds') { $timeout = [int]$Checked.action.timeoutSeconds }
    $out = Join-Path $Paths.Results ($Id + '.out.log')
    $err = Join-Path $Paths.Results ($Id + '.err.log')
    $argList = @('-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ('"' + $scriptPath + '"'))
    foreach ($a in $Checked.args) { $argList += ('"' + $a + '"') }
    $proc = Start-Process -FilePath $Exe -ArgumentList $argList -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
    # PS 5.1: without touching Handle before the process ends, ExitCode reads as $null afterwards.
    $null = $proc.Handle
    if (-not $proc.WaitForExit($timeout * 1000)) {
        try { $proc.Kill() } catch { Write-Verbose ('kill after timeout failed: ' + $_.Exception.Message) }
        return @{ outcome = 'TIMEOUT'; detail = ('killed after ' + $timeout + 's'); exitCode = $null; sha = $sha }
    }
    $proc.WaitForExit()
    $code = $proc.ExitCode
    if ($null -eq $code) { return @{ outcome = 'FAIL'; detail = 'exit code unavailable'; exitCode = $null; sha = $sha } }
    if ($code -eq 0) { return @{ outcome = 'OK'; detail = ''; exitCode = $code; sha = $sha } }
    return @{ outcome = 'FAIL'; detail = ('exit ' + $code); exitCode = $code; sha = $sha }
}

function Get-LogTail([string]$Path, [int]$Lines = 40) {
    if (-not (Test-Path -LiteralPath $Path)) { return '' }
    return ((Get-Content -LiteralPath $Path -Tail $Lines -Encoding UTF8) -join "`n")
}

function Complete-BrokerRequest($Paths, [string]$Id, [string]$File, [hashtable]$Result, [string]$ActionId, [string]$Reason, [string]$RequestedBy, [string]$Started) {
    $record = @{ event = 'request'; id = $Id; action = $ActionId; outcome = $Result.outcome; detail = $Result.detail; exitCode = $Result.exitCode; scriptSha256 = $Result.sha; reason = $Reason; requestedBy = $RequestedBy }
    Write-BrokerAudit $Paths $record
    if ($Id -cmatch $script:IdPattern) {
        Write-BrokerJson (Join-Path $Paths.Results ($Id + '.json')) ([pscustomobject]@{
            id = $Id; action = $ActionId; outcome = $Result.outcome; detail = $Result.detail; exitCode = $Result.exitCode
            startedAt = $Started; finishedAt = (Get-Date).ToUniversalTime().ToString('o')
            stdoutTail = (Get-LogTail (Join-Path $Paths.Results ($Id + '.out.log')))
            stderrTail = (Get-LogTail (Join-Path $Paths.Results ($Id + '.err.log')))
        })
    }
    $target = Join-Path $Paths.Done ((Get-Date).ToUniversalTime().ToString('yyyyMMddTHHmmssfff') + '-' + [IO.Path]::GetFileName($File))
    Move-Item -LiteralPath $File -Destination $target -Force
}

# Safe stop: consecutive FAIL/TIMEOUT counter; OK resets it, REJECT leaves it as is.
# Returns $true when the broker has just paused itself.
function Update-BrokerFailureStreak($Paths, $Catalog, [string]$Outcome) {
    if ($Outcome -ne 'OK' -and $Outcome -ne 'FAIL' -and $Outcome -ne 'TIMEOUT') { return $false }
    $limit = 3
    if (Get-HasProperty $Catalog 'maxConsecutiveFailures') { $limit = [int]$Catalog.maxConsecutiveFailures }
    $streak = 0
    $state = Read-BrokerJson $Paths.State
    if ($null -ne $state -and (Get-HasProperty $state 'consecutiveFailures')) { $streak = [int]$state.consecutiveFailures }
    if ($Outcome -eq 'OK') { $streak = 0 } else { $streak++ }
    Write-BrokerJson $Paths.State ([pscustomobject]@{ consecutiveFailures = $streak; updatedAt = (Get-Date).ToUniversalTime().ToString('o') })
    if ($limit -gt 0 -and $streak -ge $limit) {
        [IO.File]::WriteAllText($Paths.PausedFlag, ('auto-paused after ' + $streak + ' consecutive failures at ' + (Get-Date).ToUniversalTime().ToString('o')), $script:Utf8NoBom)
        Write-BrokerAudit $Paths @{ event = 'cycle'; outcome = 'AUTO_PAUSED'; detail = ('consecutive failures: ' + $streak) }
        return $true
    }
    return $false
}

function Invoke-BrokerCycle([string]$BrokerRoot, [int]$Max = 5, [string]$Exe = '', [int]$MinAge = 3, [int]$MaxAgeMinutes = 15) {
    $paths = Get-BrokerPaths $BrokerRoot
    if (-not $Exe) { $Exe = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe' }
    foreach ($d in @($paths.Inbox, $paths.Done, $paths.Results)) { if (-not (Test-Path -LiteralPath $d)) { return 'NO_LAYOUT' } }
    $lock = $null
    try { $lock = [IO.File]::Open($paths.Lock, 'OpenOrCreate', 'ReadWrite', 'None') } catch { return 'LOCKED' }
    try {
        $catalog = Read-BrokerJson $paths.Catalog
        $pins = Read-BrokerJson $paths.Pins
        if ($null -eq $catalog -or -not (Get-HasProperty $catalog 'actions')) { Write-BrokerAudit $paths @{ event = 'cycle'; outcome = 'STOP'; detail = 'CATALOG_MISSING' }; return 'STOP' }
        if ((Get-HasProperty $catalog 'expectedHost') -and [string]$catalog.expectedHost -ne $env:COMPUTERNAME) {
            Write-BrokerAudit $paths @{ event = 'cycle'; outcome = 'STOP'; detail = ('HOST_MISMATCH:' + $env:COMPUTERNAME) }; return 'STOP'
        }
        if (Test-Path -LiteralPath $paths.PausedFlag) { return 'PAUSED' }
        $now = Get-Date
        $files = @(Get-ChildItem -LiteralPath $paths.Inbox -File | Where-Object { ($now - $_.LastWriteTime).TotalSeconds -ge $MinAge } | Sort-Object LastWriteTime | Select-Object -First $Max)
        foreach ($f in $files) {
            $started = (Get-Date).ToUniversalTime().ToString('o')
            $id = ''; $actionId = ''; $reason = ''; $by = ''
            $result = $null
            try {
                if ($f.Extension -ne '.json') { $result = @{ outcome = 'REJECT'; detail = 'NOT_JSON_FILE'; exitCode = $null; sha = '' } }
                elseif ($f.Length -gt $script:MaxRequestBytes) { $result = @{ outcome = 'REJECT'; detail = 'TOO_LARGE'; exitCode = $null; sha = '' } }
                else {
                    $req = $null
                    try { $req = [IO.File]::ReadAllText($f.FullName) | ConvertFrom-Json } catch { $req = $null }
                    if ($null -ne $req -and $req -is [pscustomobject]) {
                        if (Get-HasProperty $req 'id') { $id = [string]$req.id }
                        if (Get-HasProperty $req 'action') { $actionId = [string]$req.action }
                        if (Get-HasProperty $req 'reason') { $reason = [string]$req.reason; if ($reason.Length -gt 300) { $reason = $reason.Substring(0, 300) } }
                        if (Get-HasProperty $req 'requestedBy') { $by = [string]$req.requestedBy; if ($by.Length -gt 80) { $by = $by.Substring(0, 80) } }
                    } else { $req = $null }
                    $checked = Test-BrokerRequest $req $catalog
                    # Duplicate id first: a later request (valid or not) must never overwrite an earlier result.
                    if (($id -cmatch $script:IdPattern) -and ((Test-Path -LiteralPath (Join-Path $paths.Results ($id + '.json'))) -or (Test-Path -LiteralPath (Join-Path $paths.Results ($id + '.out.log'))))) {
                        $id = ''
                        $result = @{ outcome = 'REJECT'; detail = 'DUPLICATE_ID'; exitCode = $null; sha = '' }
                    }
                    # Parsed before the age check so the requester gets a STALE result under its own id.
                    elseif (($now - $f.LastWriteTime).TotalMinutes -gt $MaxAgeMinutes) { $result = @{ outcome = 'REJECT'; detail = 'STALE'; exitCode = $null; sha = '' } }
                    elseif (-not $checked.ok) { $result = @{ outcome = 'REJECT'; detail = $checked.reason; exitCode = $null; sha = '' } }
                    else {
                        Write-BrokerAudit $paths @{ event = 'run'; id = $id; action = $actionId; args = ($checked.args -join ' ') }
                        $result = Invoke-BrokerAction $paths $id $checked $pins $Exe
                    }
                }
            } catch {
                $result = @{ outcome = 'FAIL'; detail = ('BROKER_ERROR: ' + $_.Exception.Message); exitCode = $null; sha = '' }
            }
            if ($id -cnotmatch $script:IdPattern) { $id = '' }
            Complete-BrokerRequest $paths $id $f.FullName $result $actionId $reason $by $started
            if (Update-BrokerFailureStreak $paths $catalog $result.outcome) { return 'AUTO_PAUSED' }
        }
        return 'DONE'
    } finally {
        if ($lock) { $lock.Dispose() }
    }
}

if (-not $LibraryOnly) {
    if (-not $Root) { $Root = Join-Path $env:ProgramData 'OZK-TOBACCO\Maintenance' }
    $status = Invoke-BrokerCycle $Root $MaxRequests $PowerShellExe $MinFileAgeSeconds $MaxRequestAgeMinutes
    Write-Host ('broker: ' + $status)
}
