# Isolated print agent for receipt-link.test.mjs (ASCII only, PS 5.1 and 7).
# Real agent code (ticket, duplicate guard, log, recovery, persistent link); fake renderer and fake printer queue:
# "paper" is one line in <Root>/paper.log. No printer, no Edari, no Supabase, no network beyond 127.0.0.1.
#   -StatusId <guid>  prints the stored status of one request (what "ssh status" answers) and exits.
param([Parameter(Mandatory)][string]$Root, [int]$RenderMs = 0, [int]$QueueMs = 0, [string]$StatusId = '')
$ErrorActionPreference = 'Stop'
$env:COMPUTERNAME = 'OZKUSER'
$dir = [IO.Path]::Combine((Split-Path -Parent (Split-Path -Parent $PSScriptRoot)), 'tools', 'cashier-reprint')
. (Join-Path $dir 'cashier-reprint-lib.ps1')
. (Join-Path $dir 'cashier-reprint-edari.ps1')
if ($StatusId) {
    $s = Get-CashierRequestStatus $Root $StatusId
    [Console]::Out.WriteLine((ConvertTo-CashierAsciiJson ([pscustomobject]@{ Status = $s.Status; Confirmation = $s.Confirmation; Host = 'OZKUSER' })))
    exit 0
}
. (Join-Path $dir 'cashier-receipt-link.ps1')
$sid = 'S-1-5-21-1111111111-2222222222-3333333333-1001'
$config = [pscustomobject]@{ agentRequesterSids = @($sid); agentPickupSeconds = 20; jobWatchSeconds = 20 }
$script:cfg = $config
$paper = Join-Path $Root 'paper.log'
function Test-Trap([string]$Name) {
    $f = Join-Path $Root $Name
    if (Test-Path -LiteralPath $f) { Remove-Item -LiteralPath $f; Stop-Process -Id $PID -Force; Start-Sleep -Seconds 5 }
}
[void](Initialize-CashierAgentFolders $Root)
[void](Restore-CashierAgentState $Root)
$print = { param($ticket, $onSpooled)
    $script:onSpooled = $onSpooled
    Invoke-CashierEdariReceiptTicket -Config $script:cfg -Root $Root -Ticket $ticket -RendererCheck { param($e) 'rhash' } `
        -Runner { param($c, $e, $p)
            Test-Trap 'die-before-paper'
            Start-Sleep -Milliseconds $RenderMs
            [IO.File]::AppendAllText($paper, ([string](Get-Content -Raw -LiteralPath $p | ConvertFrom-Json).InvoiceNumber) + "`n")
            Test-Trap 'die-after-paper'
            [pscustomobject]@{ ExitCode = 0; Output = 'JobId : 31'; TimedOut = $false } } `
        -JobWatcher { param($c, $j) if ($null -ne $script:onSpooled) { & $script:onSpooled $j }; Start-Sleep -Milliseconds $QueueMs
            if (Test-Path -LiteralPath (Join-Path $Root 'printer-error')) { 'printer_error' } else { 'spooler_completed' } }
}
$link = New-CashierLink $Root
[Console]::Out.WriteLine('agent up')
while ($true) {
    [void](Invoke-CashierAgentPass -Config $config -Root $Root -Print { throw 'no invoice tickets here' } -PrintReceipt $print -GetOwner { param($p) $sid })
    if (Test-Path -LiteralPath (Join-Path $Root 'ignore-go')) { $script:CashierLinkGoTimeoutMs = -1 }
    if ($null -ne $link) { [void](Step-CashierLink $config $link $print 200) } else { Start-Sleep -Milliseconds 200 }
}
