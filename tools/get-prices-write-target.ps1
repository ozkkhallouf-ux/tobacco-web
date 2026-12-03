# ============================================================
# get-prices-write-target.ps1
# يقرأ «من يكتب الأسعار الآن» من Supabase (migration 35: accounting_prices_write_target).
# يطبع سطراً واحداً: PRICES_WRITE_TARGET=<ameen|edari|off|legacy|error> [reason]
#   legacy : الدالة غير مطبَّقة بعد (404/PGRST202) أو لا هوية مزامنة على الجهاز ⇒ السلوك القديم.
#   error  : تعذّر التحديد مع وجود الدالة ⇒ على المنادي ألا يكتب في هذه الدورة.
#
# -Action acquire -Token T : يحجز قفل prices_write لدورة أمين واحدة (accounting_prices_ameen_lease_acquire).
#   PRICES_LEASE=granted fence=N | denied <reason> target=<t> | legacy <reason> | error <reason>
# -Action release -Token T : يحرّر القفل بعد التطبيق.
#   PRICES_LEASE=released | not_released | legacy <reason> | error <reason>
# لا يرمي استثناء ولا يطبع أي سر.
# ============================================================
param(
    [string]$EnvFile = "$PSScriptRoot\.env",
    [int]$TimeoutSec = 15,
    [ValidateSet('target', 'acquire', 'release')][string]$Action = 'target',
    [string]$Token = '',
    [int]$TtlSeconds = 900
)

$prefix = if ($Action -eq 'target') { 'PRICES_WRITE_TARGET' } else { 'PRICES_LEASE' }
function Out-Target([string]$Value, [string]$Reason = "") {
    $line = "$prefix=$Value"
    if ($Reason) { $line += " $($Reason -replace '[\r\n]+', ' ')" }
    Write-Output $line
}
if ($Action -ne 'target' -and ($Token.Length -lt 8 -or $Token.Length -gt 100)) { Out-Target "error" "token_required"; exit 0 }

try {
    if (Test-Path -LiteralPath $EnvFile) {
        Get-Content -LiteralPath $EnvFile | Where-Object { $_ -match '^\s*[^#].+=.+' } | ForEach-Object {
            $parts = $_ -split '=', 2
            [Environment]::SetEnvironmentVariable($parts[0].Trim(), ($parts[1] -replace '\s+#.*$', '').Trim().Trim('"').Trim("'"))
        }
    }
    $url = if ($env:SUPABASE_URL) { $env:SUPABASE_URL.TrimEnd('/') } else { "https://dyxbirfpxeocqffnfdeb.supabase.co" }
    $apiKey = $env:TOBACCO_SUPABASE_PUBLIC_KEY
    $email = $env:TOBACCO_SYNC_EMAIL
    $pass = $env:TOBACCO_SYNC_PASSWORD
    if (-not ($apiKey -and $email -and $pass)) { Out-Target "legacy" "no_sync_identity"; exit 0 }

    $authBody = @{ email = $email; password = $pass } | ConvertTo-Json
    $auth = Invoke-RestMethod -Method Post -Uri "$url/auth/v1/token?grant_type=password" `
        -Headers @{ apikey = $apiKey } -ContentType "application/json; charset=utf-8" `
        -Body ([Text.Encoding]::UTF8.GetBytes($authBody)) -TimeoutSec $TimeoutSec
    if (-not $auth.access_token) { Out-Target "error" "authentication_failed"; exit 0 }

    $rpc = switch ($Action) {
        'acquire' { @{ Name = 'accounting_prices_ameen_lease_acquire'; Body = (@{ p_token = $Token; p_ttl_seconds = $TtlSeconds } | ConvertTo-Json -Compress) } }
        'release' { @{ Name = 'accounting_prices_ameen_lease_release'; Body = (@{ p_token = $Token } | ConvertTo-Json -Compress) } }
        default { @{ Name = 'accounting_prices_write_target'; Body = '{}' } }
    }
    try {
        $value = Invoke-RestMethod -Method Post -Uri "$url/rest/v1/rpc/$($rpc.Name)" -Headers @{
            apikey = $apiKey
            Authorization = "Bearer $($auth.access_token)"
            "Content-Profile" = "public"
            "Accept-Profile" = "public"
        } -ContentType "application/json; charset=utf-8" -Body $rpc.Body -TimeoutSec $TimeoutSec
    } catch {
        $status = 0
        try { $status = [int]$_.Exception.Response.StatusCode } catch { }
        $detail = [string]$_.ErrorDetails.Message
        if ($status -eq 404 -or $detail -match 'PGRST202') { Out-Target "legacy" "rpc_not_deployed"; exit 0 }
        Out-Target "error" "rpc_http_$status"
        exit 0
    }
    if ($Action -eq 'acquire') {
        if ($null -ne $value -and $value.granted -eq $true -and $null -ne $value.fence) { Out-Target "granted" "fence=$([long]$value.fence)" }
        elseif ($null -ne $value -and $value.granted -eq $false) { Out-Target "denied" ("$([string]$value.reason) target=$([string]$value.target)") }
        else { Out-Target "error" "unexpected_value" }
    } elseif ($Action -eq 'release') {
        if ($value -eq $true) { Out-Target "released" } elseif ($value -eq $false) { Out-Target "not_released" } else { Out-Target "error" "unexpected_value" }
    } else {
        $v = ([string]$value).Trim().Trim('"').ToLowerInvariant()
        if ($v -in @('ameen', 'edari', 'off')) { Out-Target $v } else { Out-Target "error" "unexpected_value" }
    }
} catch {
    Out-Target "error" ($_.Exception.GetType().Name)
}
exit 0
