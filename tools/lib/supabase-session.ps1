# supabase-session.ps1 - ends a Supabase Auth session opened by a short-lived script (2026-12-30).
#
# Every password sign-in creates a row in auth.sessions that nothing removes on its own. The scheduled scripts
# signed in every minute and exited without signing out, so 789,000 sessions accumulated.
#
# Close-OzkSupabaseSession: POST /auth/v1/logout?scope=local, i.e. this session only (never the other sessions of the
# same account). Best effort: never throws, never prints, never changes the caller's result. ASCII only, no secrets.

function Close-OzkSupabaseSession {
    param([string]$Url, [string]$ApiKey, [string]$AccessToken, [int]$TimeoutSec = 5)
    if (-not ($Url -and $ApiKey -and $AccessToken)) { return }
    try {
        Invoke-RestMethod -Method Post -Uri ($Url.TrimEnd('/') + '/auth/v1/logout?scope=local') `
            -Headers @{ apikey = $ApiKey; Authorization = ('Bearer ' + $AccessToken) } -TimeoutSec $TimeoutSec | Out-Null
    } catch { }
}
