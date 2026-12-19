# تحليل المبيعات (route `salesAnalytics`)

## الحالة الحالية
- مدموج (#565، main 6f2bf00) والهجرة 58 مطبّقة على الإنتاج (2026-12-19). الدورة التلقائية خطوة ثالثة في `tools/edari-read/run-edari-control-scan.ps1` (مهمة «TOBACCO Edari Control Scan» كل 15 دقيقة) على **لقطة الرقابة نفسها**: لا قراءة إداري إضافية ولا مهمة جديدة. تعمل فقط مع `-Apply` ووجود `C:\ProgramData\OZK\control\sales-analytics-apply-enabled.flag`؛ فشلها يُسجَّل في `status.json` (`salesAnalytics`) و`SALES FAIL` في السجل ولا يُفشل دورة الرقابة. الإيقاف = حذف العلم.
- قبل الهجرة تعرض الصفحة «غير مفعّل بعد» بدل خطأ؛ بعد الهجرة وقبل أول مرور ناجح: «لم تكتمل أي مزامنة».

## المصدر الموثوق
- لقطة الإداري الكاملة (`ozk.edari-snapshot.v1`، `full`): رؤوس الفواتير (`Kind`/`Book` من `mapping.books`، `UnPosted`)، الأسطر (`Quant` بالوحدة الأولى — مثبت `Σ Quant×Price = Total`)، بطاقات المواد (`Group1`، `Unt1/Unt2/UFactor2`)، مجموعات المواد.
- مفتاح المادة الثابت = مفتاح تقرير المخزون نفسه (`keyByItemId` من `edari-stock-rows.js` مع خريطة الهوية المعتمدة)، لا الرقم ولا الاسم.
- المخزون: أحدث `inventory_reports` من `ameen_sql_agent` بـ`summary.provider='edari'` (المستودعات المستثناة مستثناة أصلاً هناك).
- الأرقام = المرحّل وحده (كتقرير الإداري)، وغير المرحّل يُعلن منفصلاً.

## نطاق الملفات
- عامل: `accounting-provider/workers/sales-analytics-canonical.js` (نقي) و`accounting-provider/workers/edari-sales-analytics.js` (CLI؛ جاف افتراضياً ويكتب أدلة مستقلة: `group-months.json`، `daily-unit-totals.json`، `evidence.json`).
- SQL: `supabase/proposed/58-control-sales-analytics.sql` + `58-control-sales-analytics-rollback.sql` (قائمة قرّاء بمعرّف المالك؛ حقائق يومية بمفتاح sha256؛ أيام المرور مرحلية في `control_sales_day_stage` ويطبّقها إنهاء المرور في معاملة واحدة، فلا يرى المالك خليط مرورين، ومرور فشل لا يغيّر شيئاً).
- واجهة: `src/sales-analytics.js` (محرك نقي)، `src/sales-analytics-view.js`، `src/sales-analytics.css`، `public/vendor/echarts-6.1.0/` (Apache-2.0، يُحمَّل كسولاً بـSRI).

## قيود ثابتة
- لا مبالغ ولا كلفة ولا أسماء زبائن في هذه الواجهة أو دوالها.
- لا جمع لوحدات مختلفة؛ الكرتونة فقط لمادة معاملها > 1 ووحدتاها باسمين مختلفين؛ تغيّر المعامل يُسجَّل تاريخياً ويُسقط المقارنة إلى الوحدة الأولى.
- فترة ناقصة التغطية ⇒ «المقارنة غير متاحة»؛ شهر بلا تغطية = غير متاح لا صفر؛ الشهر الجاري أيامه المكتملة فقط مقابل المدة نفسها.
- `is_owner()` وحده لا يكفي (حساب مزامنة Windows دوره owner): القراءة لقائمة `control_sales_readers` فقط، والكتابة لعامل المحاسبة عبر `control_ingest_batch`.
- تحذير تاريخي للمعامل (تغيّر داخل الفترة) ⇒ العرض بالوحدة الأولى فعلاً.
- الصفحة تستبدل #app فتربط أزرار الغلاف بنفسها (تسجيل الخروج خصوصاً).
- لا تخزين دائم للنتائج (لا localStorage/sessionStorage، وSupabase خارج كاش الـSW)، وتُمسح عند الخروج أو تبديل الحساب.
- ECharts ليس في `index.html` ولا في التحميل المسبق للـSW؛ ترقيته = مجلد إصدار جديد + بصمة SRI جديدة.
- التصنيف بالمجموعة الحالية للمادة (لا تاريخ لتغيّر المجموعة في المصدر). لا يوجد «شركة» في الإداري؛ المجموعة هي المستوى الأعلى.

## فحوص إلزامية
- `scripts/check-sales-analytics.mjs` (المحرك)، `scripts/check-sales-analytics-ui.mjs` (متصفح: مالك/غير مالك/هاتف/فاتح/داكن)، `accounting-provider/__tests__/sales-analytics.test.mjs`، `scripts/check-control-sql.mjs` (SUITES[58]، Postgres معزول كمستخدم غير root)، ثم `npm run check`.

## الخطوة التالية
- بعد إصدار Windows: إنشاء العلم بعد نجاح التعبئة التاريخية والمطابقة المستقلة، ثم مراقبة ثلاث دورات.
- انتقال 2027: يجب أن تستمر خريطة الهوية (مفاتيح الأمين/`edari-item:<Seq>`) عبر إعادة الترقيم، وإلا تبدأ المواد بمفاتيح جديدة.
