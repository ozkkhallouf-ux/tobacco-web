#Requires -Version 5.1
# ============================================================
# set-accounting-worker-secret.ps1  (ASCII only: Windows PowerShell 5.1)
#
# PROPOSED. Run by the owner himself on OZK2026, as LOQ, in a normal
# (non-elevated) window. It creates the accounting worker identity file
# that tools/edari-write/run-edari-price-worker.ps1 (and the other Edari
# workers) read:
#     C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env
# Keys: TOBACCO_SUPABASE_PUBLIC_KEY, ACCOUNTING_WORKER_EMAIL,
#       ACCOUNTING_WORKER_PASSWORD
#
# Safety:
#   - The password is typed by the owner (Read-Host -AsSecureString). It is
#     never printed, logged, or passed on a command line.
#   - Before anything is written the identity is proven against Supabase:
#     sign-in must return the registered worker user id and the role
#     accounting_worker, and the price feed (read-only RPC, migration 36)
#     must answer. Wrong identity => nothing is written.
#   - The file ACL is reduced to LOQ only (inheritance removed).
#   - An existing file is never overwritten without -Replace.
#   - Registering this identity enables nothing: every Edari worker stays
#     idle until the owner switches a domain and creates its flag file.
#
# Usage:
#   .\tools\edari-write\set-accounting-worker-secret.ps1            # create
#   .\tools\edari-write\set-accounting-worker-secret.ps1 -Verify    # prove an existing file, write nothing
#   .\tools\edari-write\set-accounting-worker-secret.ps1 -Replace   # replace after proving the new identity
# Rollback: delete the env file (workers then refuse to start).
# ============================================================
param(
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\secrets\accounting-worker.env',
    [string]$ExpectedUserId = 'b9466417-ffc9-4449-89c8-c5ac522230fa',
    [switch]$Verify,
    [switch]$Replace
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2.0

if ($env:COMPUTERNAME -ne 'OZK2026') { throw 'run this on OZK2026 only.' }
if ($env:USERNAME -ne 'LOQ') { throw 'run this as LOQ (the scheduled workers run as LOQ).' }

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$configJs = Join-Path $repoRoot 'src\config.js'
if (-not (Test-Path -LiteralPath $configJs -PathType Leaf)) { throw "missing $configJs" }
$configText = [IO.File]::ReadAllText($configJs)
$urlMatch = [regex]::Match($configText, 'https://[a-z0-9]+\.supabase\.co')
$keyMatch = [regex]::Match($configText, 'sb_publishable_[A-Za-z0-9_]+')
if (-not $urlMatch.Success -or -not $keyMatch.Success) { throw 'cannot read the Supabase URL / publishable key from src/config.js' }
$supabaseUrl = $urlMatch.Value
$publicKey = $keyMatch.Value

function Read-EnvValues([string]$Path) {
    $values = @{}
    foreach ($raw in [IO.File]::ReadAllLines($Path)) {
        $l = $raw.Trim()
        if ($l -eq '' -or $l.StartsWith('#')) { continue }
        $i = $l.IndexOf('=')
        if ($i -lt 1) { continue }
        $values[$l.Substring(0, $i).Trim()] = $l.Substring($i + 1).Trim().Trim('"')
    }
    return $values
}

# Proves email/password belong to the registered worker. Returns a short
# result line; throws on any mismatch. Never returns or prints the token.
function Test-WorkerIdentity([string]$Email, [string]$Password, [string]$ApiKey) {
    $headers = @{ apikey = $ApiKey; 'Content-Type' = 'application/json' }
    $body = @{ email = $Email; password = $Password } | ConvertTo-Json -Compress
    try {
        $auth = Invoke-RestMethod -Method Post -Uri "$supabaseUrl/auth/v1/token?grant_type=password" -Headers $headers -Body $body
    } catch {
        throw 'sign-in failed (wrong email or password, or no network). Nothing was written.'
    }
    $uid = [string]$auth.user.id
    $role = [string]$auth.user.app_metadata.role
    if ($uid -ne $ExpectedUserId) { throw "signed-in user is not the registered accounting worker. Nothing was written." }
    if ($role -ne 'accounting_worker') { throw "signed-in user role is '$role', expected accounting_worker. Nothing was written." }
    $rpcHeaders = @{
        apikey = $ApiKey
        Authorization = 'Bearer ' + [string]$auth.access_token
        'Content-Type' = 'application/json'
        'Accept-Profile' = 'public'
        'Content-Profile' = 'public'
    }
    try {
        $feed = @(Invoke-RestMethod -Method Post -Uri "$supabaseUrl/rest/v1/rpc/accounting_edari_price_feed" -Headers $rpcHeaders -Body '{}')
    } catch {
        throw 'the worker signed in but the price feed (migration 36) refused it. Nothing was written.'
    } finally {
        $auth = $null; $rpcHeaders = $null
    }
    return ('identity OK: worker user, role accounting_worker, price feed rows {0}' -f $feed.Count)
}

if ($Verify) {
    if (-not (Test-Path -LiteralPath $EnvFile -PathType Leaf)) { throw "env file not found: $EnvFile" }
    $v = Read-EnvValues $EnvFile
    foreach ($k in @('TOBACCO_SUPABASE_PUBLIC_KEY', 'ACCOUNTING_WORKER_EMAIL', 'ACCOUNTING_WORKER_PASSWORD')) {
        if (-not $v.ContainsKey($k) -or [string]::IsNullOrEmpty($v[$k])) { throw "env file is missing $k" }
    }
    Write-Output (Test-WorkerIdentity $v['ACCOUNTING_WORKER_EMAIL'] $v['ACCOUNTING_WORKER_PASSWORD'] $v['TOBACCO_SUPABASE_PUBLIC_KEY'])
    $acl = Get-Acl -LiteralPath $EnvFile
    $who = @($acl.Access | ForEach-Object { [string]$_.IdentityReference }) | Sort-Object -Unique
    Write-Output ('file ACL: {0}; inheritance protected: {1}' -f ($who -join ', '), $acl.AreAccessRulesProtected)
    $v = $null
    exit 0
}

if ((Test-Path -LiteralPath $EnvFile) -and -not $Replace) {
    throw "env file already exists: $EnvFile (use -Verify to prove it, or -Replace to replace it)."
}

$email = (Read-Host 'Accounting worker email').Trim()
if ($email -notmatch '^[^@\s]+@[^@\s]+\.[^@\s]+$') { throw 'invalid email.' }
$secure = Read-Host 'Accounting worker password (hidden)' -AsSecureString
$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
try {
    $plain = [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)
    if ([string]::IsNullOrEmpty($plain)) { throw 'empty password.' }
    if ($plain.Contains("`n") -or $plain.Contains("`r")) { throw 'password must be a single line.' }

    Write-Output (Test-WorkerIdentity $email $plain $publicKey)

    $dir = Split-Path -Parent $EnvFile
    if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir -Force | Out-Null }
    $tmp = $EnvFile + '.tmp'
    if (Test-Path -LiteralPath $tmp) { Remove-Item -LiteralPath $tmp -Force }
    New-Item -ItemType File -Path $tmp -Force | Out-Null

    # LOQ only, before any secret byte is written.
    $acl = New-Object System.Security.AccessControl.FileSecurity
    $acl.SetAccessRuleProtection($true, $false)
    $me = [Security.Principal.WindowsIdentity]::GetCurrent().User
    $rule = New-Object System.Security.AccessControl.FileSystemAccessRule($me, 'FullControl', 'Allow')
    $acl.AddAccessRule($rule)
    Set-Acl -LiteralPath $tmp -AclObject $acl

    $content = "# accounting worker identity (OZK2026). Never commit, print or copy.`r`n" +
        "TOBACCO_SUPABASE_PUBLIC_KEY=$publicKey`r`n" +
        "ACCOUNTING_WORKER_EMAIL=$email`r`n" +
        "ACCOUNTING_WORKER_PASSWORD=$plain`r`n"
    [IO.File]::WriteAllText($tmp, $content, (New-Object System.Text.UTF8Encoding($false)))
    $content = $null
    Move-Item -LiteralPath $tmp -Destination $EnvFile -Force
    Set-Acl -LiteralPath $EnvFile -AclObject $acl
} finally {
    if ($bstr -ne [IntPtr]::Zero) { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
    $plain = $null
}

Write-Output "written: $EnvFile (LOQ only). Prove it any time with -Verify."
