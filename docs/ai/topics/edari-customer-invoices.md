# فواتير الزبائن بالدولار على الموقع من الإداري

## الحالة الحالية (2026-12-10)

- **مبني ومختبر على فرع، غير مفعَّل.** لا دمج ولا نشر ولا تطبيق للهجرة 39 ولا تفعيل للناشر على الجهاز قبل موافقة المالك.
- الموقع اليوم يقرأ تقرير `ameen_customer_invoices` من سكربت الأمين المجمّد منذ صباح 10/12، فلا تظهر عليه فواتير الإداري الجديدة.
- مجال `invoices` على الإداري منذ 2026-12-10 10:37Z (الطباعة والأرشفة تتبعه). مجال `receivables` ما زال على الأمين مع ظل الإداري.
- قرار المالك (2026-12-10): تُفعَّل فواتير الزبائن بالدولار من الإداري **قبل** تحويل الذمم، ويؤجَّل تفعيل تحديث الأسعار الآلي من الموقع إلى الإداري حتى تنتهي هذه الميزة.

## المصدر الموثوق

- الإداري (قراءة فقط عبر لقطة `tools/edari-read/edari-snapshot.ps1 -Profile full`، تحمل `ledger_raw`). لا كتابة في الإداري من هذا المسار إطلاقاً.
- الفاتورة تُفكّ بمسار الطباعة نفسه (`buildCanonicalInvoices` في `accounting-provider/adapters/edari-odbc/print-source.js`)، فالقيم والكميات والإجماليات هي ما تطبعه أدوات الإداري.
- الهوية: `identity map` المعتمد وحده (`accounting-provider/lib/identity-map.js`).

## التصميم

| المسألة | القاعدة |
|---|---|
| العملة | الدولار وحده. فاتورة بعملة أخرى (مفرق الليرة، العملة 2) لا تدخل، وتُعدّ في `summary.excludedNonUsd`. |
| زبون مربوط بحساب أمين واحد معتمد | `customerGuid` = معرّف الأمين، فتبقى البطاقة وحد الائتمان كما هي. |
| زبون بلا ربط معتمد أو ربطه مدموج | `customerGuid` = `edari-party:<Seq>`، مجموعة مستقلة باسم الإداري، تُعدّ في `summary.unmappedParties`. **لا مطابقة بالاسم** مع أي بطاقة أمين (لا في الموقع ولا في ذكاء الزبائن). |
| مادة بلا ربط | السطر باسم مادة الإداري ووحداتها، `itemGuid` فارغ و`edariItemId` معبّأ. القيمة لا تعتمد على معرّف الأمين. |
| الرصيد قبل/بعد الفاتورة | من دفتر الإداري عند الفاتورة (`invoiceBalanceProof`): `prevBalance`/`newBalance` مع `balanceProof = "edari_ledger"`. بلا إثبات ⇒ `unproven` ولا رقم. |
| PDF نسخة الزبون | `edariInvoiceDocFields` في `src/app.js`: المعادلة يجب أن تُغلق (بيع: الجديد = السابق + القيمة − الحسم − الدفعة؛ مرتجع: الجديد = السابق − القيمة + الحسم) وإلا لا مستند. بلا إثبات ⇒ PDF بلا أي سطر رصيد. لا ربط بدفتر الأمين ولا ببطاقة بالاسم. |
| الترقيم | أرقام الإداري. المنقول من الأمين يحمل `ameenRef` ويُعرض «رقم الأمين القديم». |
| مصدر واحد للمجال | الموقع ودالتا `customer-credit-snapshot` و`customer-inactivity-alert` يقرؤون تقرير `summary.provider = "edari"` وحده (يختمه الخادم عند النشر). **لا رجوع إلى تقرير الأمين المجمّد**: غياب تقرير الإداري يظهر «لم يصل تقرير فواتير الإداري بعد». لا يُدمج جدول `ameen_invoices` فوق تقرير الإداري، ولا يُبنى تقرير من صفوفه بلا لقطة. |
| مستند مرفوض | يُعزل وحده (لا رقم مختلق)، ويُسجَّل في `summary.refusedDocuments` (رقم، تاريخ، دفتر، رمز، سبب، طرف) مع `summary.complete = false` و`refusedCount`؛ مجموعة الزبون تحمل `incomplete`/`refusedBills`. الموقع يعرض «تقرير الفواتير غير مكتمل…» وعلى الزبون «القائمة ناقصة». ما يطال الكل (خريطة هويات تالفة، قسم print غير مثبت) يوقف التقرير كما كان. المرفوض قبل بداية النافذة لا يُحتسب. |
| رصيد البطاقة | ما دامت الأرصدة من تقرير أمين (بلا `provider = edari`) والفواتير من الإداري، يُسمّى رصيد البطاقة «رصيد الأمين المجمّد (منذ 10/12/2026)» في البطاقة ولوحة البيع وسند القبض والكشف، مع ملاحظة أنه لا يشمل فواتير الإداري ودفعاته. رصيدا «قبل/بعد» الفاتورة من دفتر الإداري وحده. |
| مجال النشر | الهجرة 39: `customer_invoices` يتبع `invoices` لا `receivables`. `tools/push-customer-invoices.ps1` يخمل حين لا يكون `invoices` على الأمين. |

## صلاحيات الزبائن (فُحصت على الإنتاج قراءةً، 2026-12-10)

- لا حساب دخول للزبائن على الموقع. `inventory_reports` و`ameen_invoices` و`shared_documents`: RLS للموظفين (`is_staff()`) وحدهم؛ `anon` بلا سياسة قراءة.
- الزبون يصله المستند وحده: ملف PDF، أو رابط `receipt.html?t=<public_token>` (UUID عشوائي). `get_shared_document` يعيد مستنداً واحداً بالرمز الكامل، ولا يسرد شيئاً؛ مسار الرمز القديم القصير أُغلق نهائياً في 2026-08-24.
- لذلك «لا يرى زبون فواتير غيره» يتوقف على صحة **نسبة الفاتورة لزبونها** قبل إصدار المستند — وهذا ما تحميه قواعد الهوية أعلاه (لا اسم، لا تخمين، مجموعة مستقلة لغير المربوط).
- روابط `shared_documents` (فحص قراءة 2026-12-10): 207 مستندات (وصولات ومبيعات الموقع)، آخرها 2026-11-07؛ لا صلاحية زمنية ولا إلغاء. فواتير الإداري في هذه الميزة لا تمرّ بالروابط: PDF يُبنى في متصفح الموظف. المقترح `supabase/proposed/40-shared-document-expiry-revoke.sql` (+ تراجع، فحص `scripts/check-shared-document-links-sql.mjs`): عمودا `expires_at`/`revoked_at` اختياريان، الروابط القائمة تبقى تعمل، إلغاء وتحديد صلاحية للموظفين وحدهم، بلا صلاحية افتراضية (قرار المالك). غير مطبّق.

## خطة التفعيل والتراجع (كل مرحلة بموافقة المالك الصريحة)

| # | المرحلة | التنفيذ | التحقق | التراجع |
|---|---|---|---|---|
| 0 | مطابقة حية قبل الدمج | نسخة معزولة من الفرع على OZK2026، لقطة قراءة فقط، المنتِج جافاً، مقارنة 20 فاتورة مع الإداري | **نُفّذت 2026-12-10 على 425f39f: 20/20 مطابقة** (أسطر، حسم، دفعة، رصيدا قبل/بعد؛ 5 مرتجعات)، صفر مرفوض، 1619 فاتورة لـ66 زبوناً، balancesProven 1619/1619 | لا شيء يُكتب |
| 1 | الهجرة 39 | ملف لصق ذرّي في SQL Editor (لا أثر وحده: لا ناشر يرسل الفواتير بعد) | `schema_migrations` فيها 20261210200000 مرة؛ السطر المستبدَل مرة واحدة؛ ACL كما هي | ملف التراجع يرفض ما دام invoices≠receivables؛ التراجع الفعلي = المرحلة 3 بلا تفعيل الناشر. الهجرة لا تكتب صفاً |
| 2 | الدمج ونشر الويب | squash بعد CI + Codex على آخر commit | الموقع يقول «لم يصل تقرير فواتير الإداري بعد» حتى المرحلة 3 (دقائق)؛ لا أرقام أمين | `git revert` للدمج ونشر جديد (بموافقة) |
| 3 | Windows | `windows-release` ثم البوابة DryRun/Deploy على OZK2026؛ **شرط مسبق: `reference\identity-approved.json` غير موجود في ProgramData حالياً، والناشر يرفض العمل بدونه (fail-closed)** ⇒ يُنسخ ملف الهويات المعتمد (sha 31fd5ead…) إليه بموافقة؛ تفعيل الناشر للفواتير؛ سكربت الأمين يخمل تلقائياً | أول تقرير `provider = edari` خلال دقائق؛ عيّنة PDF؛ `refusedCount`؛ لا تقرير أمين جديد | حذف `publish-enabled.flag` يوقف النشر (يبقى آخر تقرير إداري ظاهراً بوقته)؛ البوابة Rollback للإصدار السابق |
| 4 | دالتا Edge | من الـMac: `supabase functions deploy customer-credit-snapshot` و`customer-inactivity-alert` بعد ظهور تقرير الإداري | تشغيل واحد لكل دالة بلا خطأ | إعادة نشر النسخة السابقة من `main` قبل الدمج |

مزامنة الأسعار الآلية من الموقع إلى الإداري تبقى مؤجّلة (قرار المالك) ولا تمسّها أي مرحلة. مزوّد الذمم لا يتغيّر.

## نطاق الملفات

- `accounting-provider/adapters/edari-odbc/customer-invoices.js` — بناء التقرير.
- `accounting-provider/workers/edari-report-publisher.js` — المجال `invoices`.
- `supabase/proposed/39-customer-invoices-domain.sql` و`-rollback.sql`.
- `tools/push-customer-invoices.ps1` — حارس المجال.
- `src/supabase-client.js` (`getCustomerInvoicesReport`)، `src/live-invoices.js` (`mergeLiveInvoices`)، `src/app.js` (`edariInvoiceDocFields`، `customerInvoiceEntryFor`، `invoicesSourceNote`).
- `src/customer-intelligence.js` و`supabase/functions/_shared/customer-intelligence.js` (متطابقان).

## القيود الثابتة

- لا كتابة في الإداري. لا تغيير على الطباعة أو المزامنة الحالية. لا فواتير ليرة على شاشة الدولار.
- لا مطابقة اسم بين زبون الإداري وبطاقة أمين؛ الربط بالـidentity map المعتمد وحده.
- لا رقم رصيد على ورقة الزبون بلا إثبات من دفتر الإداري.

## الفحوص الإلزامية

- `node --test accounting-provider/__tests__/edari-customer-invoices.test.mjs accounting-provider/__tests__/edari-report-publisher.test.mjs`
- `node scripts/check-edari-customer-invoices-site.mjs`، `node scripts/check-invoice-ledger-binding.mjs`، `node scripts/check-live-invoices.mjs`
- `node scripts/check-accounting-provider-sql.mjs` بمستخدم غير root (Postgres مؤقت؛ يشمل 39).
- `npm run check`.

## الخطوة التالية

مطابقة حية على OZK2026 (الخطوة 2) ثم قرار المالك على التفعيل. بعدها: تحويل الذمم (الأرصدة وكشف الحساب) إلى الإداري، ثم تفعيل تحديث الأسعار الآلي.

## المزامنة التلقائية كل دقيقة (قرار المالك 2026-12-12)

النشر الأول اليدوي: 2026-12-12 10:20Z (التقرير 98dacca2، 63 زبوناً، 837 فاتورة، مطابقة عينة 20/20). الهجرة 39 مطبّقة.

- **نشر عند التغيير فقط:** `edari-report-publisher.js --state-file` يقارن SHA-256 للحمولة (بلا `summary.syncedAt` وأخواتها،
  و`report_date` داخلها فيُنشر حتماً في يوم جديد) ببصمة آخر نشر ناجح في `published-state.json`. بلا تغيير ⇒ لا صف في
  `inventory_reports`، ويتقدّم `accounting_provider_status.last_sync_at` وحده (مؤشر آخر مزامنة ناجحة). البصمة تُحفظ بعد
  نجاح النشر فقط.
- **دورة واحدة في كل مرة:** قفل حصري `publisher.lock` في مجلد الحالة (يفلت تلقائياً بانتهاء العملية) + IgnoreNew في المهمة.
- **الأعطال:** أي عطل قبل النشر (لقطة، منتِج، مراجع، env) يُبلَّغ مرة واحدة `--report-failure ... --apply` (مع علم النشر
  فقط) ⇒ `connection=error`.
- **التنبيهات (الهجرة المقترحة 41، تبدأ معطّلة):** trigger على الحالة: 3 أعطال متتالية ⇒ تنبيه واحد، أول نجاح بعد أي تنبيه ⇒
  رسالة عودة واحدة؛ `accounting_sync_watchdog(10)` كل دقيقة (pg_cron) ⇒ تنبيه واحد عند أكثر من 10 دقائق بلا مزامنة ناجحة
  (يكشف انطفاء OZK2026). التفعيل سطر `update ... set enabled = true` بعد أول دورة ناجحة للمهمة.
- **الموقع ودالتا Edge:** `applyInvoicesSyncStatus` في `customer-intelligence.js` (المحرك المشترك) يمدّ `summary.syncedAt`
  إلى آخر مزامنة ناجحة بشروط: تقرير إداري، حالة الإداري نفسه، ok، أحدث من التقرير وليس في المستقبل. الموقع يقرأ الحالة
  عبر `accounting_invoices_sync_status()` (موظفون فقط)، والدالتان من الجدول مباشرة. قبل 41 لا أثر (الدالة غائبة ⇒ null).
- **المهمة:** `tools/register-edari-report-publisher-task.ps1` (كل دقيقة، LOQ S4U، عبر مشغّل البوابة). مدة الدورة ~18 ث.
- **التراجع:** حذف `publish-enabled.flag` (مدير) أو تعطيل المهمة؛ 41 لها ملف تراجع؛ دالتا Edge: إعادة نشر النسخة السابقة.
- الفحوص: `node --test accounting-provider/__tests__/edari-report-publisher.test.mjs`، `node scripts/check-edari-sync-alerts-sql.mjs`
  (غير root)، `node scripts/check-customer-intelligence.mjs` (العقد 128)، و`tools/tests/Test-EdariReportPublisherCycle.ps1` (5.1 في CI).
