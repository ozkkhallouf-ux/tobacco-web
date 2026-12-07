# ============================================================
# push-customer-movements.ps1
# يرفع حركات حساب كل زبون (آخر 92 يومًا) + رصيد أول المدة
# إلى Supabase (inventory_reports / source=ameen_customer_movements)
# ليستخدمها كشف الحساب الرسمي في الموقع.
# ============================================================
param(
    [int]$PeriodDays = 92,
    [int]$MaxMovementsPerCustomer = 300,
    [string]$EnvFile = "$PSScriptRoot\.env",
    [string]$LogFile = "$PSScriptRoot\logs\customer-movements-push.log"
)

$ErrorActionPreference = "Stop"

# قراءة الإعدادات من .env ثم من متغيرات المستخدم
if (Test-Path $EnvFile) {
    Get-Content $EnvFile | Where-Object { $_ -match '^\s*[^#].+=.+' } | ForEach-Object {
        $parts = $_ -split '=', 2
        [System.Environment]::SetEnvironmentVariable($parts[0].Trim(), $parts[1].Trim())
    }
}

function Get-Setting($Name) {
    $v = [Environment]::GetEnvironmentVariable($Name, "Process")
    if (-not $v) { $v = [Environment]::GetEnvironmentVariable($Name, "User") }
    return $v
}

function Write-Log($msg) {
    $line = "{0} {1}" -f (Get-Date).ToString("yyyy-MM-dd HH:mm:ss"), $msg
    Write-Host $line
    $dir = Split-Path $LogFile -Parent
    if (-not (Test-Path $dir)) { New-Item -ItemType Directory -Force -Path $dir | Out-Null }
    Add-Content -LiteralPath $LogFile -Value $line -Encoding UTF8
}

# بوابة مجالات المحاسبة: دفتر حركات الزبائن يتبع مجال الذمم (receivables) كتقريري الأرصدة والفواتير، لأن الموقع
# يطابقها معاً (كشف الحساب وزر PDF). إن صار مزوّده غير الأمين يخمل الرفع (exit 0) وينشر الإداري الدفتر بدلاً منه.
. "$PSScriptRoot\lib\accounting-domain-gate.ps1"
if (-not (Test-OzkAmeenDomainActive -Domain "receivables" -LogPath $LogFile)) { exit 0 }

$connStr = Get-Setting "AMEEN_SQL_CONNECTION_STRING"
$supabaseUrl = Get-Setting "TOBACCO_SUPABASE_URL"
if (-not $supabaseUrl) { $supabaseUrl = "https://dyxbirfpxeocqffnfdeb.supabase.co" }
$supabaseUrl = $supabaseUrl.TrimEnd("/")
$apiKey = Get-Setting "TOBACCO_SUPABASE_PUBLIC_KEY"
if (-not $apiKey) { $apiKey = Get-Setting "SUPABASE_PUBLIC_KEY" }
$syncEmail = Get-Setting "TOBACCO_SYNC_EMAIL"
$syncPassword = Get-Setting "TOBACCO_SYNC_PASSWORD"

if (-not $connStr) { Write-Log "خطأ: AMEEN_SQL_CONNECTION_STRING غير موجود."; exit 1 }
if (-not $apiKey) { Write-Log "خطأ: TOBACCO_SUPABASE_PUBLIC_KEY غير موجود."; exit 1 }
if (-not $syncEmail -or -not $syncPassword) { Write-Log "خطأ: TOBACCO_SYNC_EMAIL / TOBACCO_SYNC_PASSWORD غير موجودين."; exit 1 }

$fromDate = (Get-Date).Date.AddDays(-$PeriodDays)
$fromIso = $fromDate.ToString("yyyy-MM-dd")

try {
    Add-Type -AssemblyName "System.Data"
    $conn = New-Object System.Data.SqlClient.SqlConnection($connStr)
    $conn.Open()

    # (1) رصيد أول المدة لكل زبون (مجموع القيود قبل بداية الفترة)
    $openings = @{}
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = @"
SELECT LTRIM(RTRIM(cu.CustomerName)) AS name,
       CAST(SUM(COALESCE(en.Debit,0) - COALESCE(en.Credit,0)) AS decimal(18,3)) AS opening
FROM dbo.en000 en
JOIN dbo.cu000 cu ON cu.AccountGUID = en.AccountGUID
WHERE en.Date < @fromDate
  AND cu.CustomerName IS NOT NULL AND LTRIM(RTRIM(cu.CustomerName)) <> ''
  AND (cu.bHide IS NULL OR cu.bHide = 0)
GROUP BY LTRIM(RTRIM(cu.CustomerName))
"@
    $cmd.Parameters.AddWithValue("@fromDate", $fromDate) | Out-Null
    $r = $cmd.ExecuteReader()
    while ($r.Read()) { $openings[[string]$r.GetValue(0)] = [double]$r.GetValue(1) }
    $r.Close()

    # (1b) معرّف حساب كل زبون — هوية ثابتة لا تتغيّر بإعادة التسمية.
    # التجميع هنا يبقى بالاسم (كما كان)، والمعرّف يُرفَق ليتمكّن الموقع من الربط
    # بالهوية لا بالنص. الاسم المتكرر بين حسابين يترك المعرّف فارغاً عمداً: معرّف
    # مبهم أسوأ من لا معرّف، لأنه يُقرأ على أنه قطعي.
    $guidByName = @{}
    $dupNames = @{}
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = @"
SELECT LTRIM(RTRIM(cu.CustomerName)) AS name, LOWER(CAST(cu.GUID AS varchar(40))) AS cust_guid
FROM dbo.cu000 cu
WHERE cu.CustomerName IS NOT NULL AND LTRIM(RTRIM(cu.CustomerName)) <> ''
  AND (cu.bHide IS NULL OR cu.bHide = 0)
"@
    $r = $cmd.ExecuteReader()
    while ($r.Read()) {
        $n = [string]$r.GetValue(0)
        if ($guidByName.ContainsKey($n)) { $dupNames[$n] = $true } else { $guidByName[$n] = [string]$r.GetValue(1) }
    }
    $r.Close()
    foreach ($n in @($dupNames.Keys)) { $guidByName.Remove($n) }

    # (1c) ربط قيد **مرتجع المبيعات** بفاتورته عبر er000 — للمرتجعات وحدها.
    # سطر الزبون في قيد المرتجع يحمل BiGUID صفرياً، فيبقى bill_guid بلا ربط ويخمّن
    # الموقع المرتجع بالتاريخ والمبلغ (فالتقط سندات قبض فعلية). الأمين يربط قيد كل
    # فاتورة بها ربطاً قطعياً: er000.EntryGUID = ce000.GUID و er000.ParentGUID = bu000.GUID
    # عند ParentType = 2 — مُثبت قراءةً على OZK2026 (2026-09-23): 3148 ربطاً من 3148 يشير
    # إلى فاتورة، ولا قيد له أكثر من ربط واحد. فواتير البيع خارج هذا الربط عمداً.
    # عمود نوع الفاتورة على bu000 يُكتشف كما في push-customer-invoices.ps1؛ إن غاب فلا
    # ربط ولا علامة، ويبقى التقرير كما كان تماماً.
    $buTypeCol = $null
    $cmd = $conn.CreateCommand()
    $cmd.CommandText = "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'bu000'"
    $r = $cmd.ExecuteReader()
    $buCols = @{}
    while ($r.Read()) { $buCols[[string]$r.GetValue(0)] = $true }
    $r.Close()
    foreach ($c in @("TypeGUID", "BillTypeGUID", "BType")) { if (-not $buTypeCol -and $buCols.ContainsKey($c)) { $buTypeCol = $c } }
    # OUTER APPLY بتجميع بلا GROUP BY يعيد صفاً واحداً بالضبط لكل سطر en — فلا يمكن
    # أن يتضاعف سطر ولا أن يفسد الرصيد المتحرك. وCOUNT(*) = 1 يُسقط أي ربط مبهم بدل
    # اختيار واحد من عدة.
    $returnLinkApply = ""
    $returnLinkSel = "CAST(NULL AS varchar(40))"
    $ambiguousReturnEntries = 0
    if ($buTypeCol) {
        $returnLinkApply = @"
    OUTER APPLY (
        SELECT CASE WHEN COUNT(*) = 1 THEN MAX(CAST(er.ParentGUID AS varchar(40))) END AS ret_bill
        FROM dbo.er000 er
        JOIN dbo.bu000 rb ON rb.GUID = er.ParentGUID
        JOIN dbo.bt000 rt ON rt.GUID = rb.[$buTypeCol]
        WHERE er.EntryGUID = en.ParentGUID AND er.ParentType = 2 AND rt.BillType = 3
    ) rl
"@
        $returnLinkSel = "rl.ret_bill"
        Write-Log "ربط المرتجعات: er000 عبر bu000.$buTypeCol"
        # حارس العلامة: قيد مرتجع بأكثر من ربط يُسقط COUNT(*) = 1 ربطه فيصل بلا billGuid،
        # والتقرير الموسوم يجعل الموقع يقرأ كل قيد دائن بلا ربط سند قبض. فالعلامة («كل
        # قيد مرتجع يحمل معرّف فاتورته») لا تُرفع إلا إن لم يسقط أي ربط؛ وإلا يُعامَل
        # التقرير كقديم: لا يُطبع سند قبض لقيد يطابق مرتجعاً. (اليوم: صفر قيود كهذه.)
        $ambCmd = $conn.CreateCommand()
        $ambCmd.CommandText = @"
SELECT COUNT(*) FROM (
    SELECT ae.EntryGUID
    FROM dbo.er000 ae
    JOIN dbo.bu000 ab ON ab.GUID = ae.ParentGUID
    JOIN dbo.bt000 abt ON abt.GUID = ab.[$buTypeCol]
    WHERE ae.ParentType = 2 AND abt.BillType = 3
    GROUP BY ae.EntryGUID
    HAVING COUNT(*) > 1
) x
"@
        $ambiguousReturnEntries = [int]$ambCmd.ExecuteScalar()
        if ($ambiguousReturnEntries -gt 0) {
            Write-Log "تنبيه: $ambiguousReturnEntries قيد مرتجع مربوط بأكثر من فاتورة — لا علامة ربط في هذا التقرير."
        }
    } else {
        Write-Log "تنبيه: ما لقيت عمود نوع الفاتورة على bu000 — لا ربط للمرتجعات في هذا التقرير."
    }

    # (1d) نوع كل سطر (lineKind) — من العلاقات المحاسبية وحدها، لا من نص الملاحظة:
    # ربط er000 بمستنده (فاتورة bu000 ونوعها bt000.BillType، أو سند py000 ونوعه et000)
    # + الحساب المقابل en.ContraAccGUID وأبوه في شجرة ac000. ما لا يثبت نوعه = unknown.
    # حسابات دليل الأمين (مُثبتة قراءةً على OZK2026، 2026-09-27)، بالحساب أو بأبيه/جده في
    # الشجرة لا ببادئة الرمز: 41 المبيعات، 42 مرتجع المبيعات، 43 الحسم الممنوح، 124 المخزون،
    # 32 مرتجع المشتريات، 13 الأموال الجاهزة (الصناديق أبناؤه المباشرون)، 22 الموردون، 3/5
    # التكاليف والمصاريف. قراءة فقط — لا تغيير محاسبي ولا كتابة إلى الأمين.
    # er000 لا يحمل اليوم قيداً بأكثر من ربط؛ وإن حدث فالسطر unknown (COUNT OVER).
    # حركة الصندوق بالتعريف الموحّد المُثبت في tools/ameen-customer-balances-query.sql
    # (payment-rule): سطر عادي (en.Type = 0) مقابله صندوق من شجرة 13 عدا 135 فروقات
    # الصندوق، أو مقابل صفري (قيد مركب) وفي القيد نفسه سطر صندوق معاكس والقيد ليس
    # الافتتاحي. والقبض خارج فاتورة لا يكون payment إلا على حساب تحت شجرة 121 الزبائن
    # كذلك التعريف؛ دفعة البيع (sale_payment) مثبتة بفاتورة المبيع نفسها.
    $lineKindCte = ""
    $lineKindApply = ""
    $lineKindSel = "CAST(NULL AS varchar(20))"
    if ($buTypeCol) {
        $lineKindCte = @"
lk_cash_tree AS (
    SELECT ac.GUID FROM dbo.ac000 ac WHERE ac.GUID = 'c0dc3c06-b2ac-4e57-beae-19d7da3f514c'
    UNION ALL
    SELECT a.GUID FROM dbo.ac000 a JOIN lk_cash_tree t ON a.ParentGUID = t.GUID
),
lk_cash AS (
    SELECT t.GUID FROM lk_cash_tree t WHERE t.GUID <> 'ef5d9f4c-db3a-4307-a402-4fefe3e4e2b8'
),
lk_customer_tree AS (
    SELECT ac.GUID FROM dbo.ac000 ac WHERE ac.GUID = 'e30187a7-eccc-4ff8-8a7d-f2df5e660b53'
    UNION ALL
    SELECT a.GUID FROM dbo.ac000 a JOIN lk_customer_tree t ON a.ParentGUID = t.GUID
),
"@
        $lineKindApply = @"
    OUTER APPLY (
        SELECT TOP (1) lr.ParentType AS pt, lr.ParentGUID AS pg, COUNT(*) OVER () AS n
        FROM dbo.er000 lr WHERE lr.EntryGUID = en.ParentGUID
    ) lk
    LEFT JOIN dbo.bu000 lbu ON lk.n = 1 AND lk.pt = 2 AND lbu.GUID = lk.pg
    LEFT JOIN dbo.bt000 lbt ON lbt.GUID = lbu.[$buTypeCol]
    LEFT JOIN dbo.py000 lpy ON lk.n = 1 AND lk.pt = 4 AND lpy.GUID = lk.pg
    LEFT JOIN dbo.et000 lety ON lety.GUID = lpy.TypeGUID
    LEFT JOIN dbo.ac000 lca ON lca.GUID = en.ContraAccGUID
    LEFT JOIN dbo.ac000 lcp ON lcp.GUID = lca.ParentGUID
    LEFT JOIN dbo.ac000 lcg ON lcg.GUID = lcp.ParentGUID
    OUTER APPLY (
        SELECT
            CASE WHEN COALESCE(en.Type, 0) = 0
                  AND (en.ContraAccGUID IN (SELECT GUID FROM lk_cash)
                       OR (COALESCE(en.ContraAccGUID, '00000000-0000-0000-0000-000000000000') = '00000000-0000-0000-0000-000000000000'
                           AND ce.GUID IS NOT NULL
                           AND COALESCE(ce.TypeGUID, '00000000-0000-0000-0000-000000000000') <> 'ea69ba80-662d-4fa4-90ee-4d2e1988a8ea'
                           AND EXISTS (SELECT 1 FROM dbo.en000 cd WHERE cd.ParentGUID = en.ParentGUID
                                         AND cd.AccountGUID IN (SELECT GUID FROM lk_cash)
                                         AND ((en.Credit > 0 AND COALESCE(cd.Debit, 0) > 0) OR (en.Debit > 0 AND COALESCE(cd.Credit, 0) > 0)))))
                 THEN 1 ELSE 0 END AS isCash,
            CASE WHEN EXISTS (SELECT 1 FROM lk_customer_tree c WHERE c.GUID = en.AccountGUID) THEN 1 ELSE 0 END AS isCustomerTree,
            CASE WHEN en.ContraAccGUID = 'ef5d9f4c-db3a-4307-a402-4fefe3e4e2b8' THEN 1 ELSE 0 END AS isCashDiff
    ) lkc
"@
        $lineKindSel = @"
CASE
    WHEN lk.n > 1 THEN 'unknown'
    WHEN lk.pt = 2 AND lbt.BillType = 1 THEN CASE
        WHEN lca.Code = '43' THEN CASE WHEN en.Credit > 0 THEN 'discount' ELSE 'adjustment' END
        WHEN lkc.isCash = 1 THEN CASE WHEN en.Credit > 0 THEN 'sale_payment' ELSE 'unknown' END
        WHEN en.Debit > 0 AND (lca.Code = '41' OR lcp.Code = '41') THEN 'sale'
        ELSE 'unknown' END
    WHEN lk.pt = 2 AND lbt.BillType = 3 THEN CASE
        WHEN lca.Code = '43' THEN 'adjustment'
        WHEN en.Credit > 0 AND (lca.Code = '42' OR lcp.Code = '42') THEN 'return'
        ELSE 'unknown' END
    WHEN lk.pt = 2 AND lbt.BillType = 0 THEN CASE
        WHEN lkc.isCash = 1 THEN 'purchase_payment'
        WHEN lca.Code = '124' OR lcp.Code = '124' THEN 'purchase'
        ELSE 'unknown' END
    WHEN lk.pt = 2 AND lbt.BillType = 2 THEN CASE
        WHEN lca.Code = '32' OR lcp.Code = '32' THEN 'purchase_return'
        ELSE 'unknown' END
    WHEN lk.pt = 2 AND lbt.BillType IN (4, 5) THEN 'adjustment'
    WHEN lk.pt = 2 THEN 'unknown'
    WHEN lk.pt = 4 AND lety.Name LIKE N'%افتتاح%' THEN 'opening'
    WHEN lk.pt IS NOT NULL AND lk.pt <> 4 THEN 'unknown'
    -- القبض دفعة زبون فقط على حساب تحت شجرة 121 (كتعريف الأرصدة)؛ الصرف من الصندوق للحساب payment_out.
    WHEN lkc.isCash = 1 AND en.Credit > 0 THEN CASE WHEN lkc.isCustomerTree = 1 THEN 'payment' ELSE 'other' END
    WHEN lkc.isCash = 1 THEN 'payment_out'
    WHEN lkc.isCashDiff = 1 THEN 'adjustment'
    -- صندوق مقابلاً لكن السطر خارج تعريف الدفعة (en.Type ≠ 0).
    WHEN lcp.Code = '13' THEN 'unknown'
    WHEN lca.Code = '43' THEN CASE WHEN en.Credit > 0 THEN 'discount' ELSE 'adjustment' END
    WHEN lca.GUID IS NULL THEN 'unknown'
    -- الانتماء بالشجرة (أب/جد) لا ببادئة الرمز: الرموز لا تتبع الشجرة دائماً (545616 زبون تحت 1212).
    -- جذر 3/5 (تكاليف/مصاريف) يسبق فحص الزبون: «فرق جرد اخراج» (515 تحت 5) مسجّل زبوناً وهو تسوية.
    WHEN lcp.Code IN ('3', '5') OR lcg.Code IN ('3', '5') THEN 'adjustment'
    WHEN EXISTS (SELECT 1 FROM dbo.cu000 tc WHERE tc.AccountGUID = en.ContraAccGUID) OR lcp.Code = '22' OR lcg.Code = '22' THEN 'debt_transfer'
    ELSE 'other'
END
"@
    }

    # (2) حركات الفترة لكل زبون
    $movements = @{}
    $cmd = $conn.CreateCommand()
    # الرصيد المتحرك يُحسب بدالة نافذة على كل قيود الحساب. ترتيب كشف الأمين داخل اليوم:
    # القيد الافتتاحي ← الفواتير (مدين) ← السندات (دائن)، وداخل كل مجموعة بوقت إنشاء
    # سند القيد (ce000.CreateDate) ثم رقمه — تحقق على كشفَي حسن عباس وشريفة (13 رصيداً).
    # (وقت الإنشاء وحده لا يكفي: الأمين يعرض فاتورة اليوم قبل سنداته ولو أُنشئت بعدها.)
    $cmd.CommandText = @"
WITH $lineKindCte led AS (
    SELECT LTRIM(RTRIM(cu.CustomerName)) AS name,
           en.AccountGUID AS acct, CAST(en.ParentGUID AS varchar(40)) AS parent,
           COALESCE(CASE WHEN ce.Date >= '2000-01-01' THEN ce.Date END, en.Date) AS dt, en.Number AS num,
           CASE WHEN COALESCE(en.Notes,'') LIKE N'%افتتاح%' THEN 0 ELSE 1 END AS isopen,
           CASE WHEN COALESCE(en.Credit,0) > 0 THEN 1 ELSE 0 END AS iscredit,
           COALESCE(ce.CreateDate, en.Date) AS sortdt,
           COALESCE(ce.Number, 0) AS cenum,
           CAST(COALESCE(en.Debit,0)  AS decimal(18,3)) AS debit,
           CAST(COALESCE(en.Credit,0) AS decimal(18,3)) AS credit,
           LEFT(COALESCE(en.Notes,''), 70) AS notes,
           -- معرّف الفاتورة المولِّدة للقيد: BiGUID قد يشير لرأس الفاتورة مباشرة أو لسطرها
           -- (فنصعد للرأس عبر bi000.ParentGUID) — لربط قطعي بين القيد والفاتورة في الموقع.
           -- الصفري ليس معرّفاً فيصير فراغاً، ثم ربط er000 لقيود مرتجع المبيعات وحدها (1c).
           COALESCE(NULLIF(LOWER(CAST(COALESCE(bib.ParentGUID, en.BiGUID) AS varchar(40))), '00000000-0000-0000-0000-000000000000'),
                    LOWER($returnLinkSel), '') AS bill_guid,
           $lineKindSel AS line_kind,
           CAST(SUM(COALESCE(en.Debit,0) - COALESCE(en.Credit,0))
                OVER (PARTITION BY en.AccountGUID
                      ORDER BY COALESCE(CASE WHEN ce.Date >= '2000-01-01' THEN ce.Date END, en.Date),
                               CASE WHEN COALESCE(en.Notes,'') LIKE N'%افتتاح%' THEN 0 ELSE 1 END,
                               CASE WHEN COALESCE(en.Credit,0) > 0 THEN 1 ELSE 0 END,
                               COALESCE(ce.CreateDate, en.Date),
                               COALESCE(ce.Number, 0),
                               en.Number
                      ROWS UNBOUNDED PRECEDING) AS decimal(18,3)) AS balance,
           -- الرصيد الزمني الحقيقي: نفس الترتيب لكن **بلا** قاعدة «المدين قبل الدائن» (iscredit).
           -- يعكس رصيد الحساب لحظة إنشاء القيد فعلياً (بوقت ce.CreateDate)، فيصلح لمستند
           -- الفاتورة/السند المُرسَل للزبون (لا يتضخّم إن جاءت دفعة بين فاتورتَي نفس اليوم).
           -- كشف الحساب يبقى على balance (ترتيب الأمين). راجع push ↔ src/app.js (مستندات فقط).
           CAST(SUM(COALESCE(en.Debit,0) - COALESCE(en.Credit,0))
                OVER (PARTITION BY en.AccountGUID
                      ORDER BY COALESCE(CASE WHEN ce.Date >= '2000-01-01' THEN ce.Date END, en.Date),
                               CASE WHEN COALESCE(en.Notes,'') LIKE N'%افتتاح%' THEN 0 ELSE 1 END,
                               COALESCE(ce.CreateDate, en.Date),
                               COALESCE(ce.Number, 0),
                               en.Number
                      ROWS UNBOUNDED PRECEDING) AS decimal(18,3)) AS balanceChrono
    FROM dbo.en000 en
    JOIN dbo.cu000 cu ON cu.AccountGUID = en.AccountGUID
    LEFT JOIN dbo.ce000 ce ON ce.GUID = en.ParentGUID
    LEFT JOIN dbo.bi000 bib ON bib.GUID = en.BiGUID
$returnLinkApply
$lineKindApply
    WHERE (COALESCE(en.Debit,0) > 0 OR COALESCE(en.Credit,0) > 0)
      AND cu.CustomerName IS NOT NULL AND LTRIM(RTRIM(cu.CustomerName)) <> ''
      AND (cu.bHide IS NULL OR cu.bHide = 0)
)
SELECT name, dt, debit, credit, notes, bill_guid, balance, balanceChrono,
       -- رصيد المستند بعد/قبل **سند القيد كاملاً** (نجمع أسطر نفس السند ParentGUID على حساب
       -- الزبون بالترتيب الزمني): كي يشمل قيد الخصم المرافق للفاتورة بنفس السند فلا يتضخّم
       -- رصيدها الجديد. للفاتورة المفردة السطر يساوي balanceChrono تماماً. الحارس يحمي من
       -- تجميع قيود بلا سند (ParentGUID صفري/فارغ) خطأً.
       CASE WHEN parent IS NOT NULL AND parent <> '00000000-0000-0000-0000-000000000000'
            THEN LAST_VALUE(balanceChrono) OVER (PARTITION BY acct, parent
                   ORDER BY dt, isopen, sortdt, cenum, num
                   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
            ELSE balanceChrono END AS docNew,
       CASE WHEN parent IS NOT NULL AND parent <> '00000000-0000-0000-0000-000000000000'
            THEN FIRST_VALUE(balanceChrono - (debit - credit)) OVER (PARTITION BY acct, parent
                   ORDER BY dt, isopen, sortdt, cenum, num
                   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
            ELSE balanceChrono - (debit - credit) END AS docPrev,
       line_kind
FROM led
WHERE dt >= @fromDate
ORDER BY name, dt, isopen, iscredit, sortdt, cenum, num
"@
    $cmd.Parameters.AddWithValue("@fromDate", $fromDate) | Out-Null
    $r = $cmd.ExecuteReader()
    while ($r.Read()) {
        $name = [string]$r.GetValue(0)
        if (-not $movements.ContainsKey($name)) { $movements[$name] = New-Object System.Collections.Generic.List[object] }
        $movements[$name].Add(@{
            date     = ([datetime]$r.GetValue(1)).ToString("yyyy-MM-dd")
            debit    = [double]$r.GetValue(2)
            credit   = [double]$r.GetValue(3)
            notes    = [string]$r.GetValue(4)
            billGuid = [string]$r.GetValue(5)
            balance  = [double]$r.GetValue(6)
            balanceChrono = [double]$r.GetValue(7)
            docNew   = [double]$r.GetValue(8)
            docPrev  = [double]$r.GetValue(9)
            # نوع السطر (1d)؛ فراغ حين لا تحمل هذه النسخة التصنيف (NULL ⇒ "").
            lineKind = [string]$r.GetValue(10)
        })
    }
    $r.Close()
    $conn.Close()

    # (3) بناء عناصر التقرير
    # ملاحظة PowerShell 5.1: لا تغلّف List بـ @() — ترمي "Argument types do not match".
    # استخدم .ToArray() بدلًا منها.
    $nameSet = @{}
    foreach ($k in @($openings.Keys)) { $nameSet[$k] = $true }
    foreach ($k in @($movements.Keys)) { $nameSet[$k] = $true }
    $items = New-Object System.Collections.Generic.List[object]
    foreach ($name in @($nameSet.Keys)) {
        $opening = 0.0
        if ($openings.ContainsKey($name)) { $opening = $openings[$name] }
        # نجبره مصفوفة دائماً (@(...)): زبون بحركة واحدة كان يصبح كائناً مفرداً فيكسر الفهرسة والرفع.
        $list = @()
        if ($movements.ContainsKey($name)) { $list = @($movements[$name].ToArray()) }
        if ($opening -eq 0 -and $list.Count -eq 0) { continue }

        $truncated = $false
        if ($list.Count -gt $MaxMovementsPerCustomer) {
            $list = @($list | Select-Object -Last $MaxMovementsPerCustomer)
            $truncated = $true
        }
        $closing = $opening
        foreach ($m in $list) { $closing += ($m.debit - $m.credit) }
        # الرصيد المتحرك المُخزَّن هو الأدقّ: نشتقّ منه الافتتاحي (رصيد أول المعروض) والختامي،
        # فيصحّ حتى عند اقتطاع الحركات القديمة أو وجود قيود افتتاحية.
        if ($list.Count -gt 0) {
            if ($list[0].ContainsKey('balance'))  { $opening = [double]$list[0].balance - ([double]$list[0].debit - [double]$list[0].credit) }
            if ($list[-1].ContainsKey('balance')) { $closing = [double]$list[-1].balance }
        }

        # يُحسب قبل الحرفية لا داخلها — أوضح، ولا يعتمد على قبول `if` كتعبير قيمة.
        $custGuid = ""
        if ($guidByName.ContainsKey($name)) { $custGuid = $guidByName[$name] }

        $items.Add(@{
            name           = $name
            customerGuid   = $custGuid
            openingBalance = [math]::Round($opening, 3)
            closingBalance = [math]::Round($closing, 3)
            movements      = $list
            truncated      = $truncated
        })
    }

    Write-Log "تم تجهيز حركات $($items.Count) زبون (من $fromIso)"

    # (4) تسجيل الدخول إلى Supabase
    $loginBody = (@{ email = $syncEmail; password = $syncPassword } | ConvertTo-Json -Compress)
    # -TimeoutSec 30: يمنع تعليق العملية للأبد عند تعثر شبكي (نفس القيمة المستخدمة بالنداءات الأخرى بهذا الملف)
    $session = Invoke-RestMethod -Method Post -Uri "$supabaseUrl/auth/v1/token?grant_type=password" `
        -Headers @{ apikey = $apiKey } -ContentType "application/json; charset=utf-8" `
        -Body ([System.Text.Encoding]::UTF8.GetBytes($loginBody)) -TimeoutSec 30

    # معرّف المستخدم: من user.id إن وُجد، وإلا من حقل sub داخل توكن JWT (موثوق لأن الدخول نجح).
    $createdBy = $null
    if ($session.user -and $session.user.id) { $createdBy = $session.user.id }
    if (-not $createdBy -and $session.access_token) {
        $seg = $session.access_token.Split('.')[1].Replace('-','+').Replace('_','/')
        switch ($seg.Length % 4) { 2 { $seg += '==' } 3 { $seg += '=' } 1 { $seg += '===' } }
        try { $createdBy = ([System.Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($seg)) | ConvertFrom-Json).sub } catch {}
    }

    $authHeaders = @{
        apikey            = $apiKey
        Authorization     = "Bearer $($session.access_token)"
        Prefer            = "return=minimal"
        "Accept-Profile"  = "public"
        "Content-Profile" = "public"
    }

    # (5) رفع التقرير
    $payload = @{
        source      = "ameen_customer_movements"
        report_date = (Get-Date).ToString("yyyy-MM-dd")
        created_by  = $createdBy
        summary     = @{
            periodDays  = $PeriodDays
            fromDate    = $fromIso
            customers   = $items.Count
            syncedAt    = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")
            # العلامة تعني: كل قيد مرتجع مبيعات في هذا التقرير يحمل billGuid فاتورته
            # (فلا تُرفع إن أسقط الحارس أعلاه أي ربط مبهم)،
            # فغياب المعرّف عن قيد دائن يعني أنه ليس مرتجعاً. بلا العلامة لا يعرف
            # الموقع ذلك، فلا يصنّف (src/app.js: RETURN_LINK_MARKER).
            billLinks   = $(if ($buTypeCol -and $ambiguousReturnEntries -eq 0) { "er000-return-v1" } else { $null })
            # العلامة تعني: كل سطر يحمل lineKind من (1d) — من العلاقات المحاسبية لا من
            # الملاحظة، وما لم يثبت نوعه unknown. بلا العلامة لا يثق الموقع بالحقل.
            lineKinds   = $(if ($buTypeCol) { "v1" } else { $null })
        }
        items       = $items
    }
    $json = $payload | ConvertTo-Json -Depth 8 -Compress
    Write-Log ("حجم البيانات: {0:N0} حرف" -f $json.Length)
    Invoke-RestMethod -Method Post -Uri "$supabaseUrl/rest/v1/inventory_reports" `
        -Headers $authHeaders -ContentType "application/json; charset=utf-8" `
        -Body ([System.Text.Encoding]::UTF8.GetBytes($json)) -TimeoutSec 30 | Out-Null

    Write-Log "تم رفع تقرير الحركات بنجاح ✓"

    # (6) حذف التقارير القديمة (أقدم من يومين) لتوفير المساحة
    $cutoff = (Get-Date).ToUniversalTime().AddDays(-2).ToString("yyyy-MM-ddTHH:mm:ssZ")
    try {
        Invoke-RestMethod -Method Delete `
            -Uri "$supabaseUrl/rest/v1/inventory_reports?source=eq.ameen_customer_movements&created_at=lt.$cutoff" `
            -Headers $authHeaders -TimeoutSec 30 | Out-Null
    } catch { Write-Log "تنبيه: تعذّر حذف التقارير القديمة: $($_.Exception.Message)" }

    exit 0
} catch {
    Write-Log "خطأ (سطر $($_.InvocationInfo.ScriptLineNumber)): $($_.Exception.Message)"
    if ($_.ErrorDetails -and $_.ErrorDetails.Message) { Write-Log ("رد الخادم: " + $_.ErrorDetails.Message) }
    if ($_.Exception.InnerException) { Write-Log ("تفصيل: " + $_.Exception.InnerException.Message) }
    exit 1
}
