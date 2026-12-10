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
| تقريران لمصدر واحد | الموقع يعتمد أحدث تقرير `summary.provider = "edari"` متى وُجد، والأمين احتياط فقط. لا يُدمج جدول `ameen_invoices` فوق تقرير الإداري. |
| مجال النشر | الهجرة 39: `customer_invoices` يتبع `invoices` لا `receivables`. `tools/push-customer-invoices.ps1` يخمل حين لا يكون `invoices` على الأمين. |

## صلاحيات الزبائن (فُحصت على الإنتاج قراءةً، 2026-12-10)

- لا حساب دخول للزبائن على الموقع. `inventory_reports` و`ameen_invoices` و`shared_documents`: RLS للموظفين (`is_staff()`) وحدهم؛ `anon` بلا سياسة قراءة.
- الزبون يصله المستند وحده: ملف PDF، أو رابط `receipt.html?t=<public_token>` (UUID عشوائي). `get_shared_document` يعيد مستنداً واحداً بالرمز الكامل، ولا يسرد شيئاً؛ مسار الرمز القديم القصير أُغلق نهائياً في 2026-08-24.
- لذلك «لا يرى زبون فواتير غيره» يتوقف على صحة **نسبة الفاتورة لزبونها** قبل إصدار المستند — وهذا ما تحميه قواعد الهوية أعلاه (لا اسم، لا تخمين، مجموعة مستقلة لغير المربوط).
- ملاحظة غير مُعالَجة هنا: روابط `shared_documents` لا تنتهي صلاحيتها.

## ترتيب التفعيل (كل خطوة بموافقة المالك)

1. مراجعة الـPR (CI + Codex) ثم الدمج ونشر الويب. لا يغيّر شيئاً وحده: لا تقرير إداري بعد، والموقع يبقى على تقرير الأمين.
2. على OZK2026 (قراءة فقط): تشغيل المنتِج جافاً على لقطة حية ومطابقة عيّنة فواتير مع الإداري (رقم، تاريخ، أصناف، كميات، أسعار، إجمالي، حسم، دفعة، رصيد قبل/بعد) وقائمة `unmappedParties`.
3. تطبيق الهجرة 39 (ملف لصق ذرّي) **ونشر** `push-customer-invoices.ps1` المحدّثة عبر بوابة Windows **وتفعيل** الناشر (`publish-enabled.flag`، مهمة مجدولة) في نافذة واحدة.
4. التحقق على الموقع: تقرير `provider = edari` هو المعروض، عيّنة PDF مطابقة، لا فاتورة أمين مكرّرة.
5. الدوال الطرفية `customer-credit-snapshot` و`customer-inactivity-alert` تستعمل `_shared/customer-intelligence.js` المعدّل: تُنشر من الـMac بيد المالك مع الخطوة 3.

التراجع: حذف `publish-enabled.flag` يوقف النشر فوراً؛ إعادة `push-customer-invoices.ps1` السابقة تعيد تقرير الأمين؛ صفوف الإداري تُحذف من `inventory_reports` (المصدر `ameen_customer_invoices` و`summary->>provider = 'edari'`) كي يعود الموقع للأمين؛ `39-*-rollback.sql` يرفض ما دام المجالان على مزوّدين مختلفين.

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
