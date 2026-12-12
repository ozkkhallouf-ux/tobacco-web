#Requires -Version 5.1
# Broker action "task-control": Restart/Start/Stop/Enable/Disable ONE scheduled task
# whose exact name is in the catalogue enum. It never edits a task's action,
# trigger, principal or credentials, and never creates or deletes a task.
param(
    [Parameter(Mandatory = $true)][string]$TaskName,
    [Parameter(Mandatory = $true)][string]$Operation
)
$ErrorActionPreference = 'Stop'
$tasks = @(Get-ScheduledTask | Where-Object { $_.TaskName -ceq $TaskName })
if ($tasks.Count -ne 1) { Write-Output ('expected exactly one task named "' + $TaskName + '", found ' + $tasks.Count); exit 2 }
$t = $tasks[0]
function Show-State([string]$Label) {
    $cur = Get-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName
    $info = Get-ScheduledTaskInfo -TaskPath $t.TaskPath -TaskName $t.TaskName
    Write-Output ($Label + ': state=' + $cur.State + ' lastRun=' + $info.LastRunTime.ToString('s') + ' lastResult=' + $info.LastTaskResult)
}
Show-State 'before'
switch ($Operation) {
    'Start'   { Start-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName }
    'Stop'    { Stop-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName }
    'Enable'  { Enable-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName | Out-Null }
    'Disable' { Disable-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName | Out-Null }
    'Restart' {
        Stop-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName
        $deadline = (Get-Date).AddSeconds(60)
        while ((Get-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName).State -eq 'Running') {
            if ((Get-Date) -gt $deadline) { Write-Output 'task did not stop within 60s'; exit 3 }
            Start-Sleep -Seconds 2
        }
        Start-ScheduledTask -TaskPath $t.TaskPath -TaskName $t.TaskName
    }
    default { Write-Output ('unknown operation ' + $Operation); exit 2 }
}
Start-Sleep -Seconds 3
Show-State 'after'
exit 0
