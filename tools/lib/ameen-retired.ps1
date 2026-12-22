# ameen-retired.ps1  (ASCII only: Windows PowerShell 5.1)
#
# The one switch that ends every operational use of Al-Ameen (owner decision 2026-12-22). Edari is the only
# accounting source. While the date below is set:
#   - accounting-domain-gate.ps1 never reports an Ameen domain as active, not even when Supabase cannot be read
#     and there is no cached answer. That case used to mean "push Ameen", a silent automatic fallback.
#   - every script that read Ameen and published to Supabase or Telegram stops at its first lines with exit 0,
#     so a task that someone enables again does nothing.
# Nothing here touches the Ameen database, its backups or its archive. Going back is a reviewed commit that
# empties the date, never a setting on the machine.
$script:OzkAmeenRetiredSince = '2026-12-22'

function Test-OzkAmeenRetired {
    param([string]$ScriptName = '')
    if ([string]::IsNullOrEmpty($script:OzkAmeenRetiredSince)) { return $false }
    if ($ScriptName) { Write-Host ('AMEEN-RETIRED since {0}: {1} did nothing (exit 0).' -f $script:OzkAmeenRetiredSince, $ScriptName) }
    return $true
}
