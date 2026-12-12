# فواتير الزبائن بالدولار على الموقع من الإداري

## الحالة الحالية (2026-12-12)

- #499 مدموج. مجال `invoices` على الإداري، وأول تقرير `provider = edari` نُشر يدوياً بموافقة المالك (2026-12-12 10:20Z، 63 زبوناً، 837 فاتورة). سكربت الأمين للفواتير خامل (آخر تقرير أمين 09:52Z).
- **المزامنة الآلية كل دقيقة مبنية على فرع `claude/edari-invoices-autosync` وغير مفعَّلة:** لا تسجيل مهمة، لا هجرة 41، لا نشر دالتي Edge قبل موافقة المالك.
- مجال `receivables` ما زال على الأمين مع ظل الإداري؛ المخزون والأرصدة على الأمين بلا تغيير.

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

## المزامنة الآلية كل دقيقة (فرع `claude/edari-invoices-autosync`)

| المسألة | القاعدة |
|---|---|
| الجدولة | `tools/register-edari-report-publisher-task.ps1` (الافتراضي `-IntervalMinutes 1`)؛ التسجيل بموافقة المالك وحدها. `-WhatIf` يعرض ولا يسجّل. |
| منع التداخل | `publisher.lock` في `--state-dir` (إنشاء حصري). دورة ثانية أثناء الأولى ⇒ `status: "locked"` وتخرج بلا عمل. قفل أقدم من `--lock-stale-minutes` (5) يُستولى عليه (عملية ماتت). |
| النشر عند التغيّر فقط | بصمة `payloadHash` على JSON قانوني بلا الحقول المتقلبة (`VOLATILE_KEYS`: `syncedAt`…). مطابقة آخر نشر (`last-published.json`، يُكتب ذرياً بعد نجاح النشر وحده) ⇒ `unchanged` بلا تقرير جديد. فلا تكرار فواتير ولا تقارير مكررة. |
| مؤشر آخر مزامنة ناجحة | كل دورة ناجحة (منشورة أو `unchanged`) تبلّغ `accounting_provider_report_status` بـ`ok` ⇒ `accounting_provider_status.last_sync_at` (invoices/edari) هو نبض الحياة، مستقل عن وقت التقرير. بدل إعادة النشر كل 30 دقيقة. |
| قراءة النبض | `customer-credit-snapshot` و`customer-inactivity-alert` (`readInvoicesHeartbeat`) و`/status` في `telegram-webhook`: الحداثة = الأحدث من وقت التقرير ونبض `edari:ok`، **لتقرير `provider = edari` وحده** — نبض الإداري لا يُحيي تقرير أمين قديماً. قراءة فقط، والفشل ⇒ وقت التقرير وحده. |
| التنبيهات (الهجرة 41) | `private.edari_sync_monitor` + trigger على `accounting_provider_status` + `pg_cron` كل دقيقة: 🚨 بعد 3 أعطال متتالية، ⏱️ بعد 10 دقائق بلا مزامنة ناجحة، ✅ عند العودة. تنبيه واحد لكل حادثة؛ فشل `notify_telegram` يُعاد في الدقيقة التالية. خامل ما دام `invoices` ليس على الإداري. عطل المراقب لا يكسر تبليغ الحالة. |
| ما لا يتغيّر | لا كتابة على الأمين ولا الإداري. المخزون والأرصدة على الأمين. |

### دالتا Edge — التوافق والنشر والتراجع (فُحص قراءةً 2026-12-12)

| الدالة | المنشور حالياً | يطابق commits | الفرق مع الفرع |
|---|---|---|---|
| `customer-credit-snapshot` v5 | `index.ts` + `_shared/customer-intelligence.js` | `00dc788e` (index) + `109f9de4` (shared) | فلتر `provider = edari` (#499) + النبض |
| `customer-inactivity-alert` v5 | `index.ts` + `_shared/customer-intelligence.js` + `_shared/telegram-format.js` | `0ec8e3f9` (index، shared) + `e8b60fa3` (format = main) | #367 و#450 في المكتبة المشتركة (منشوران أصلاً في credit-snapshot) + #499 + النبض |

- **التوافق مع بيانات الإداري:** تقرير الإداري الحي (63 زبوناً، 837 فاتورة) يحمل كل مفاتيح تقرير الأمين (العنصر: `customerGuid,customerAccountGuid,name,invoices,truncated`؛ الفاتورة: `guid,number,date,total,discount,payment,currency,currencyVal,isReturn,lines,customerGuid`) مع حقول زائدة فقط؛ صفر فاتورة بلا تاريخ أو إجمالي، صفر عنصر بلا `customerGuid`.
- **خطر النسخة المنشورة الآن:** تقرأ أحدث `ameen_customer_invoices` أيّاً كان مزوّده؛ هي اليوم على تقرير الإداري لأنه الأحدث، لكن أي تقرير أمين لاحق يعود فيغلبه. النشر من الفرع يغلق ذلك.
- **النشر (من الـMac، بعد الدمج وبموافقة):** `supabase functions deploy customer-credit-snapshot` ثم `supabase functions deploy customer-inactivity-alert` من `main`. التحقق: تشغيل واحد لكل دالة بلا خطأ، والسجل يُظهر قراءة تقرير `provider = edari`.
- **التراجع:** إعادة نشر النسخ المنشورة حالياً لا `main`: `git worktree add` على `00dc788e` مع `_shared/customer-intelligence.js` من `109f9de4` لـcredit-snapshot؛ و`0ec8e3f9` (مع `telegram-format.js` من `e8b60fa3`) لـinactivity-alert؛ ثم `supabase functions deploy` لكل واحدة.
- **`telegram-webhook` قرار منفصل:** المنشور v45 (آب 2026) متأخر أشهراً عن `main`؛ نشره يشحن تغييرات كثيرة لا تخص هذه الميزة. نبض `/status` لا يعمل قبل نشره، والبقية لا تتوقف عليه.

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
| 4 | دالتا Edge | من الـMac: `supabase functions deploy customer-credit-snapshot` و`customer-inactivity-alert` بعد ظهور تقرير الإداري | تشغيل واحد لكل دالة بلا خطأ | إعادة نشر النسخ المنشورة (`00dc788e`+`109f9de4`، `0ec8e3f9`+`e8b60fa3`)، راجع «دالتا Edge» أعلاه |
| 5 | المزامنة كل دقيقة | الهجرة 41 (SQL Editor) ثم تسجيل المهمة بدقيقة واحدة | دورتان: الأولى `published` أو `unchanged`، والثانية `unchanged` مع تقدّم `last_sync_at`؛ صف واحد في `private.edari_sync_monitor` | إلغاء تسجيل المهمة؛ ملف تراجع 41 |

مزامنة الأسعار الآلية من الموقع إلى الإداري تبقى مؤجّلة (قرار المالك) ولا تمسّها أي مرحلة. مزوّد الذمم لا يتغيّر.

## نطاق الملفات

- `accounting-provider/adapters/edari-odbc/customer-invoices.js` — بناء التقرير.
- `accounting-provider/workers/edari-report-publisher.js` — المجال `invoices`.
- `supabase/proposed/39-customer-invoices-domain.sql` و`-rollback.sql`.
- `tools/push-customer-invoices.ps1` — حارس المجال.
- `src/supabase-client.js` (`getCustomerInvoicesReport`)، `src/live-invoices.js` (`mergeLiveInvoices`)، `src/app.js` (`edariInvoiceDocFields`، `customerInvoiceEntryFor`، `invoicesSourceNote`).
- `src/customer-intelligence.js` و`supabase/functions/_shared/customer-intelligence.js` (متطابقان).
- `supabase/proposed/41-edari-invoices-sync-monitor.sql` و`-rollback.sql`، `scripts/check-edari-sync-monitor-sql.mjs`.
- `tools/edari-read/run-edari-report-publisher.ps1`، `tools/register-edari-report-publisher-task.ps1`.
- `supabase/functions/customer-credit-snapshot/index.ts`، `customer-inactivity-alert/index.ts`، `telegram-webhook/index.ts` (النبض).

## القيود الثابتة

- لا كتابة في الإداري. لا تغيير على الطباعة أو المزامنة الحالية. لا فواتير ليرة على شاشة الدولار.
- لا مطابقة اسم بين زبون الإداري وبطاقة أمين؛ الربط بالـidentity map المعتمد وحده.
- لا رقم رصيد على ورقة الزبون بلا إثبات من دفتر الإداري.

## الفحوص الإلزامية

- `node --test accounting-provider/__tests__/edari-customer-invoices.test.mjs accounting-provider/__tests__/edari-report-publisher.test.mjs`
- `node scripts/check-edari-customer-invoices-site.mjs`، `node scripts/check-invoice-ledger-binding.mjs`، `node scripts/check-live-invoices.mjs`
- `node scripts/check-accounting-provider-sql.mjs` بمستخدم غير root (Postgres مؤقت؛ يشمل 39).
- `node scripts/check-edari-sync-monitor-sql.mjs` (ثابت محلياً؛ سيناريوهات Postgres للهجرة 41 على CI)، `node scripts/check-customer-intelligence.mjs`.
- `npm run check`.

## الخطوة التالية

قرار المالك GO/NO-GO على: دمج فرع المزامنة، تطبيق 41، نشر دالتي Edge، تسجيل المهمة كل دقيقة؛ و`telegram-webhook` قرار منفصل. بعدها: تحويل الذمم إلى الإداري، ثم تحديث الأسعار الآلي.
