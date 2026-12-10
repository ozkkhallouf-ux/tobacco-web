# استعلامات قراءة الإداري

كل ملف `<name>.sql` هنا استعلام SELECT واحد يعطي أعمدته الأسماء المحايدة التي يطلبها
`accounting-provider/adapters/edari-odbc/adapter.js` (`QUERY_COLUMNS`). لا يُضاف ملف إلا بعد
إثبات الجداول والحقول بقراءة على OZK2026 (تقارير phase L)، ومطابقة ناتجه لتقارير واجهة الإداري.

| الملف | الأعمدة |
|---|---|
| `items.sql` | item_id, code, name, unit1_name, unit2_name, unit2_factor, unit3_name, unit3_factor |
| `prices.sql` | item_id, level (1..5), unit1_price, unit2_price, unit3_price |
| `stock.sql` | item_id, store_id, qty |
| `balances.sql` | account_id, code, name, balance, currency |
| `invoices_changed.sql` | doc_id, number, book_code, date, party_id, party_name, store_id, currency, rate, total, discount, extra, paid, posted, created_at, updated_at, cursor |
| `invoice_lines.sql` | doc_id, line_no, item_id, unit, unit_factor, qty, price, discount, extra, store_id, unit_cost |

الملفات الخام (`*_raw.sql`) تقرأ الجدول كما هو، وتحوّله `normalize.js` إلى الأسماء المحايدة:

| الملف | الجدول | يغذّي |
|---|---|---|
| `accounts_raw.sql` | File11n (دليل الحسابات) | balances, parties, accounts |
| `currency_rates.sql` | File17n (أسعار الصرف التي يضبطها المستخدم: Curr، Equal = دولار لكل وحدة) | by_number ← سعر الليرة لفاتورة A4 بالليرة (أداة A4) |
| `ledger_raw.sql` | File12n (قيود اليومية) | ledger ← getLedger, getReceiptsChangedSince, getCashMovement، ومصاريف getDailyProfit |
| `stock_by_store_asof.sql` | file14n (حركات المخزون قبل تاريخ التجميد، `"Date" < ?`) | مقارنة الظل عند نقطة التجميد: `-Profile freeze -Since <تاريخ التجميد>` (قرار المالك 2026-12-10) |
| `invoice_heads_by_number.sql` | File15n (رؤوس الفواتير) برقم واحد | أداة A4 اليدوية: `-Profile by_number -Number <رقم>` |
| `invoice_lines_by_number.sql` | file14n (أسطر رؤوس ذلك الرقم، بأعمدة `invoice_lines_changed` نفسها) | أداة A4 اليدوية |
| `voucher_lines_by_number.sql` | File12n (أسطر قيد واحد برقمه `Num`) | أداة A4: سندات القبض والدفع `-Profile voucher_by_number -Number <رقم>` (مع `ledger_raw` و`accounts_raw`)؛ مثبت بقراءة على OZK2026 2026-12-10 |

في `by_number` يُربط كل `?` بـ`-Number` (عدد صحيح) بدل `-Since`. **لم يُجرَّب بعد على OZK2026**: نوع `File15n.Num` (رقمي أم نصي)
ومقارنته بمعامل عدد صحيح عبر Devart يحتاجان قراءة واحدة على الجهاز قبل الاعتماد.

### القراءة المحصورة للطباعة الآلية (`-Profile autoprint_scoped`)

الدورة التزايدية للطباعة الآلية لم تعد تقرأ `items_raw` و`accounts_raw` و`ledger_raw` كاملة. بعد
`lines_watermark` و`invoice_heads_changed` و`invoice_lines_changed` (`-Since <cursor>`) وعلى الاتصال نفسه، تُقرأ
القوالب في `scoped/` لمفاتيح الفواتير المتغيّرة وحدها، بدفعات من 200 مفتاح (`IN (?,?,…)` مربوطة كمعاملات):

| الملف | الجدول | المفاتيح |
|---|---|---|
| `scoped/accounts_by_seq.sql` | File11n | `Two` (حساب الزبون) من الرؤوس المتغيّرة ⇐ `accounts_raw` |
| `scoped/items_by_seq.sql` | File13n | `Mat` من الأسطر المتغيّرة ⇐ `items_raw` |
| `scoped/ledger_by_acc.sql` | File12n | `Two` من الرؤوس ⇐ `ledger_raw`: **كل** حركات حساب الزبون، لا نافذة زمنية، فإثبات الرصيد لا يتغيّر |

- مطابقة على قاعدة الإنتاج (قراءة فقط، 3 جولات، 2026-12-10): الصفوف المحصورة مطابقة 100% لصفوف الحسابات نفسها في القراءة الكاملة.
- `SELECT *` مقصود ومعلن: إسقاط عمود نصي عربي باسمه عبر NexusDB/Devart يفشل بـ"Source string data is too wide" و`CAST` يفسد الترميز
  (كما في `*_raw.sql` القائمة). لا عمود يطابق `/pass/i` في هذه الجداول، والاختبار يمنع ظهور الكلمة في القوالب.
- إغلاق آمن: إن غاب أي جدول مرجع من اللقطة المحصورة ترفض الدورة (`edari snapshot: scoped … missing`) ولا تطبع.
- التمرير الكامل الدوري (`FULL_QUERIES`) وخط الأساس وإعادة المحاولات تبقى على القراءة الكاملة؛ والتعطيل بـ`scopedSnapshot: false` في إعداد العامل.

الحارس: `edari-read-lib.ps1` يرفض أي نص ليس SELECT واحداً قبل إرساله.
