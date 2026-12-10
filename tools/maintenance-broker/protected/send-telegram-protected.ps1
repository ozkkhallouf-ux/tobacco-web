#Requires -Version 5.1
# ============================================================
# send-telegram-protected.ps1 - drop-in for tools/send-telegram-notification.ps1 for ELEVATED
# tasks (OZK Ameen Verified Backup / Backup Health Monitor pass it as -NotifyScript).
#
# Installed by the owner into C:\ProgramData\OZK-TOBACCO\Backup\notify\ (Administrators/SYSTEM
# write only), so a non-admin account can no longer change code that runs elevated.
# Same parameters as the repo script. Differences, on purpose:
#   - reads tools\.env as DATA into a private table: it never sets process environment
#     variables (an edited .env cannot inject PATH/PSModulePath into the elevated backup);
#   - reads only SUPABASE_URL, SUPABASE_SERVICE_KEY and the sync-login fallback
#     (TOBACCO_SUPABASE_PUBLIC_KEY, TOBACCO_SYNC_EMAIL, TOBACCO_SYNC_PASSWORD), like the repo script;
#   - never runs or dot-sources any other file. Best-effort: never throws, always exit 0.
# ============================================================
param(
    [Parameter(Mandatory = $true)][string]$Message,
    [string]$EventType = 'windows',
    [string]$DedupeKey = '',
    [int]$DedupeMinutes = 60,
    [string]$EnvFile = 'C:\Users\LOQ\Documents\OZK-TOBACCO\tobacco-web\tools\.env',
    # Checks configuration only (which credential would be used, URL): no network call, nothing sent.
    [switch]$DryRun
)
try {
    $values = @{}
    if (Test-Path -LiteralPath $EnvFile) {
        foreach ($line in [IO.File]::ReadAllLines($EnvFile)) {
            if ($line -notmatch '^\s*[^#].+=.+') { continue }
            $parts = $line -split '=', 2
            $name = $parts[0].Trim()
            if (@('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'TOBACCO_SUPABASE_PUBLIC_KEY', 'TOBACCO_SYNC_EMAIL', 'TOBACCO_SYNC_PASSWORD') -notcontains $name) { continue }
            $values[$name] = ($parts[1] -replace '\s+#.*$', '').Trim().Trim('"').Trim("'")
        }
    }
    # Like the repo script: a name missing from .env falls back to the process/user environment
    # (setup-ameen-sync-env.ps1 stores them there). Read only; nothing is set.
    foreach ($name in @('SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'TOBACCO_SUPABASE_PUBLIC_KEY', 'TOBACCO_SYNC_EMAIL', 'TOBACCO_SYNC_PASSWORD')) {
        if (-not $values[$name]) { $v = [Environment]::GetEnvironmentVariable($name); if ($v) { $values[$name] = $v.Trim() } }
    }
    $url = [string]$values['SUPABASE_URL']
    if (-not $url -or $url -notmatch '^https://[a-z0-9-]+\.supabase\.co/?$') { $url = 'https://dyxbirfpxeocqffnfdeb.supabase.co' }
    $key = [string]$values['SUPABASE_SERVICE_KEY']
    $token = $key
    if ($DryRun) {
        $mode = 'none'
        if ($key) { $mode = 'service-key' } elseif ($values['TOBACCO_SUPABASE_PUBLIC_KEY'] -and $values['TOBACCO_SYNC_EMAIL'] -and $values['TOBACCO_SYNC_PASSWORD']) { $mode = 'sync-login' }
        $envSeen = Test-Path -LiteralPath $EnvFile
        if ($mode -eq 'none') { Write-Host ('TELEGRAM-NOTIFY DRYRUN NOT READY: no service key and no sync credentials (envFile found=' + $envSeen + ')') }
        else { Write-Host ('TELEGRAM-NOTIFY DRYRUN READY (' + $mode + ') host=' + ([uri]$url).Host + ' envFile found=' + $envSeen) }
        exit 0
    }
    if (-not $key) {
        $pub = [string]$values['TOBACCO_SUPABASE_PUBLIC_KEY']; $email = [string]$values['TOBACCO_SYNC_EMAIL']; $pass = [string]$values['TOBACCO_SYNC_PASSWORD']
        if (-not ($pub -and $email -and $pass)) { Write-Host 'TELEGRAM-NOTIFY SKIPPED: no service key and no sync credentials'; exit 0 }
        $auth = Invoke-RestMethod -Method Post -Uri ($url.TrimEnd('/') + '/auth/v1/token?grant_type=password') -Headers @{ apikey = $pub; Accept = 'application/json' } `
            -ContentType 'application/json; charset=utf-8' -Body (@{ email = $email; password = $pass } | ConvertTo-Json) -TimeoutSec 20
        $key = $pub
        $token = [string]$auth.access_token
        if (-not $token) { Write-Host 'TELEGRAM-NOTIFY SKIPPED: authentication failed'; exit 0 }
    }
    if ($EventType -notmatch '^[a-z0-9_]{1,40}$') { $EventType = 'windows' }
    $dedupe = $null
    if ($DedupeKey) { $dedupe = $DedupeKey }
    $body = @{ p_event_type = $EventType; p_message = $Message; p_dedupe_key = $dedupe; p_dedupe_minutes = $DedupeMinutes } | ConvertTo-Json
    $headers = @{ apikey = $key; Authorization = ('Bearer ' + $token); 'Content-Profile' = 'public'; 'Accept-Profile' = 'public' }
    Invoke-RestMethod -Method Post -Uri ($url.TrimEnd('/') + '/rest/v1/rpc/notify_telegram') -Headers $headers `
        -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($body)) -TimeoutSec 20 | Out-Null
    Write-Host ('TELEGRAM-NOTIFY OK (' + $EventType + ')')
} catch {
    Write-Host ('TELEGRAM-NOTIFY FAILED: ' + $_.Exception.Message)
}
exit 0
