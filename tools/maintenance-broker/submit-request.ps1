#Requires -Version 5.1
# ============================================================
# submit-request.ps1 - drop ONE maintenance request into the broker inbox (non-admin).
#
#   powershell -NoProfile -File submit-request.ps1 -Action task-control `
#       -Param @{ TaskName = 'TOBACCO Ameen Sync'; Operation = 'Restart' } `
#       -Reason 'PR #500 deployed; restart reader' -Wait 180
#
# The requester can only CREATE a file in inbox\ (no read of other requests, no
# delete, no rename). It never runs anything itself; the broker (SYSTEM) validates
# the request against the closed catalogue and the pinned action hashes.
# Exit codes: 0 OK, 1 REJECT/FAIL/TIMEOUT, 4 no result within -Wait.
# ============================================================
[CmdletBinding()]
param(
    [Parameter(Mandatory = $true)][string]$Action,
    [hashtable]$Param = @{},
    [Parameter(Mandatory = $true)][string]$Reason,
    [string]$RequestedBy = '',
    [int]$Wait = 0,
    [string]$Root = ''
)
$ErrorActionPreference = 'Stop'
if (-not $Root) { $Root = Join-Path $env:ProgramData 'OZK-TOBACCO\Maintenance' }
if (-not $RequestedBy) { $RequestedBy = $env:USERNAME }
$id = [guid]::NewGuid().ToString()
$params = [ordered]@{}
foreach ($k in ($Param.Keys | Sort-Object)) { $params[[string]$k] = [string]$Param[$k] }
$body = [ordered]@{ schema = 1; id = $id; action = $Action; params = [pscustomobject]$params; reason = $Reason; requestedBy = $RequestedBy }
$path = Join-Path (Join-Path $Root 'inbox') ($id + '.json')
[IO.File]::WriteAllText($path, ([pscustomobject]$body | ConvertTo-Json -Depth 4), (New-Object System.Text.UTF8Encoding($false)))
Write-Output ('submitted id=' + $id)
if ($Wait -le 0) { exit 0 }
$result = Join-Path (Join-Path $Root 'results') ($id + '.json')
$deadline = (Get-Date).AddSeconds($Wait)
while ((Get-Date) -lt $deadline) {
    if (Test-Path -LiteralPath $result) {
        Start-Sleep -Milliseconds 300
        $r = Get-Content -LiteralPath $result -Raw | ConvertFrom-Json
        Write-Output ('outcome=' + $r.outcome + ' detail=' + $r.detail + ' exit=' + $r.exitCode)
        if ($r.stdoutTail) { Write-Output '--- stdout (tail) ---'; Write-Output $r.stdoutTail }
        if ($r.stderrTail) { Write-Output '--- stderr (tail) ---'; Write-Output $r.stderrTail }
        if ($r.outcome -eq 'OK') { exit 0 }
        exit 1
    }
    Start-Sleep -Seconds 5
}
Write-Output ('no result yet for ' + $id + ' (broker runs every minute; check results\' + $id + '.json)')
exit 4
