// ============================================================================
// بوابة أداة «OZK - طباعة فواتير A4» اليدوية (tools/manual-a4-print):
//   1. اختبارات الوحدة والتكامل (__tests__/manual-print.test.mjs).
//   2. حراسات ثابتة: لا مساس بمراقب الطباعة التلقائية ولا بجسر الكاشير، والكاشير
//      محجوب، والوضع الافتراضي dryRun، والخادم على 127.0.0.1 وحده.
// ============================================================================
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "tools", "manual-a4-print");
const read = (rel) => fs.readFileSync(path.join(dir, rel), "utf8");

const server = read("server.js");
assert.match(server, /server\.listen\(cfg\.port, "127\.0\.0\.1"/, "الخادم يجب أن يستمع على 127.0.0.1 فقط");
assert.match(server, /dryRun: true,/, "الوضع الافتراضي يجب أن يكون dryRun");
assert.doesNotMatch(server, /writeFileSync\([^)]*last-printed|stateFilePath/, "ممنوع الكتابة على ملف حالة المراقب التلقائي");
assert.doesNotMatch(server, /ozk-print-bridge|XPRINTER/i, "الأداة لا تلمس جسر الكاشير ولا طابعته");
assert.match(read("lib/invoice-model.js"), /cc1097b1-662d-4d80-8e4e-3b493249591c/, "GUID الكاشير يجب أن يبقى محجوباً");
for (const ps of ["launch.ps1", "install.ps1", "set-sql-secret.ps1", "autoprint-mode.ps1"]) {
  const t = read(ps);
  assert.doesNotMatch(t, /Print ?Bridge.*(Disable|Stop|Unregister)|XPRINTER/i, `${ps} لا يلمس جسر الكاشير`);
}
const ui = read("ui/index.html");
assert.match(ui, /if \(gen !== previewGen \|\| !selected \|\| selected\.guid !== want\.guid/, "استجابة معاينة متأخرة تُهمَل ولا تستبدل رمز الطباعة");
assert.match(server, /if \(!sameKey\(cookieValue\(req, SESSION_COOKIE\), sessionKey\)\)/, "كل مسار يتطلب كوكي الجلسة");
assert.match(read("launch.ps1"), /Threading\.Mutex\(\$false, "Local\\OZK-ManualA4Print-Launch-/, "تشغيلان متزامنان للاختصار لا يحذف أحدهما مفتاح الآخر");
assert.match(server, /if \(reach === "fail"\) return \{ state: "unreachable"/, "طابعة لا تردّ على الشبكة ليست جاهزة");
assert.match(server, /const reach = w \? w\.reach : f\.reach;/, "طابور WSD يُحكم بردّ الطابعة على الاكتشاف بالـUUID");
assert.doesNotMatch(server, /PRINTENUM/, "LocationInformation في PRINTENUM يبقى قديماً بعد تغيّر DHCP ولا يُعتمد");
const mode = read("autoprint-mode.ps1");
assert.match(mode, /\$Task = 'OZK-AmeenAutoPrint'/, "التبديل محصور بمهمة Canon وحدها");
assert.match(mode, /AcceptBacklog/, "الاسترجاع يشترط إقراراً صريحاً بدفعة اللحاق");
assert.match(mode, /SkipBacklog/, "الاسترجاع يتيح التخطّي عبر دورة الترحيل");
assert.match(mode, /WatcherPids\) \{ throw/, "لا تعديل على ملف الحالة والمراقب يعمل");
assert.match(read("set-sql-secret.ps1"), /-ieq 'sa'/, "حفظ السر يرفض حساب sa");

// مصدر الإداري (المرحلة A): قراءة موجّهة عبر edari-snapshot.ps1 وحده، بلا ربط طباعة محلي بديل.
const edariSrc = read("lib/edari-source.js");
assert.match(edariSrc, /"-Profile", profile/, "قراءة الإداري بلقطة موجّهة برقم");
assert.match(edariSrc, /const LOOKUP_PROFILES = Object\.freeze\(\["by_number", "voucher_by_number"\]\);/, "اللقطات الموجّهة قائمة مغلقة: الفواتير والسندات وحدها");
assert.match(server, /profile: "voucher_by_number"/, "السندات بلقطة voucher_by_number");
// السندات والفواتير A4 لا تُرسل إلى طابعة حرارية أو افتراضية (توجيه الطابعات، طلب المالك 2026-12-10).
assert.match(server, /const route = a4PrinterRefusal\(cfg\.printerName\);\n    if \(route\) return \{ ok: false, code: "PRINTER_ROUTE"/, "حارس طابعة A4 قبل كل إرسال");
// قسم الكاشير: قراءة فقط لملف حالة الطباعة التلقائية، ولا إعادة طباعة مفرق من هنا قبل اعتماد أمرها.
const cashier = read("lib/cashier-status.js");
assert.doesNotMatch(cashier, /writeFileSync|appendFileSync|renameSync|unlinkSync|rmSync|openSync\([^)]*["']w/, "حالة الكاشير قراءة فقط");
assert.match(server, /cashierReprint = \{ available: false/, "إعادة طباعة المفرق معطّلة في هذه النسخة");
assert.doesNotMatch(edariSrc, /mapping(File|Path)\s*[:=]\s*cfg|readFileSync\([^)]*mapping/i, "ربط الإداري من المستودع وحده، لا من ملف محلي");
assert.match(edariSrc, /if \(parseAmeenMigrationTag\(rh\.remarks\)\) block = MSG\.migrated;/, "وسم «منقولة من الأمين» يُفحص أولاً قبل أي سبب آخر");

// أداة التثبيت/التحديث: UTF-8 BOM لـPowerShell 5.1، ولا سحب git ولا مهام مجدولة ولا قاعدة بيانات.
const iouBytes = fs.readFileSync(path.join(dir, "install-or-update.ps1"));
assert.deepEqual([...iouBytes.subarray(0, 3)], [0xef, 0xbb, 0xbf], "install-or-update.ps1 بـBOM");
const iou = iouBytes.toString("utf8");
assert.match(iou, /SupportsShouldProcess = \$true/, "-WhatIf مدعوم");
for (const p of ["DryRun", "Rollback", "StopServer"]) assert.match(iou, new RegExp(`\\[(switch|string)\\]\\$${p}`), `المعامل -${p}`);
assert.match(iou, /Get-FileHash -LiteralPath \$Path -Algorithm SHA256/, "تحقق SHA256");
assert.doesNotMatch(iou, /git\s+(pull|fetch|reset|checkout|merge)|ScheduledTask|schtasks|Invoke-Sqlcmd|SqlConnection|OdbcConnection/i, "لا git pull ولا مهام ولا قاعدة بيانات");
const bundleFiles = JSON.parse(read("bundle-files.json"));
for (const f of ["tools/manual-a4-print/set-road-invoice-rate.ps1", "tools/manual-a4-print/install-or-update.ps1", "tools/edari-read/edari-snapshot.ps1"]) {
  assert.ok(bundleFiles.files.includes(f), `الحزمة تشمل ${f}`);
}
for (const f of bundleFiles.files) assert.ok(fs.existsSync(path.join(root, f)), `ملف الحزمة غير موجود: ${f}`);
// كل سكربت PowerShell يستورده سكربت محزوم بـ`. (Join-Path $PSScriptRoot 'x.ps1')` يجب أن يكون في الحزمة أيضاً،
// وإلا فشل البحث في التثبيت المستقل (edari-read-lib.ps1 يستورد edari-connection.ps1).
for (const f of bundleFiles.files.filter((x) => x.endsWith(".ps1"))) {
  const src = fs.readFileSync(path.join(root, f), "utf8");
  for (const m of src.matchAll(/^\s*\.\s+\(Join-Path \$PSScriptRoot '([A-Za-z0-9_.-]+\.ps1)'\)/gm)) {
    const dep = path.posix.join(path.posix.dirname(f), m[1]);
    assert.ok(bundleFiles.files.includes(dep), `الحزمة تشمل ${dep} (يستورده ${f})`);
  }
}

// اختبارات الوحدة: كل ملف في __tests__.
const testFiles = fs.readdirSync(path.join(dir, "__tests__")).filter((f) => f.endsWith(".test.mjs")).sort().map((f) => path.join(dir, "__tests__", f));
const result = spawnSync(process.execPath, ["--test", ...testFiles], { stdio: "inherit" });
if (result.error) { console.error(`check-manual-a4-print: ${result.error.message}`); process.exit(1); }
if (result.signal) { console.error(`check-manual-a4-print: أُنهي بالإشارة ${result.signal}`); process.exit(1); }
if (result.status !== 0) process.exit(result.status);

// اختبار install-or-update.ps1 السلوكي في مجلد مؤقت (pwsh إن وُجد؛ PowerShell 5.1 في وظيفة ps51-compat).
const pwshProbe = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" });
if (pwshProbe.status !== 0) {
  console.log("  - اختبار install-or-update.ps1: متخطى (لا pwsh)");
} else {
  const ps = spawnSync("pwsh", ["-NoProfile", "-File", path.join(root, "tools", "tests", "Test-ManualA4InstallOrUpdate.ps1")], { encoding: "utf8" });
  const m = /Test-ManualA4InstallOrUpdate: (\d+) PASS, (\d+) FAIL/.exec(ps.stdout || "");
  if (ps.status !== 0 || !m || m[2] !== "0") {
    console.error(ps.stdout, ps.stderr);
    console.error("check-manual-a4-print: فشل Test-ManualA4InstallOrUpdate.ps1");
    process.exit(1);
  }
  console.log(`  ✓ install-or-update.ps1 (pwsh ${pwshProbe.stdout.trim()}): ${m[1]} تأكيداً`);
}
