#!/usr/bin/env node
// الأمين متقاعد (قرار عمر 2026-12-22): لا مهمة مجدولة تستطيع أن تقرأه وترفع منه. فحص ثابت على ملفات Windows؛ التنفيذ
// نفسه في tools/tests/Test-AmeenRetired.ps1 وTest-RetireAmeenTasks.ps1.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const read = (p) => readFileSync(p, "utf8").replace(/^\uFEFF/, "");
assert.match(read("tools/lib/ameen-retired.ps1"), /^\$script:OzkAmeenRetiredSince = '\d{4}-\d\d-\d\d'$/m, "تاريخ التقاعد مضبوط");
const gate = read("tools/lib/accounting-domain-gate.ps1");
const body = gate.slice(gate.indexOf("function Test-OzkAmeenDomainActive"), gate.indexOf("function Test-OzkEdariDomainActive"));
const guardAt = body.indexOf("if (Test-OzkAmeenRetired)");
assert.ok(guardAt > 0 && guardAt < body.indexOf("return $true"), "البوابة تخمل قبل أي «ارفع»");

// كل سكربت تشغّله مهمة مسجَّلة ويلمس اتصال الأمين: حارس التقاعد أو بوابة المجالات.
const tools = readdirSync("tools").filter((f) => f.endsWith(".ps1"));
const registrars = tools.filter((f) => f.startsWith("register-")).map((f) => read(`tools/${f}`)).join("\n");
const scheduled = tools.filter((f) => !f.startsWith("register-") && registrars.includes(f));
const touches = scheduled.filter((f) => /AMEEN_SQL_CONNECTION_STRING|AMEEN_SQL_WRITE/.test(read(`tools/${f}`)));
assert.ok(touches.length >= 10, `عدد غير متوقع: ${touches.length}`);
const open = touches.filter((f) => !/Test-OzkAmeenRetired|Test-OzkAmeenDomainActive/.test(read(`tools/${f}`)));
assert.deepEqual(open, [], `سكربتات أمين مجدولة بلا حارس: ${open.join("، ")}`);

// مهمة «TOBACCO Ameen Sync» تبقى: مخزون النشرة من الإداري.
const task = read("tools/ameen-retirement/retire-ameen-tasks.ps1");
const list = (name) => [...task.match(new RegExp(`\\$${name} = @\\(([\\s\\S]*?)\\n\\)`))[1].matchAll(/'([^']+)'/g)].map((m) => m[1]);
assert.ok(list("Keep").includes("TOBACCO Ameen Sync"));
assert.deepEqual(list("Retire").filter((n) => list("Keep").includes(n) || /Edari|Daily Summary|Print Bridge/.test(n)), [], "لا مهمة إداري في قائمة الإيقاف");
assert.doesNotMatch(task, /Unregister-ScheduledTask/, "تعطيل فقط، بلا إلغاء تسجيل");
console.log(`check-ameen-retired-windows: OK (${touches.length} سكربت مجدول محروس)`);

// الموقع: لا عميل قراءة حية من الأمين، و«مركز القيادة» لا يطلبه ولا يعرض لوحته.
assert.doesNotMatch(read("index.html"), /ameen-live-client/);
assert.doesNotMatch(read("public/service-worker.js"), /ameen-live-client/);
const command = read("src/command-center.js");
assert.equal(command.match(/if \(!window\.ozkAmeenLive \|\| ameenLoading/g)?.length, 2, "الطلب التلقائي واليدوي");
assert.match(command, /\$\{window\.ozkAmeenLive \? `<section class="panel wide">/);
