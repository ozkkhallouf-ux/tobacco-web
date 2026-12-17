# منظومة الرقابة المالية والإدارية (مركز الرقابة)

## الحالة الحالية
- المشاريع الخمسة والتكامل مكتملة برمجياً على الفرع `claude/project-thread-hx6kt2` (PR #557 Draft). **غير مفعّلة**: الهجرات 52–57 مقترحة في `supabase/proposed/` ولم تُطبَّق، وأداة الفحص غير مسجّلة في أي مهمة، وتنبيهات تيليغرام مطفأة افتراضياً.
- الخطة والتصميم: `docs/control-suite/DESIGN.md`؛ السجل: `PROGRESS.md`؛ العمليات المعلقة: `PENDING.md`.

## المصدر الموثوق
- لقطات الإداري الخام (`ozk.edari-snapshot.v1`، الملف الشخصي `full`) عبر `accounting-provider/workers/control-canonical.js`.
- القاعدة: جداول `control_*` (append-only، triggers تمنع التعديل والحذف والتفريغ)، والكتابة عبر `control_ingest_batch` لعامل المحاسبة وحده.

## نطاق الملفات
- محركات: `src/control-core.js`، `src/control-audit-trail.js`، `src/control-sales-compliance.js`، `src/control-collections.js`، `src/control-cash-forecast.js`، `src/control-profitability.js`، `src/control-integration.js`.
- واجهة: `src/control-center-view.js` (سجل الرقابة والتبويبات)، `src/control-center-tabs.js` (م2–م5 والصورة الموحّدة)، `src/control-center.css`، مسار المالك `control` في `OWNER_ONLY_ROUTES`.
- عامل: `accounting-provider/workers/edari-control-scan.js` (جاف افتراضياً؛ `--apply` يتطلب ملف `control-apply-enabled.flag` + `OZK_CONTROL_APPLY=1`).
- SQL: `supabase/proposed/52-…57-*.sql` مع ملف رجوع لكل هجرة (الرجوع بالترتيب العكسي 57 → 52).

## القيود الثابتة
- رقابة فقط: لا تعديل لأي فاتورة أو سعر أو رصيد أو قيد، لا في الإداري ولا الأمين ولا Supabase خارج جداول `control_*`.
- لا ادعاء موظف أو وقت حدوث بلا دليل (`not_available_in_source` + نافذة زمنية).
- لقطة ناقصة أو انقطاع ≠ حذف؛ الحذف يحتاج مرورين كاملين متتاليين.
- لا خلط عملات؛ التعهد ليس قبضاً؛ لا احتساب مزدوج للذمم المرتبطة بتعهدات.
- الربحية «نهائية» فقط إن طابقت تقرير الربح اليومي للإداري لكل يوم؛ لا مؤشر من بيانات ناقصة.
- الأولويات الموحّدة تدمج الطابور والمحسوب بمفتاح `dedupeKey` واحد؛ الواجهة لا ترسل ولا تغيّر حالة الطابور.
- التنبيهات مطفأة حتى قرار المالك؛ لا إرسال تجريبي إلى تيليغرام الفعلي.

## الفحوص الإلزامية
- `scripts/check-control-{audit-trail,sales-compliance,collections,cash-forecast,profitability,integration}.mjs`، `scripts/check-control-center-ui.mjs`، `scripts/check-control-sql.mjs` (Postgres معزول؛ يُشغَّل كمستخدم غير root محلياً)، `accounting-provider/__tests__/control-scan.test.mjs`، ثم `npm run check`.

## الخطوة التالية
- مراجعة Codex على الـPR، ثم قرارات المالك في `docs/control-suite/PENDING.md` (تطبيق الهجرات، تشغيل الفحص على OZK2026، التنبيهات).
