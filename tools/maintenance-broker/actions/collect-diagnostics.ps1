#Requires -Version 5.1
# Broker action "collect-diagnostics": READ-ONLY elevated snapshot. Writes nothing.
# Names, states and results only; never prints environment values, secrets or task credentials.
param([string]$Scope = 'tasks')
$ErrorActionPreference = 'Continue'
Write-Output ('host=' + $env:COMPUTERNAME + ' scope=' + $Scope + ' at=' + (Get-Date).ToUniversalTime().ToString('o'))
if ($Scope -eq 'tasks' -or $Scope -eq 'all') {
    Get-ScheduledTask | Where-Object { $_.TaskName -match 'TOBACCO|OZK|Ameen|Edari' } | ForEach-Object {
        $i = Get-ScheduledTaskInfo -TaskPath $_.TaskPath -TaskName $_.TaskName
        Write-Output ('task|' + $_.TaskPath + $_.TaskName + '|' + $_.State + '|' + $_.Principal.UserId + '|' + $_.Principal.RunLevel + '|last=' + $i.LastRunTime.ToString('s') + '|result=' + $i.LastTaskResult)
    }
}
if ($Scope -eq 'gate' -or $Scope -eq 'all') {
    $s = Join-Path $env:ProgramData 'OZK-TOBACCO\DeployGate\state.json'
    if (Test-Path -LiteralPath $s) { Write-Output ('gate-state|' + ((Get-Content -LiteralPath $s -Raw) -replace '\s+', ' ')) }
    $a = Join-Path $env:ProgramData 'OZK-TOBACCO\DeployGate\audit.jsonl'
    if (Test-Path -LiteralPath $a) { Get-Content -LiteralPath $a -Tail 5 | ForEach-Object { Write-Output ('gate-audit|' + $_) } }
}
exit 0
