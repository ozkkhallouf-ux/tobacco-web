# فصل الإداري عن مكوّنات الأمين (بلا حذف)

قرار عمر 2026-12-30: تُفصل الأجزاء الحية للإداري عن ملفات الأمين الآن، ولا يُحذف أي ملف أو مهمة قبل استقرار 2027 سبعة أيام عمل
واعتماده القائمة النهائية.

| الجزء | الحالة |
|---|---|
| مخزون النشرة من الإداري (كان داخل `ameen-sync-agent.ps1`) | مهمة مستقلة جاهزة، غير مسجّلة على الجهاز |
| قالب الفاتورة ← `tools/invoice-print/`، ومكتبات الأرشفة ← `tools/document-archive/lib/` | منقولة في الكود؛ المسارات القديمة ملفات تحويل باقية |
| أداة A4 كانت تقرأ 4 ملفات SQL للأمين عند الإقلاع | تُحمَّل عند أول طلب للأمين وحده (`lib/ameen-source.js`)؛ تحتاج تثبيتاً كمسؤول على OZK2026 وOZKUSER |

## القوالب والمكتبات المحايدة
- لكل مجلد `package.json` خاص (`commonjs`)، فلا يعتمد القالب على `tools/ameen-autoprint/package.json`.
- الحارس `scripts/check-edari-without-ameen-files.mjs` يحمّل عمال الإداري وأداة A4 ويبني فاتورة من نسخة بلا مجلدات الأمين.
- يبقى في `tools/drive-invoice-archive/` حتى قرار الحذف: عامل الأمين واستعلاماته، و`config.json` على الجهاز، و`node_modules` (puppeteer-core)
  الذي يستعمله عامل أرشفة الإداري. نقل الأخيرين خطوة على الجهاز، لا في الكود.
- بعد الإصدار تُضاف ملفات `tools/invoice-print/` إلى `gate-config.json` المثبّت كما في `gate-config.example.json`.

## مخزون النشرة
- `tools/lib/bulletin-stock.ps1`: الدوال نفسها منقولة حرفياً (المطابقة بالاسم، حدود الوحدة الكاملة، عمر التقرير 30 دقيقة)، وأضيف
  `-DryRun`. هي كاتب `approved_price_items.stock_qty` الوحيد، يفرضه `check-amanat-price-bulletin-isolation.mjs`.
- **الحداثة (2026-12-30، من اختبار حي على OZK2026):** الناشر لا يضيف تقريراً حين لا يتغيّر المخزون، فكان تقرير عمره 97 دقيقة
  مرفوضاً رغم سلامة الناشر، ولو فاتت دورةٌ تغييراً بقيت النشرة عليه. الآن يُقبل التقرير القديم إن أكده الناشر خلال 30 دقيقة
  (`accounting_provider_status.last_sync_at` والاتصال `ok`)، مرة كل ربع ساعة لتقليل القراءة.
- `tools/edari-read/sync-edari-bulletin-stock.ps1`: دورة واحدة بلا أي إعداد أو ملف للأمين. اختبارها يشغّلها من نسخة لا تحوي إلا ملفاتها.
- `ameen-sync-agent.ps1` يستعمل المكتبة نفسها ويبقى يعمل حتى يثبت البديل.

### التبديل على OZK2026 (بموافقة عمر، بعد إصدار Windows)
1. إضافة «TOBACCO Edari Bulletin Stock» إلى `pauseTasks` في `gate-config.json` المثبّت (مسؤول).
2. بحساب LOQ: `.\tools\edari-read\sync-edari-bulletin-stock.ps1 -DryRun`. المهمة القديمة تعمل بحساب OZKSync، فهذه الخطوة تثبت أن
   إعدادات `TOBACCO_*` عند LOQ صالحة.
3. `.\tools\register-edari-bulletin-stock-task.ps1`، ثم تعمل المهمتان معاً يوم عمل. لا تعارض: القاعدة والتقرير واحد، ولا يُكتب إلا صف تغيّر.
4. `Disable-ScheduledTask 'TOBACCO Ameen Sync'` (تعطيل لا حذف). الرجوع: `Enable-ScheduledTask` ثم تعطيل الجديدة.
