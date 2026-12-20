# خريطة التأثير والفحص

استخدم هذا الجدول قبل تعديل أي ملف. إذا شملت المهمة أكثر من مجال، طبّق فحوص كل المجالات المشمولة.

| المجال | ملفات نموذجية | مخاطر الارتباط | الحد الأدنى للتحقق |
|---|---|---|---|
| المبيعات | `src/app.js`, `src/number-normalizer.js`, `src/daily-sales-chart.js`, `tools/push-sales-line-items.ps1`, `supabase/sales-line-items-atomic-refresh.sql` | الفاتورة، المخزون، الرصيد، الطباعة | `npm.cmd run check` + اختبار فاتورة وحساب مستقل عند تغيير الحسابات |
| النشرات | `src/app.js`, `src/price-list-template.js`, `scripts/generate-*`, `scripts/exchange-rate.json`, `public/downloads/` | السعر، الصرف، الثيم، الكاش، PDF | فحص المشروع + التوليد + مطابقة الأسعار + فحص بصري للفاتح والداكن عند تغير الشكل |
| المخزون | `src/business-snapshot.js`, `src/inventory-recon-calc.js`, `tools/ameen-sync-agent.ps1` | النشرات، الشراء، التنبيهات | فحص المشروع + مقارنة مستقلة مع حركات الأمين |
| الأرصدة | `src/app.js`, `tools/ameen-customer-balances-query.sql`, `tools/push-ameen-account-balances.ps1` | كشف الحساب، الفاتورة، الائتمان | فحص المشروع + مقارنة رصيد وحركات مع `ac000` |
| ذكاء الزبائن | `src/customer-intelligence.js`, `src/customer-intelligence-view.js`, `src/customer-intelligence.css`, `tools/push-customer-invoices.ps1`, `scripts/check-customer-intelligence*.mjs` | الأرصدة، الائتمان، حصر المالك، حداثة المصادر | فحص المشروع + مقارنة عيّنة زبون مع كشف الأمين؛ ممنوعة أي كتابة على الأمين |
| الرقابة المالية والإدارية | `src/control-*.js`, `src/control-center-view.js`, `accounting-provider/workers/control-canonical.js`, `accounting-provider/workers/edari-control-scan.js`, `supabase/proposed/5[2-6]-control-*.sql` | الفواتير، الأسعار، الذمم، الصناديق، الربح، تيليغرام | فحوص `check-control-*` + SQL معزول؛ رقابة فقط بلا كتابة على الإداري/الأمين/الأسعار/الأرصدة |
| تحليل المبيعات | `src/sales-analytics*.js`, `public/vendor/echarts-6.1.0/`, `accounting-provider/workers/{sales-analytics-canonical,edari-sales-analytics}.js`, `supabase/proposed/58-control-sales-analytics*.sql` | قراءة فقط: لقطة الإداري، تقرير المخزون، مسار المالك | `check-sales-analytics*` + `sales-analytics.test.mjs` + SQL معزول (58)؛ لا مبالغ ولا زبائن |
| واجهة الكمبيوتر OZK UI 2.0 | `src/ozk-ui2.js`, `src/ozk-ui2.css`, `src/ozk-ui2-icons.js`, `src/config.js` (`ui2`) | التنقل والصلاحيات (إسقاط للقائمة الجانبية)، واجهة الهاتف، أزرار الوحدات المحقونة | `check-ozk-ui2-nav.mjs` + `check-critical-journeys.mjs`؛ لقطات الهاتف يجب أن تبقى مطابقة |
| المشتريات | `src/purchase-*`, `tools/pull-purchase-invoices-from-ameen.ps1`, `supabase/purchase-*` | التكلفة، المخزون، المورد، كتابة الأمين | فحص المشروع؛ لا كتابة فعلية للأمين بلا إذن صريح |
| مزامنة الأمين | `tools/ameen-*`, `tools/push-*`, `tools/register-*` | كل التقارير المحاسبية وجدولة Windows | فحص السكربت + مهمة الجدولة + دليل حديث خاص بالعملية؛ نجاح المجدول وحده لا يكفي |
| أحداث فواتير الأمين | `tools/ameen-invoice-event-agent.ps1`, `tools/ameen-invoice-events-lib.ps1`, `tools/ameen-invoice-agent-monitor.ps1`, `supabase/proposed/18-ameen-invoice-events.sql` | تكرار فاتورة، ترتيب الأحداث، حمل على الأمين، كتابة غير مقصودة | `npm run check` (يشمل SQL حياً واختبار PowerShell) + `ps51-compat`؛ لا تفعيل بلا موافقة المالك |
| الطباعة | منطق PDF/الفاتورة في `src/`، وجسر الطباعة المركزي خارج هذا المستودع | طابعة خاطئة، تكرار وصل، عملة/رصيد | PDF بصري أو ورقة فعلية حسب نوع المهمة؛ لا ادعاء نجاح طابعة بلا خروج ورق |
| الأرشفة إلى iCloud (ماك) | `tools/mac-archive-bridge/`, `src/icloud-archive.js`, نقاط الربط في `src/app.js`, `index.html` (CSP) | كسر تصدير/طباعة قائمة، توسيع CSP، كتابة خارج المجلد المقصود | `npm run check` + تصدير مستند فعلي من الماك + التأكد أن إطفاء الجسر لا يكسر التصدير |
| الإشعارات والنشر | `src/web-push.js`, `supabase/functions/`, `.github/workflows/`, `public/service-worker.js` | أسرار، RLS، كاش قديم، وصول عام | فحص المشروع + CI + endpoint/URL حي؛ ظهور الإشعار على الجهاز يحتاج تأكيداً فعلياً |

## فحوص مشتركة لكل مهمة

1. `git diff --check`.
2. `npm.cmd run check`.
3. مراجعة أن diff يخص الملفات المحجوزة فقط.
4. رفع `CACHE_NAME` فقط عند تغيير ملفات منشورة ستصل للمستخدمين.
5. تحديث تقرير الموضوع بالحالة المثبتة قبل التسليم.
6. إن كان التعديل إصلاحَ عطل إنتاجي حقيقي: اختبار انحدار يفشل قبل الإصلاح وينجح بعده — [سياسة اختبارات الانحدار](../regression-policy.md).
7. `npm run check:critical` إن مسّ التعديل الواجهة أو التنقّل أو الطباعة.
