// ============================================================================
// بوابة Accounting Provider — المرحلة 1 (accounting-provider):
//   1. ثوابت الأمين في config/ameen.constants.json مطابقة حرفياً لكل ملف إنتاجي
//      يستعملها اليوم. فالإعداد المستقل لا ينجرف عن السلوك الحالي أبداً.
//   2. ثوابت الإداري كلها null وverified=false: لا معرّف إداري مخترع.
//   3. مزوّد الإداري لا يذكر جداول أو حقولاً أو أدوات اتصال (لا File15n، لا .nx1،
//      لا NxEm، لا ODBC، لا mssql): أي وصول يأتي من محوّل يُحقن بعد إثبات مساره.
//   4. المستهلكون الإنتاجيون محصورون بقائمة صريحة، يستوردون worker-gate وحده داخل try.
//   5. كل ملف يذكره وصف مزوّد الأمين موجود.
//   6. اختبارات الوحدة ببيانات وهمية.
// ============================================================================
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolRel = "accounting-provider";
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const require = createRequire(import.meta.url);

// ١) ثوابت الأمين = السلوك الحالي
const ameen = JSON.parse(read(`${toolRel}/config/ameen.constants.json`));
assert.equal(ameen.provider, "ameen");
const guidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
for (const [name, c] of Object.entries(ameen.constants)) {
  assert.match(c.value, guidRe, `${name}: قيمة GUID صغيرة الأحرف`);
  assert.ok(Array.isArray(c.usedIn) && c.usedIn.length > 0, `${name}: usedIn فارغ`);
  for (const rel of c.usedIn) {
    assert.ok(fs.existsSync(path.join(root, rel)), `${name}: الملف ${rel} غير موجود`);
    assert.ok(read(rel).toLowerCase().includes(c.value), `${name}: القيمة لم تعد موجودة في ${rel} — الإعداد انجرف عن الكود`);
  }
}

// ٢) ثوابت الإداري غير مخترعة
const edari = JSON.parse(read(`${toolRel}/config/edari.constants.json`));
assert.equal(edari.verified, false, "ثوابت الإداري يجب أن تبقى غير متحقق منها حتى دليل وموافقة");
assert.deepEqual(Object.keys(edari.constants).sort(), Object.keys(ameen.constants).sort(), "مفاتيح الإداري = مفاتيح الأمين");
for (const [name, c] of Object.entries(edari.constants)) {
  assert.equal(c.value, null, `${name}: قيمة إداري بلا دليل`);
}
// ٢ب) وسيلة الاتصال الرسمية بالإداري غير متحقق منها في المستودع: لا مجال يعمل على الإداري
//     (لا primary ولا shadow) قبل جواب المطوّر واختبار معزول وموافقة المالك.
for (const op of ["read", "write"]) {
  assert.ok(edari.access && edari.access[op], `access.${op} مفقود`);
  const a = edari.access[op];
  if (a.verified === false) {
    assert.equal(a.method, null, `access.${op}.method يجب أن يبقى null ما دام غير متحقق`);
    continue;
  }
  // متحقق: وسيلة الخادم الحي وحدها، بدليل وموافقة مالك مؤرّخة (لا قيم نائبة).
  assert.equal(a.verified, true, `access.${op}.verified`);
  // القراءة: الموصل الرسمي (ADO.NET، Native=True) أو Devart ODBC، كلاهما على الخادم الحي 16000 وحده. الكتابة: Devart المثبتة.
  const methodRe = op === "read" ? /^(nexusdb-ado-native|devart-odbc-nexusdb):server=127\.0\.0\.1:16000;alias=edari20\d\d(;|$)/ : /^devart-odbc-nexusdb:server=127\.0\.0\.1:16000;alias=edari20\d\d(;|$)/;
  assert.ok(methodRe.test(a.method || ""), `access.${op}.method: الخادم الحي فقط، لا embedded`);
  assert.ok(a.evidence && a.evidence.summary && a.evidence.files, `access.${op}: دليل ناقص`);
  if (op === "write") assert.deepEqual(a.domains, ["prices_write"], "access.write.domains: الكتابة المتحققة محصورة بمجال الأسعار وحده");
  assert.ok(a.evidence.approvedBy && !/REQUIRED/.test(a.evidence.approvedBy), `access.${op}: موافقة المالك مفقودة`);
  assert.ok(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(a.evidence.approvedAt || ""), `access.${op}: approvedAt ليس توقيتاً UTC`);
}

// ٣) لا افتراض لبنية الإداري ولا أدوات اتصال
const libDir = path.join(root, toolRel, "lib");
const libFiles = [];
(function walk(d) {
  for (const f of fs.readdirSync(d)) {
    const p = path.join(d, f);
    if (fs.statSync(p).isDirectory()) walk(p);
    else if (f.endsWith(".js")) libFiles.push(p);
  }
})(libDir);
const stripComments = (t) => t.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
for (const p of libFiles) {
  const code = stripComments(fs.readFileSync(p, "utf8"));
  const rel = path.relative(root, p);
  assert.doesNotMatch(code, /\bfile\d+[a-z]*n\b|\.nx1\b|NxEm|nxServer|odbc|mssql|tedious|SqlConnection|Edari429|require\(["']child_process["']\)|require\(["']net["']\)|fetch\(/i,
    `${rel}: يذكر بنية أو أداة اتصال — الوحدة يجب أن تبقى بلا وصول`);
}

// ٤) لا مستهلك إنتاجي بعد
const prodRoots = ["src", "tools", "ozk-print-bridge", "supabase/functions", "scripts"];
const offenders = [];
for (const r of prodRoots) {
  (function walk(d) {
    if (!fs.existsSync(d)) return;
    for (const f of fs.readdirSync(d)) {
      const p = path.join(d, f);
      if (f === "node_modules" || f === "__tests__") continue;
      if (p.startsWith(path.join(root, toolRel))) continue;
      if (fs.statSync(p).isDirectory()) { walk(p); continue; }
      if (!/\.(m?js|ts|ps1|psm1)$/.test(f)) continue;
      if (p === fileURLToPath(import.meta.url)) continue;
      // حارس اللوحة يقارن قواعد حداثتها بالمكتبة؛ فحص لا مستهلك إنتاجي.
      if (["check-accounting-provider-panel.mjs", "check-edari-without-ameen-files.mjs"].includes(path.relative(path.join(root, "scripts"), p))) continue; // فحصان لا مستهلكان إنتاجيان
      if (/accounting-provider[\\/]/.test(fs.readFileSync(p, "utf8"))) offenders.push(path.relative(root, p));
    }
  })(path.join(root, r));
}
// المرحلة 2: مستهلكان إنتاجيان فقط، وكلاهما يستورد worker-gate وحده داخل try، فتعذّر
// التحميل لا يوقف عامل الأمين. أي مستهلك جديد يُضاف هنا صراحة وبمراجعة.
const ALLOWED_CONSUMERS = ["tools/ameen-autoprint/watcher.js", "tools/drive-invoice-archive/worker.js"].map((p) => p.split("/").join(path.sep));
// مشغّلات Windows: لا تستورد شيئاً، بل تشغّل عامل إداري واحداً بعملية node مستقلة (لا تأثير على عمال الأمين).
// ناشر التقارير (المرحلة A): المنتِج (ملفات فقط) ثم الناشر، كلٌّ بعملية node مستقلة.
const ALLOWED_LAUNCHERS = {
  "tools/edari-write/run-edari-price-worker.ps1": ["accounting-provider/workers/edari-price-live.js"],
  "tools/edari-read/run-edari-report-publisher.ps1": ["accounting-provider/workers/edari-report-producer.js", "accounting-provider/workers/edari-report-publisher.js"],
  "tools/edari-read/run-edari-autoprint.ps1": ["accounting-provider/workers/edari-autoprint.js"],
  "tools/edari-read/run-edari-shadow.ps1": ["accounting-provider/workers/edari-shadow-run.js"],
  // منظومة الرقابة (2026-12-17): لقطة قراءة فقط ثم الفحص، والنشر إلى control_ingest_batch فقط مع العلم.
  "tools/edari-read/run-edari-control-scan.ps1": ["accounting-provider/workers/edari-control-scan.js", "accounting-provider/workers/edari-sales-analytics.js"],
  // أرشفة مستندات الإداري PDF إلى Drive وتيليغرام (2026-12-12): خامل ما لم يكن مجال الأرشفة على الإداري.
  "tools/edari-read/run-edari-archive.ps1": ["accounting-provider/workers/edari-archive.js", "accounting-provider/workers/edari-archive-staff.js", "accounting-provider/workers/edari-expense-alerts.js"],
  // مراقب إعدادات الإداري (2026-12-15): قراءة فقط، تنبيه تيليغرام عند تغيّر السعر الأساسي أو سعر يومي غير منطقي أو «آخر سعر».
  "tools/edari-read/run-edari-settings-guard.ps1": ["accounting-provider/workers/edari-settings-guard.js"],
  "tools/edari-read/run-edari-year-cards.ps1": ["accounting-provider/workers/edari-year-cards.js"],
  // فحص جاهزية السنة قبل التفعيل وبعده (2026-12-30): قراءة وملفات محلية فقط، بلا شبكة ولا تفعيل.
  "tools/edari-read/test-fiscal-year.ps1": ["accounting-provider/workers/edari-fiscal-year-check.js"],
  // إعادة طباعة الكاشير من الإداري: يُشغَّل فقط حين يقول ملف الأوضاع إن reprint على الإداري.
  // جهاز المحاسب (edari.remoteUrl): العامل البعيد يقرأ لقطة by_number من مستمع OZK2026، بلا خادم إداري محلي.
  "tools/cashier-reprint/cashier-reprint-edari.ps1": ["accounting-provider/workers/edari-reprint.js", "accounting-provider/workers/edari-reprint-remote.js"],
  // الملخص اليومي PDF للمالك على تيليغرام بدل طابعة Canon (2026-12-17): بناء الجداول من لقطة الإداري ثم الإرسال عبر دالة الأرشفة.
  "tools/daily-summary/DailySummary.ps1": ["accounting-provider/workers/edari-daily-summary.js", "accounting-provider/workers/edari-daily-summary-send.js"],
  // مختبر المشغّلات (المرحلة A، مسودة): نسخة معزولة فقط، ملفات فقط، بلا Supabase ولا تيليغرام ولا طباعة.
  "tools/edari-lab/Invoke-EdariLab.ps1": ["accounting-provider/workers/edari-lab-business.js"],
};
for (const [rel, targets] of Object.entries(ALLOWED_LAUNCHERS)) {
  const text = read(rel);
  const refs = [...text.matchAll(/accounting-provider[\\/][^'"\s)]*/g)].map((m) => m[0].replace(/\\/g, "/"));
  assert.deepEqual([...new Set(refs)].sort(), [...targets].sort(), `${rel}: يشير إلى غير العامل المصرّح`);
  assert.doesNotMatch(text, /require\(|import /, `${rel}: مشغّل لا يستورد`);
}
const launcherPaths = Object.keys(ALLOWED_LAUNCHERS).map((p) => p.split("/").join(path.sep));
// المرحلة A: مصدر الإداري لأداة A4 اليدوية. مستهلك واحد بقائمة استيراد مغلقة (قراءة ونموذج فقط، لا كتابة ولا
// دفتر ولا شبكة)، والخادم يحمّله داخل try فتعذّره لا يوقف مسار الأمين.
const MANUAL_EDARI = "tools/manual-a4-print/lib/edari-source.js";
const MANUAL_EDARI_IMPORTS = [
  "../../../accounting-provider/lib/local-modes",
  "../../../accounting-provider/lib/worker-gate",
  // شجرة حسابات شركة السنة ورموز عملاتها (2026-12-30): إعداد يُقرأ فقط، بلا كتابة ولا شبكة.
  "../../../accounting-provider/lib/fiscal-year",
  "../../../accounting-provider/adapters/edari-odbc/print-source",
  "../../../accounting-provider/adapters/edari-odbc/normalize",
  "../../../accounting-provider/lib/canonical-invoice",
  "../../../accounting-provider/lib/print-model",
  // رصيد الفاتورة الموحّد بعملة الحساب (2026-12-15): حساب ونموذج فقط، بلا كتابة ولا شبكة.
  "../../../accounting-provider/lib/invoice-balance",
  "../../../accounting-provider/lib/ameen-migration-tag",
];
{
  const text = read(MANUAL_EDARI);
  const uses = [...text.matchAll(/require\(["']([^"']*accounting-provider[^"']*)["']\)/g)].map((m) => m[1]);
  assert.deepEqual(uses, MANUAL_EDARI_IMPORTS, `${MANUAL_EDARI}: استيراد غير مصرّح من accounting-provider`);
  const srv = read("tools/manual-a4-print/server.js");
  assert.match(srv, /try \{\s*edariLib = require\("\.\/lib\/edari-source"\);/, "server.js: وحدة الإداري تُحمَّل داخل try");
  assert.doesNotMatch(srv, /accounting-provider[\\/]/, "server.js لا يستورد accounting-provider مباشرة");
}
// سندات القبض والدفع لأداة A4: تصنيف قيد ودفتر حساب للقراءة فقط (لا كتابة ولا شبكة) بقائمة استيراد مغلقة.
const MANUAL_VOUCHERS = "tools/manual-a4-print/lib/voucher-source.js";
const MANUAL_VOUCHER_IMPORTS = [
  "../../../accounting-provider/adapters/edari-odbc/normalize",
  "../../../accounting-provider/adapters/edari-odbc/ledger-running",
  "../../../accounting-provider/lib/ameen-migration-tag",
  "../../../accounting-provider/lib/fiscal-year",
];
{
  const text = read(MANUAL_VOUCHERS);
  const uses = [...text.matchAll(/require\(["']([^"']*accounting-provider[^"']*)["']\)/g)].map((m) => m[1]);
  assert.deepEqual(uses, MANUAL_VOUCHER_IMPORTS, `${MANUAL_VOUCHERS}: استيراد غير مصرّح من accounting-provider`);
  assert.doesNotMatch(text, /require\(["'](?:child_process|net|http|https|fs)["']\)/, `${MANUAL_VOUCHERS}: لا عمليات ولا شبكة ولا ملفات`);
  const srv = read("tools/manual-a4-print/server.js");
  assert.match(srv, /try \{[\s\S]{0,400}require\("\.\/lib\/voucher-source"\)/, "server.js: وحدة السندات تُحمَّل داخل try");
}
// قارئ السنة النشطة لكل أدوات PowerShell (2026-12-30): ملف السنوات وحده.
const YEAR_GUARD = "tools/edari-read/edari-fiscal-year.ps1";
assert.deepEqual([...read(YEAR_GUARD).matchAll(/accounting-provider[\\/][\w.\\/-]+/g)].map((m) => m[0].replaceAll("\\", "/")).filter((x, i, l) => l.indexOf(x) === i), ["accounting-provider/config/fiscal-years.json"], `${YEAR_GUARD}: ملف السنوات وحده`);
const manualPaths = [MANUAL_EDARI, MANUAL_VOUCHERS, YEAR_GUARD].map((p) => p.split("/").join(path.sep));
assert.deepEqual(offenders.filter((f) => !ALLOWED_CONSUMERS.includes(f) && !launcherPaths.includes(f) && !manualPaths.includes(f)), [], "مستهلك إنتاجي غير مصرّح به لـaccounting-provider");
for (const rel of ALLOWED_CONSUMERS) {
  const text = read(rel.split(path.sep).join("/"));
  const uses = [...text.matchAll(/require\(["']([^"']*accounting-provider[^"']*)["']\)/g)].map((m) => m[1]);
  assert.deepEqual(uses, ["../../accounting-provider/lib/worker-gate"], `${rel}: يستورد غير worker-gate`);
  assert.match(text, /try \{[\s\S]{0,200}require\("\.\.\/\.\.\/accounting-provider\/lib\/worker-gate"\)/, `${rel}: الاستيراد ليس داخل try`);
}

// ٥) وصف مزوّد الأمين يشير إلى ملفات حقيقية
const { ameenProviderDescriptor } = require(path.join(root, toolRel, "lib/providers/ameen.js"));
for (const [domain, files] of Object.entries(ameenProviderDescriptor.implementedBy)) {
  for (const rel of files) assert.ok(fs.existsSync(path.join(root, rel)), `${domain}: ${rel} غير موجود`);
}

// ٦) اختبارات الوحدة
const testDir = path.join(root, toolRel, "__tests__");
const testFiles = fs.readdirSync(testDir).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(testDir, f));
assert.ok(testFiles.length >= 2, "ملفات اختبار accounting-provider ناقصة");
const run = spawnSync(process.execPath, ["--test", ...testFiles], { encoding: "utf8" });
if (run.status !== 0) {
  process.stdout.write(run.stdout || "");
  process.stderr.write(run.stderr || "");
}
assert.equal(run.status, 0, "اختبارات accounting-provider فشلت");
const passed = /# pass (\d+)/.exec(run.stdout || "");
console.log(`✓ accounting-provider: ${Object.keys(ameen.constants).length} ثابتاً مطابقاً للكود، ثوابت الإداري فارغة، مستهلكان مصرّح بهما ومصدر الإداري لأداة A4 فقط، ${passed ? passed[1] : "?"} اختباراً ناجحاً`);
