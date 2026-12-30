# فصل الإداري عن مكوّنات الأمين (بلا حذف)

قرار عمر 2026-12-30: تُفصل الأجزاء الحية للإداري عن ملفات الأمين الآن، ولا يُحذف أي ملف أو مهمة قبل استقرار 2027 سبعة أيام عمل
واعتماده القائمة النهائية.

| الجزء | الحالة |
|---|---|
| مخزون النشرة من الإداري (كان داخل `ameen-sync-agent.ps1`) | مهمة مستقلة جاهزة، غير مسجّلة على الجهاز |
| قالب الفاتورة (`tools/ameen-autoprint/`) ومكتبات الأرشفة (`tools/drive-invoice-archive/lib`) | بعد دمج عمل 2027 على الطباعة وتأكيده على الجهازين |
| أداة A4 تقرأ 4 ملفات SQL للأمين عند الإقلاع | مع السابق، وتحتاج تثبيتاً كمسؤول على OZK2026 وOZKUSER |

## مخزون النشرة
- `tools/lib/bulletin-stock.ps1`: الدوال نفسها منقولة حرفياً (المطابقة بالاسم، حدود الوحدة الكاملة، عمر التقرير 30 دقيقة)، وأضيف
  `-DryRun`. هي كاتب `approved_price_items.stock_qty` الوحيد، يفرضه `check-amanat-price-bulletin-isolation.mjs`.
- `tools/edari-read/sync-edari-bulletin-stock.ps1`: دورة واحدة بلا أي إعداد أو ملف للأمين. اختبارها يشغّلها من نسخة لا تحوي إلا ملفاتها.
- `ameen-sync-agent.ps1` يستعمل المكتبة نفسها ويبقى يعمل حتى يثبت البديل.

### التبديل على OZK2026 (بموافقة عمر، بعد إصدار Windows)
1. إضافة «TOBACCO Edari Bulletin Stock» إلى `pauseTasks` في `gate-config.json` المثبّت (مسؤول).
2. بحساب LOQ: `.\tools\edari-read\sync-edari-bulletin-stock.ps1 -DryRun`. المهمة القديمة تعمل بحساب OZKSync، فهذه الخطوة تثبت أن
   إعدادات `TOBACCO_*` عند LOQ صالحة.
3. `.\tools\register-edari-bulletin-stock-task.ps1`، ثم تعمل المهمتان معاً يوم عمل. لا تعارض: القاعدة والتقرير واحد، ولا يُكتب إلا صف تغيّر.
4. `Disable-ScheduledTask 'TOBACCO Ameen Sync'` (تعطيل لا حذف). الرجوع: `Enable-ScheduledTask` ثم تعطيل الجديدة.
