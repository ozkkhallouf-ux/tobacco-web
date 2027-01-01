# ============================================================
# accounting-domain-gate.ps1 — بوابة مجالات المحاسبة لسكربتات رفع الأمين (المرحلة A، 2026-12-05).
#
# Test-OzkAmeenDomainActive -Domain <stock|receivables|supabase_sync|reports_profit|...>
#   يعيد $true  : الأمين هو المزوّد الأساسي للمجال، أو تعذّر التحديد ولا ذاكرة سابقة ⇒ سلوك اليوم (ارفع).
#   يعيد $false : المزوّد الأساسي للمجال ليس الأمين (edari أو off) بقراءة حيّة أو من آخر قراءة ناجحة محفوظة.
#                 السكربت عندها يخمل بسطر واضح في السجل وexit 0، فلا تُرفع بيانات أمين قديمة بجانب بيانات الإداري.
#
# المصدر: جدول accounting_provider_modes (الهجرة 32) يُقرأ بهوية المزامنة نفسها التي تستعملها السكربتات
# (TOBACCO_SYNC_EMAIL، وهي is_owner فتمرّ سياسة القراءة). جدول غائب أو فارغ أو بلا هوية = تعذّر قراءة.
# آخر قراءة ناجحة تُحفظ في tools\logs\accounting-domain-gate-cache.json (لا أسرار فيها)، وقراءة أحدث من
# FreshSeconds تُستعمل بلا شبكة، فدورة المزامنة كل دقيقة لا تسجّل الدخول إلا مرة واحدة لكل سكربتاتها.
#
# لا يرمي استثناء أبداً ولا يطبع أي سر. منذ 2026-12-22 الأمين متقاعد (ameen-retired.ps1): Test-OzkAmeenDomainActive
# تعيد $false دائماً، وما تحتها يبقى للرجوع بـcommit مراجَع يفرّغ التاريخ. Test-OzkEdariDomainActive لم تتغيّر.
# ============================================================

$script:OzkDomainGateRoot = $PSScriptRoot
. (Join-Path $PSScriptRoot 'ameen-retired.ps1')
. (Join-Path $PSScriptRoot 'supabase-session.ps1')
$script:OzkDomainGateDomains = @('items_prices_read', 'prices_write', 'invoices', 'print_auto', 'print_manual', 'reprint',
    'archive', 'stock', 'receivables', 'supabase_sync', 'reports_profit', 'telegram', 'site')

function Get-OzkDomainGateSetting([string]$Name) {
    $v = [Environment]::GetEnvironmentVariable($Name, 'Process')
    if (-not $v) { $v = [Environment]::GetEnvironmentVariable($Name, 'User') }
    return $v
}

function Get-OzkDomainGateDefaultCachePath {
    return (Join-Path (Join-Path (Split-Path -Parent $script:OzkDomainGateRoot) 'logs') 'accounting-domain-gate-cache.json')
}

# قراءة حيّة: يعيد hashtable (domain ⇒ primary_provider) أو يرمي. -AccessToken: رمز جلسة مفتوحة عند المتصل (نفس هوية
# المزامنة) فلا يُفتح دخول ثانٍ؛ بلاه تفتح جلسة وتنهيها بنفسها.
function Read-OzkAccountingModesLive([int]$TimeoutSec = 15, [string]$AccessToken = '') {
    $url = Get-OzkDomainGateSetting 'TOBACCO_SUPABASE_URL'
    if (-not $url) { $url = Get-OzkDomainGateSetting 'SUPABASE_URL' }
    if (-not $url) { $url = 'https://dyxbirfpxeocqffnfdeb.supabase.co' }
    $url = $url.TrimEnd('/')
    $key = Get-OzkDomainGateSetting 'TOBACCO_SUPABASE_PUBLIC_KEY'
    if (-not $key) { $key = Get-OzkDomainGateSetting 'SUPABASE_PUBLIC_KEY' }
    $email = Get-OzkDomainGateSetting 'TOBACCO_SYNC_EMAIL'
    $password = Get-OzkDomainGateSetting 'TOBACCO_SYNC_PASSWORD'
    if (-not ($key -and ($AccessToken -or ($email -and $password)))) { throw 'no_sync_identity' }

    $token = $AccessToken
    if (-not $token) {
        $authBody = @{ email = $email; password = $password } | ConvertTo-Json -Compress
        $auth = Invoke-RestMethod -Method Post -Uri "$url/auth/v1/token?grant_type=password" -Headers @{ apikey = $key } `
            -ContentType 'application/json; charset=utf-8' -Body ([Text.Encoding]::UTF8.GetBytes($authBody)) -TimeoutSec $TimeoutSec
        $token = [string]$auth.access_token
        if (-not $token) { throw 'authentication_failed' }
    }
    try {
        $rows = Invoke-RestMethod -Method Get -Uri "$url/rest/v1/accounting_provider_modes?select=domain,primary_provider" -Headers @{
            apikey = $key
            Authorization = "Bearer $token"
            'Accept-Profile' = 'public'
        } -TimeoutSec $TimeoutSec
    } finally {
        if (-not $AccessToken) { Close-OzkSupabaseSession -Url $url -ApiKey $key -AccessToken $token }
    }
    $modes = @{}
    foreach ($r in @($rows)) {
        if ($null -ne $r -and $r.domain) { $modes[[string]$r.domain] = [string]$r.primary_provider }
    }
    return $modes
}

# يحوّل أي شكل (hashtable أو كائن JSON) إلى hashtable سليم، أو $null إن لم يكن قائمة أوضاع صالحة.
function ConvertTo-OzkDomainModes($Value) {
    if ($null -eq $Value) { return $null }
    $out = @{}
    if ($Value -is [System.Collections.IDictionary]) {
        foreach ($k in $Value.Keys) { $out[[string]$k] = [string]$Value[$k] }
    } else {
        foreach ($p in $Value.PSObject.Properties) { $out[[string]$p.Name] = [string]$p.Value }
    }
    if ($out.Count -eq 0) { return $null }
    foreach ($k in @($out.Keys)) {
        if ($script:OzkDomainGateDomains -notcontains $k) { return $null }
        if (@('ameen', 'edari', 'off') -notcontains $out[$k]) { return $null }
    }
    return $out
}

function Read-OzkDomainGateCache([string]$Path) {
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $null }
        $j = [IO.File]::ReadAllText($Path, [Text.Encoding]::UTF8) | ConvertFrom-Json
        $modes = ConvertTo-OzkDomainModes $j.modes
        if ($null -eq $modes) { return $null }
        # PowerShell 7 يحوّل نص ISO إلى DateTime عند ConvertFrom-Json، و5.1 يبقيه نصاً.
        if ($j.fetchedAt -is [datetime]) { $at = $j.fetchedAt }
        else { $at = [datetime]::Parse([string]$j.fetchedAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind) }
        return @{ Modes = $modes; FetchedAt = $at.ToUniversalTime() }
    } catch {
        return $null
    }
}

# لا Move-Item هنا: في PowerShell 5.1 يفحص المجلدات الأعلى، وحساب المزامنة (OZKSync) لا يملك قراءتها تحت ملف المستخدم،
# فكان يفشل بصمت ويترك ملف tmp كل دقيقة والذاكرة قديمة. نداءات .NET لا تحتاج إلا صلاحية المجلد نفسه.
function Write-OzkDomainGateCache([string]$Path, [hashtable]$Modes) {
    $tmp = ''
    try {
        $dir = Split-Path -Parent $Path
        if ($dir -and -not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
        $body = [ordered]@{ fetchedAt = (Get-Date).ToUniversalTime().ToString('o'); modes = $Modes } | ConvertTo-Json -Compress
        $tmp = "$Path.$PID.tmp"
        [IO.File]::WriteAllText($tmp, $body, (New-Object System.Text.UTF8Encoding($false)))
        # [NullString]::Value لا $null: يمرّره 5.1 نصاً فارغاً فيرفضه Replace.
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($tmp, $Path, [NullString]::Value) }
        else { [IO.File]::Move($tmp, $Path) }
    } catch {
        Write-Host ('ACCOUNTING-GATE cache not saved: {0}' -f $_.Exception.GetBaseException().GetType().Name)
        if ($tmp) { try { [IO.File]::Delete($tmp) } catch { } }
    }
}

# المزوّد الأساسي للمجال كما تراه البوابة: @{ Primary = 'ameen'|'edari'|'off'|...; From = 'cache'|'live'|'last-known' }،
# أو $null إن تعذّر التحديد (لا قراءة ولا ذاكرة). لا يرمي.
function Resolve-OzkDomainPrimary {
    param(
        [Parameter(Mandatory = $true)][string]$Domain,
        [string]$CachePath = '',
        [int]$FreshSeconds = 50,
        [scriptblock]$ModesReader = $null
    )
    try {
        if (-not $CachePath) { $CachePath = Get-OzkDomainGateDefaultCachePath }
        $cache = Read-OzkDomainGateCache $CachePath
        if ($null -ne $cache -and $FreshSeconds -gt 0 -and $cache.Modes.ContainsKey($Domain)) {
            $age = ((Get-Date).ToUniversalTime() - $cache.FetchedAt).TotalSeconds
            if ($age -ge 0 -and $age -lt $FreshSeconds) { return @{ Primary = [string]$cache.Modes[$Domain]; From = 'cache' } }
        }
        $live = $null
        try {
            if ($ModesReader) { $live = ConvertTo-OzkDomainModes (& $ModesReader) }
            else { $live = ConvertTo-OzkDomainModes (Read-OzkAccountingModesLive) }
        } catch { $live = $null }
        if ($null -ne $live -and $live.ContainsKey($Domain)) {
            Write-OzkDomainGateCache $CachePath $live
            return @{ Primary = [string]$live[$Domain]; From = 'live' }
        }
        if ($null -ne $cache -and $cache.Modes.ContainsKey($Domain)) { return @{ Primary = [string]$cache.Modes[$Domain]; From = 'last-known' } }
        return $null
    } catch {
        return $null
    }
}

function Test-OzkAmeenDomainActive {
    param(
        [Parameter(Mandatory = $true)][string]$Domain,
        [string]$CachePath = '',
        [int]$FreshSeconds = 50,
        [string]$LogPath = '',
        # للاختبار فقط: كتلة تعيد الأوضاع (hashtable أو كائن) أو ترمي، بدل القراءة الحيّة.
        [scriptblock]$ModesReader = $null
    )
    # الأمين متقاعد (2026-12-22): لا مجال على الأمين مهما كانت القراءة أو الذاكرة أو الشبكة. لا رجوع تلقائي.
    if (Test-OzkAmeenRetired) {
        Write-Host ('ACCOUNTING-GATE idle: domain={0}; Ameen is retired, push skipped (exit 0).' -f $Domain)
        return $false
    }
    try {
        if ($script:OzkDomainGateDomains -notcontains $Domain) { return $true }
        $r = Resolve-OzkDomainPrimary -Domain $Domain -CachePath $CachePath -FreshSeconds $FreshSeconds -ModesReader $ModesReader
        # لا قراءة ولا ذاكرة: سلوك اليوم.
        if ($null -eq $r) { return $true }
        $primary = $r.Primary
        $from = $r.From
        if ($primary -eq 'ameen') { return $true }
        $line = 'ACCOUNTING-GATE idle: domain={0} primary={1} source={2}; Ameen push skipped (exit 0).' -f $Domain, $primary, $from
        Write-Host $line
        if ($LogPath) {
            try {
                $logDir = Split-Path -Parent $LogPath
                if ($logDir -and -not (Test-Path -LiteralPath $logDir)) { New-Item -ItemType Directory -Force -Path $logDir | Out-Null }
                Add-Content -LiteralPath $LogPath -Value ('{0} {1}' -f (Get-Date).ToString('yyyy-MM-dd HH:mm:ss'), $line) -Encoding UTF8
            } catch { }
        }
        return $false
    } catch {
        return $true
    }
}

# العكس الصارم (fail closed): $true فقط إذا كان المزوّد الأساسي للمجال هو الإداري بقراءة حيّة أو محفوظة.
# تعذّر التحديد أو أي قيمة أخرى ⇒ $false. تستعمله مهام الموقع التي تكمل عملاً كان مربوطاً بمسار الأمين
# (مثل مخزون النشرة) كي لا تتصرّف على افتراض أن الإداري نشط.
function Test-OzkEdariDomainActive {
    param(
        [Parameter(Mandatory = $true)][string]$Domain,
        [string]$CachePath = '',
        [int]$FreshSeconds = 50,
        [scriptblock]$ModesReader = $null
    )
    if ($script:OzkDomainGateDomains -notcontains $Domain) { return $false }
    $r = Resolve-OzkDomainPrimary -Domain $Domain -CachePath $CachePath -FreshSeconds $FreshSeconds -ModesReader $ModesReader
    return ($null -ne $r -and $r.Primary -eq 'edari')
}
