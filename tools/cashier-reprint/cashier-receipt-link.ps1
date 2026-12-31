# قناة الإيصال الدائمة، جهة جهاز الطابعة (يُحمَّل بعد cashier-reprint-lib.ps1 وcashier-reprint-edari.ps1).
# عامل الطباعة المقيم يفتح اتصال TLS واحداً إلى OZK2026 ويبقيه مفتوحاً، فيصله الإيصال فوراً بدل ssh + PowerShell جديدين
# لكل فاتورة. الرسائل موثّقة في receipt-link.js.
# لا يعمل إلا بوجود <Root>\link.json: { "host", "port", "certSha256", "token" }. غيابه = السلوك السابق حرفياً.
#
# الإيصال الواصل من هنا يمر بالحراس نفسها: تذكرة حصرية في inbox ثم Invoke-CashierAgentTicket (مهلة الالتقاط،
# الحجز، القفل، السجل، الاستعادة بعد الانقطاع). ولا تُنشأ التذكرة أصلاً قبل وصول go من OZK2026.

$script:CashierLinkGoTimeoutMs = 2000
$script:CashierLinkSilenceMs = 5000
$script:CashierLinkRetryMs = 2000

# الاتصال والمصافحة في الخلفية كي لا يتأخر inbox حين يكون OZK2026 مطفأً. الشهادة تُثبَّت ببصمتها لا بسلسلة ثقة.
if (-not ("OzkReceiptLink" -as [type])) {
    Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Threading.Tasks;
public sealed class OzkReceiptLink : IDisposable {
  public StreamReader Reader; public StreamWriter Writer; TcpClient tcp; SslStream ssl;
  public static Task<OzkReceiptLink> Connect(string host, int port, string certSha256, int timeoutMs) {
    return Task.Run(() => {
      var l = new OzkReceiptLink();
      try {
        l.tcp = new TcpClient();
        l.tcp.NoDelay = true;
        if (!l.tcp.ConnectAsync(host, port).Wait(timeoutMs)) throw new TimeoutException("connect");
        l.ssl = new SslStream(l.tcp.GetStream(), false, (s, cert, chain, errors) => {
          if (cert == null) return false;
          using (var h = SHA256.Create())
            return string.Equals(BitConverter.ToString(h.ComputeHash(cert.GetRawCertData())).Replace("-", ""), certSha256, StringComparison.OrdinalIgnoreCase);
        });
        l.ssl.ReadTimeout = timeoutMs; l.ssl.WriteTimeout = timeoutMs;
        l.ssl.AuthenticateAsClient("OZK2026", null, SslProtocols.Tls12, false);
        l.Reader = new StreamReader(l.ssl, new System.Text.UTF8Encoding(false), false, 65536);
        l.Writer = new StreamWriter(l.ssl, new System.Text.UTF8Encoding(false));
        l.Writer.NewLine = "\n"; l.Writer.AutoFlush = true;
        return l;
      } catch { l.Dispose(); throw; }
    });
  }
  public void Dispose() {
    try { if (tcp != null) tcp.Close(); } catch { }
    try { if (ssl != null) ssl.Dispose(); } catch { }
  }
}
'@
}

function Read-CashierLinkConfig([string]$Root) {
    $file = Join-Path $Root "link.json"
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { return $null }
    $raw = [IO.File]::ReadAllText($file) | ConvertFrom-Json
    if ([string]$raw.host -notmatch '^[A-Za-z0-9.-]{1,253}$' -or [string]$raw.certSha256 -notmatch '^[0-9a-fA-F]{64}$' -or
        [string]$raw.token -notmatch '^[A-Za-z0-9_-]{32,256}$' -or [int]$raw.port -lt 1 -or [int]$raw.port -gt 65535) { throw "link.json غير صالح." }
    return $raw
}

function New-CashierLink([string]$Root) {
    $cfg = $null
    try { $cfg = Read-CashierLinkConfig $Root }
    catch { [void](Write-CashierReprintLog $Root ([pscustomobject]@{ event = "link_config_invalid" })) }
    if ($null -eq $cfg) { return $null }
    return [pscustomobject]@{
        Root = $Root; Config = $cfg; Connecting = $null; Conn = $null; Read = $null; Ready = $false; Offer = $null
        Heard = [Diagnostics.Stopwatch]::StartNew(); Sent = [Diagnostics.Stopwatch]::StartNew(); Tried = $null
    }
}

function Close-CashierLink($Link) {
    if ($null -eq $Link) { return }
    if ($null -ne $Link.Conn) { $Link.Conn.Dispose() }
    if ($Link.Ready) { [void](Write-CashierReprintLog $Link.Root ([pscustomobject]@{ event = "link_down" })) }
    $Link.Conn = $null; $Link.Read = $null; $Link.Ready = $false
    $Link.Offer = $null   # إيصال بلا go: يُنسى ولا يُطبع أبداً
}

function Send-CashierLink($Link, $Message) {
    if ($null -eq $Link.Conn) { return }
    try { $Link.Conn.Writer.WriteLine((ConvertTo-CashierAsciiJson $Message)); $Link.Sent.Restart() }
    catch { Close-CashierLink $Link }
}

# الإيصال المعروض: يُفحص هنا ولا يُكتب ولا يُطبع شيء.
function Receive-CashierLinkOffer($Link, $Message) {
    $request = ConvertFrom-CashierRemoteCommand ([string]$Message.cmd)
    if ($request.Verb -ne "receipt") { throw "أمر غير مسموح داخل القناة." }
    $id = ([guid]$request.RequestId).ToString()
    try {
        $json = ConvertFrom-CashierStreamPayload $request ([Convert]::FromBase64String([string]$Message.data))
        [void](Assert-CashierReceiptModel ($json | ConvertFrom-Json))
    } catch {
        Send-CashierLink $Link ([pscustomobject]@{ op = "result"; id = $id; Status = "rejected"; Message = "bad_receipt" }); return
    }
    if ((Get-CashierRequestStatus $Link.Root $id).Status -ne "not_received") {
        Send-CashierLink $Link ([pscustomobject]@{ op = "result"; id = $id; Status = "duplicate_request" }); return
    }
    $Link.Offer = [pscustomobject]@{ Id = $id; Json = $json; From = $request.From; Age = [Diagnostics.Stopwatch]::StartNew() }
    Send-CashierLink $Link ([pscustomobject]@{ op = "received"; id = $id })
}

# وصل go: تذكرة حصرية ثم الدورة المعتادة لتذكرة واحدة، والنتيجة على القناة نفسها.
# $PrintReceipt يأخذ (ticket, onSpooled) ويعيد {Status, Message, Confirmation, Timing}.
function Invoke-CashierLinkPrint($Config, $Link, $Offer, [scriptblock]$PrintReceipt) {
    $root = $Link.Root
    if ($null -eq (New-CashierAgentReceiptTicket $root $Offer.Id $Offer.From $Offer.Json)) {
        Send-CashierLink $Link ([pscustomobject]@{ op = "result"; id = $Offer.Id; Status = "duplicate_request" }); return
    }
    $script:CashierLinkCurrent = [pscustomobject]@{ Link = $Link; Id = $Offer.Id; Print = $PrintReceipt }
    $path = Join-Path (Get-CashierAgentPaths $root).Inbox (([guid]$Offer.Id).ToString("N") + ".json")
    # التذكرة كتبها هذا العامل نفسه للتو بعد توثيق المرسل بالشهادة والرمز، فالمالك المقبول هو المرسل المعتمد في الإعداد.
    $script:CashierLinkOwner = @($Config.agentRequesterSids)[0]
    [void](Invoke-CashierAgentTicket -Config $Config -Root $root -TicketPath $path -Print { throw "invoice tickets do not come from the link" } `
        -GetOwner { param($p) $script:CashierLinkOwner } `
        -PrintReceipt { param($ticket) $cur = $script:CashierLinkCurrent
            & $cur.Print $ticket { param($job) $now = $script:CashierLinkCurrent; Send-CashierLink $now.Link ([pscustomobject]@{ op = "spooled"; id = $now.Id; jobId = $job }) } })
    $r = Read-CashierAgentResult $root $Offer.Id
    if ($null -eq $r) { return }   # بلا نتيجة محفوظة ⇒ OZK2026 يسأل عن المعرّف ثم يعتبرها غير مؤكدة
    Send-CashierLink $Link ([pscustomobject]@{ op = "result"; id = $Offer.Id; Status = $r.Status; Confirmation = $r.Confirmation; Message = ""; Timing = $r.Timing })
}

# نوبة واحدة من حلقة العامل: تنتظر رسالة حتى $WaitMs (وتعود فور وصولها)، وتعيد عدد الإيصالات التي عولجت.
function Step-CashierLink($Config, $Link, [scriptblock]$PrintReceipt, [int]$WaitMs = 200) {
    try {
        if ($null -eq $Link.Conn) {
            if ($null -eq $Link.Connecting) {
                if ($null -ne $Link.Tried -and $Link.Tried.ElapsedMilliseconds -lt $script:CashierLinkRetryMs) { Start-Sleep -Milliseconds $WaitMs; return 0 }
                $Link.Tried = [Diagnostics.Stopwatch]::StartNew()
                $Link.Connecting = [OzkReceiptLink]::Connect([string]$Link.Config.host, [int]$Link.Config.port, [string]$Link.Config.certSha256, 4000)
            }
            $task = $Link.Connecting
            try { if (-not $task.Wait($WaitMs)) { return 0 } } catch { $Link.Connecting = $null; return 0 }
            $Link.Connecting = $null
            $Link.Conn = $task.Result
            $Link.Heard.Restart()
            Send-CashierLink $Link ([pscustomobject]@{ op = "hello"; token = [string]$Link.Config.token; host = $env:COMPUTERNAME })
        }
        if ($null -eq $Link.Conn) { return 0 }
        if ($Link.Ready -and $Link.Sent.ElapsedMilliseconds -ge 1000) { Send-CashierLink $Link ([pscustomobject]@{ op = "ping" }) }
        if ($null -eq $Link.Conn) { return 0 }
        if ($null -ne $Link.Offer -and $Link.Offer.Age.ElapsedMilliseconds -gt $script:CashierLinkGoTimeoutMs) { $Link.Offer = $null }
        if ($null -eq $Link.Read) { $Link.Read = $Link.Conn.Reader.ReadLineAsync() }
        if (-not $Link.Read.Wait($WaitMs)) {
            if ($Link.Heard.ElapsedMilliseconds -gt $script:CashierLinkSilenceMs) { Close-CashierLink $Link }
            return 0
        }
        $line = $Link.Read.Result
        $Link.Read = $null
        if ($null -eq $line) { Close-CashierLink $Link; return 0 }
        $Link.Heard.Restart()
        $m = $line | ConvertFrom-Json
        switch ([string]$m.op) {
            "ready" { $Link.Ready = $true; [void](Write-CashierReprintLog $Link.Root ([pscustomobject]@{ event = "link_up" })) }
            "receipt" { if ($Link.Ready) { Receive-CashierLinkOffer $Link $m } }
            "go" {
                $offer = $Link.Offer
                $Link.Offer = $null
                # مهلة go: إذن متأخر (جهاز تجمّد أو نام) لا يُطبع؛ OZK2026 يكون قد حسمها «غير مؤكدة».
                if ($null -ne $offer -and $offer.Id -eq [string]$m.id -and $offer.Age.ElapsedMilliseconds -le $script:CashierLinkGoTimeoutMs) {
                    Invoke-CashierLinkPrint $Config $Link $offer $PrintReceipt
                    $Link.Heard.Restart()
                    return 1
                }
            }
        }
        return 0
    } catch {
        [void](Write-CashierReprintLog $Link.Root ([pscustomobject]@{ event = "link_error"; errorType = $_.Exception.GetType().FullName }))
        Close-CashierLink $Link
        return 0
    }
}
