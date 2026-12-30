// ============================================================================
// بوابة أرشفة فواتير الجملة على Google Drive (tools/drive-invoice-archive):
//   1. حراسات ثابتة: الأمين قراءة فقط، لا مشاركة ولا حذف في Drive، المستلم المالك وحده،
//      الحساب المعتمد وحده، الافتراضي dry-run، والعامل غير مفعَّل (لا مهمة تشغّله).
//   2. اختبارات العامل (أمين وDrive وEdge وهمية) واختبار دالة Edge الحقيقية (Node ≥ 22).
//   3. الهجرة المقترحة 22 والتراجع على PostgreSQL محلي مؤقت إن وُجد (إلزامي في CI).
// ============================================================================
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const toolRel = "tools/drive-invoice-archive";
const dir = path.join(root, toolRel);
const read = (rel) => fs.readFileSync(path.join(root, rel), "utf8");

// ── ١) حراسات ثابتة ──────────────────────────────────────────────────────────
const drive = read("tools/document-archive/lib/drive.js");
assert.doesNotMatch(drive.replace(/^\s*\/\/.*$/gm, ""), /permissions/i, "Drive: لا استدعاء لمسار permissions (لا مشاركة)");
assert.doesNotMatch(drive, /method:\s*"(DELETE|PATCH|PUT)"|api\("(DELETE|PATCH|PUT)"/, "Drive: لا حذف ولا تعديل ملف موجود");
assert.doesNotMatch(drive, /\/trash|"trashed":\s*true|emptyTrash/, "Drive: لا نقل إلى السلة");
assert.match(drive, /const SCOPE = "https:\/\/www\.googleapis\.com\/auth\/drive\.file";/, "Drive: النطاق drive.file وحده");
assert.match(drive, /if \(email !== expected\)/, "Drive: التحقق من هوية الحساب قبل الكتابة");
assert.match(drive, /NOT_PRIVATE/, "Drive: إيقاف عند مجلد مشترك");

const config = read("tools/document-archive/lib/config.js");
assert.match(config, /const APPROVED_ACCOUNT = "ozkkhallouf@gmail\.com";/, "الحساب المعتمد الوحيد");
assert.match(config, /mode: "dry-run",/, "الافتراضي dry-run");
assert.doesNotMatch(read(`${toolRel}/config.example.json`), /"mode":\s*"(drive|live)"/, "مثال الإعداد لا يفعّل الرفع");

const shared = read("supabase/functions/_shared/document-archive.js");
assert.match(shared, /const FORBIDDEN_FIELDS = \["chat_id", "chatId", "to", "recipient", "phone"\];/, "لا مستلم من الطلب");
const edgeFn = read("supabase/functions/document-archive-notify/index.ts");
assert.match(edgeFn, /doc\.append\("chat_id", chat\);/, "المستلم من bot_config وحده");
assert.doesNotMatch(edgeFn.replace(/^\s*\/\/.*$/gm, ""), /fields\.chat_id|parse_mode|protect_content/, "لا مستلم من الطلب ولا parse_mode");
assert.match(edgeFn, /timingSafeEqualText\(req\.headers\.get\("x-ozk-archive-secret"\), ARCHIVE_SECRET\)/, "سرّ الدالة إلزامي");
assert.match(read("supabase/config.toml"), /\[functions\.document-archive-notify\]\r?\nverify_jwt = false/, "verify_jwt=false صريح");

// الأمين قراءة فقط: أنماط الكتابة نفسها التي تفحصها بوابة نشر Windows.
const gate = JSON.parse(read("tools/deploy-gate/gate-config.example.json"));
const codeFiles = [];
const walk = (rel) => {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (!["node_modules", "__tests__", "data"].includes(e.name)) walk(r); continue; }
    if (/\.(js|mjs|cjs|sql|ps1)$/.test(e.name)) codeFiles.push(r);
  }
};
walk(toolRel);
for (const rel of codeFiles) {
  const text = read(rel);
  for (const pattern of gate.writeScan.patterns) {
    assert.doesNotMatch(text, new RegExp(pattern, "i"), `${rel}: نمط كتابة على الأمين (${pattern})`);
  }
  assert.doesNotMatch(text, /with\s*\(\s*nolock/i, `${rel}: لا NOLOCK`);
  assert.doesNotMatch(text, /ozk-print-bridge|XPRINTER|SumatraPDF|-print-to/i, `${rel}: لا مساس بالطباعة`);
}
assert.match(read(`${toolRel}/set-secret.ps1`), /-ieq 'sa'/, "حفظ السر يرفض حساب sa");

// puppeteer-core يُحمَّل من مجلد العامل نفسه: محوّل أداة الطباعة يحلّه من مجلدها هي،
// فيفشل كل PDF على تثبيت فيه تبعيات العامل وحده (Codex P1 على #359).
for (const rel of codeFiles) {
  for (const m of read(rel).matchAll(/createRenderer[^=\n]*\}\s*=\s*require\(([^)]*)\)/g)) {
    assert.match(m[1], /^"\.\/lib\/renderer"$/, `${rel}: المحوّل من lib/renderer.js لا من أداة الطباعة`);
  }
}
assert.match(read("tools/document-archive/lib/renderer.js"), /require\.resolve\("puppeteer-core", \{ paths: PUPPETEER_FROM \}\)/, "المحوّل يحمّل puppeteer-core من مجلد المكتبة أو مجلد العامل");
assert.match(read(`${toolRel}/package.json`), /"puppeteer-core":/, "puppeteer-core تبعية للعامل");

// غير مفعَّل: لا مهمة مجدولة ولا workflow يشغّل العامل.
const runners = [];
const scan = (rel) => {
  for (const e of fs.readdirSync(path.join(root, rel), { withFileTypes: true })) {
    const r = `${rel}/${e.name}`;
    if (e.isDirectory()) { if (!["node_modules", ".git", "drive-invoice-archive", "document-archive"].includes(e.name)) scan(r); continue; }
    if (!/\.(ps1|psm1|cmd|bat|vbs|json|yml|yaml|js|mjs)$/.test(e.name) || /^scripts\/check[^/]*\.mjs$/.test(r)) continue;
    // استدعاء اختبار من __tests__ (وظيفة PowerShell 5.1 في CI) لا يشغّل العامل.
    if (/drive-invoice-archive(?![\\/]__tests__[\\/])/.test(read(r))) runners.push(r);
  }
};
for (const rel of ["tools", ".github"]) if (fs.existsSync(path.join(root, rel))) scan(rel);
assert.deepEqual(runners, [], `العامل غير مفعَّل: لا يجوز أن يستدعيه ملف (${runners.join(", ")})`);

// غلاف التشغيل المجدول (run-scheduled.ps1): محصور بـdry-run افتراضياً، دورة واحدة --once لكل
// تشغيل، ولا يسجّل مهمة. القالب المقترح للمراجعة وحدها، ومعطَّل حتى لو استُورد.
const runner = read(`${toolRel}/run-scheduled.ps1`);
assert.match(runner, /\[string\[\]\]\$AllowedModes = @\('dry-run'\),/, "الغلاف: dry-run وحده افتراضياً");
assert.match(runner, /-ArgumentList @\("`"\$worker`"", '--once'\)/, "الغلاف: دورة واحدة --once لا حلقة مستمرة");
assert.match(runner, /WriteAllBytes\(\$cfgSnapshot,\s*\$cfgBytes\)/, "الغلاف: لقطة من بايتات الإعداد المفحوص");
assert.match(runner, /\$env:OZK_DRIVE_ARCHIVE_CONFIG = \$cfgSnapshot/, "الغلاف: العامل يقرأ اللقطة لا متغيراً موروثاً");
assert.match(runner, /Threading\.Mutex/, "الغلاف: قفل نسخة واحدة");
for (const rel of codeFiles.filter((f) => f.endsWith(".ps1"))) {
  assert.doesNotMatch(read(rel), /Register-ScheduledTask|schtasks(\.exe)?\s+\/create|Enable-ScheduledTask/i, `${rel}: لا تسجيل ولا تفعيل لمهمة مجدولة`);
}
const taskXml = read(`${toolRel}/scheduled-task/OZK-DriveArchive-DryRun.task.xml`);
assert.match(taskXml, /<Settings>[\s\S]*<Enabled>false<\/Enabled>[\s\S]*<\/Settings>/, "قالب المهمة معطَّل");
assert.match(taskXml, /<MultipleInstancesPolicy>IgnoreNew<\/MultipleInstancesPolicy>/, "قالب المهمة: نسخة واحدة");
assert.match(taskXml, /<LogonType>S4U<\/LogonType>/, "قالب المهمة: بلا كلمة مرور مخزّنة");
assert.match(taskXml, /run-scheduled\.ps1" -AllowedModes dry-run /, "قالب المهمة: الغلاف بـdry-run وحده");
assert.doesNotMatch(taskXml, /<Password>|<BootTrigger>[\s\S]*live/i, "قالب المهمة: بلا كلمة مرور");

// الهجرة: المالك وحده يقرأ، ولا شيء لـanon، والكتابة لـservice_role.
const migration = read("supabase/proposed/22-document-archive.sql");
// 22 مطبَّقة على الإنتاج (2026-10-24، الإصدار 20261024234500): النص مجمَّد، والنسخة المسجّلة مطابقة حرفياً.
// البصمة على نهايات LF: نسخة Windows بـcore.autocrlf=true تحمل CRLF والنص نفسه.
assert.equal(crypto.createHash("sha256").update(migration.replace(/\r\n/g, "\n")).digest("hex"), "bff8d757cd4da64ecc3cfcccd92ad8f423940a2c632f0b07c7e9b3332d9c9968", "proposed/22 يجب أن يبقى مطابقاً للنسخة المطبَّقة");
assert.equal(read("supabase/migrations/20261024234500_document_archive.sql"), migration, "migrations/20261024234500_document_archive.sql يجب أن تطابق proposed/22 حرفياً");
for (const t of ["document_archive_items", "document_archive_heartbeat", "document_archive_retry_requests"]) {
  assert.match(migration, new RegExp(`alter table public\\.${t} enable row level security;`), `RLS على ${t}`);
}
assert.equal((migration.match(/using \(public\.is_owner\(\)\)/g) || []).length, 3, "سياسات القراءة للمالك وحده");
assert.doesNotMatch(migration, /grant [^;]* to [^;]*\banon\b/i, "لا صلاحية لـanon");
assert.doesNotMatch(migration, /for (insert|update|delete|all) to authenticated/i, "لا سياسة كتابة للمستخدمين");
assert.doesNotMatch(migration, /\bcron\.schedule|on delete cascade/i, "لا حذف تلقائي لسجل الأرشيف");

// 26: إشعار «مرة واحدة على الأكثر» — حجز ذرّي قبل الإرسال، بلا حذف ولا صلاحية لغير service_role.
const claims = read("supabase/proposed/26-document-archive-notify-claims.sql");
assert.match(claims, /alter table public\.document_archive_notify_claims enable row level security;/, "RLS على الحجوزات");
assert.match(claims, /using \(public\.is_owner\(\)\)/, "قراءة الحجوزات للمالك وحده");
assert.doesNotMatch(claims, /grant [^;]* to [^;]*\banon\b/i, "لا صلاحية لـanon على الحجوزات");
assert.doesNotMatch(claims, /\bdelete\b|\bcron\.schedule|on delete cascade/i, "التحرير حالة released لا حذف");
for (const f of ["document_archive_claim_notification(text, int, text)", "document_archive_finish_notification(text, uuid, text, bigint, text)", "document_archive_release_notification_claims(text[])"]) {
  assert.ok(claims.includes(`grant execute on function public.${f} to service_role;`), `${f}: service_role وحده`);
}
const notifyFn = read("supabase/functions/document-archive-notify/index.ts");
assert.ok(notifyFn.indexOf("claimNotification(v.job_id,") > 0 && notifyFn.indexOf("claimNotification(v.job_id,") < notifyFn.indexOf('telegramSend("sendDocument"'), "الدالة: الحجز قبل sendDocument");
assert.doesNotMatch(notifyFn, /existingMessageId/, "الدالة: لا فحص قراءة غير ذرّي قبل الإرسال");

// 29: تحرير حجز واحد بعد عطل جزئي في دفعة — نفس حارس finish_notification (job_id+token+state) بالضبط.
const claims29 = read("supabase/proposed/29-document-archive-notify-release-claim.sql");
assert.match(claims29, /where job_id = p_job_id and claim_token = p_token and state = 'sending'/, "29: التحرير محصور بـjob_id+token+state='sending' فقط");
assert.doesNotMatch(claims29, /grant [^;]* to [^;]*\banon\b/i, "29: لا صلاحية لـanon");
assert.doesNotMatch(claims29, /\bdelete\b|\bcron\.schedule|on delete cascade/i, "29: التحرير حالة released لا حذف");
assert.ok(claims29.includes("grant execute on function public.document_archive_release_notification_claim(text, uuid) to service_role;"), "29: service_role وحده");
assert.equal(read("supabase/migrations/20261110110000_document_archive_notify_release_claim.sql"), claims29, "migrations/20261110110000 يجب أن تطابق proposed/29 حرفياً");

// الإصلاح: الحلقة محاطة بـtry/catch، وعند الفشل تُحرَّر كل حجوزات هذه الدفعة بعينها بذاتها، لا الدالة الجماعية غير المحصورة.
const claimLoopStart = notifyFn.indexOf("const claimed: Array<{ v: Value; token: string }> = [];");
const claimLoopTry = notifyFn.indexOf("try {", claimLoopStart);
const claimLoopCatch = notifyFn.indexOf("} catch (err) {", claimLoopTry);
const claimLoopRelease = notifyFn.indexOf("releaseClaimedNotification(c.v.job_id, c.token)", claimLoopCatch);
const claimLoopThrow = notifyFn.indexOf("throw err;", claimLoopRelease);
assert.ok(claimLoopStart > 0 && claimLoopTry > claimLoopStart && claimLoopCatch > claimLoopTry && claimLoopRelease > claimLoopCatch && claimLoopThrow > claimLoopRelease,
  "29: حلقة الحجز محاطة بـtry/catch يحرّر claimed قبل إعادة رمي الخطأ نفسه");
assert.ok(notifyFn.indexOf("await Promise.all(claimed.map(") > claimLoopCatch && notifyFn.indexOf("await Promise.all(claimed.map(") < claimLoopThrow, "29: التحرير لكل عناصر claimed قبل رمي الخطأ");
assert.doesNotMatch(notifyFn.slice(claimLoopCatch, claimLoopThrow), /document_archive_release_notification_claims\(/, "29: لا استدعاء للدالة الجماعية غير المحصورة داخل معالجة فشل الحجز");
console.log("  ✓ حراسات ثابتة: قراءة فقط، بلا مشاركة ولا حذف، المالك وحده، الحساب المعتمد، غير مفعَّل");

// ── ٢) الاختبارات ────────────────────────────────────────────────────────────
for (const t of ["drive-archive.test.mjs", "receipts.test.mjs", "edge-function.test.mjs", "ports.test.mjs"]) {
  const r = spawnSync(process.execPath, [path.join(dir, "__tests__", t)], { stdio: "inherit" });
  if (r.error || r.signal || r.status !== 0) {
    console.error(`check-drive-invoice-archive: فشل ${t}`);
    process.exit(r.status || 1);
  }
}

// اختبار الغلاف المجدول بعامل وهمي (بلا أمين ولا Drive ولا Telegram). على Windows يعمل أيضاً
// تحت PowerShell 5.1 في وظيفة ps51-compat.
const psTest = path.join(dir, "__tests__", "Test-RunScheduled.ps1");
const pwshProbe = spawnSync("pwsh", ["-NoProfile", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" });
if (pwshProbe.status !== 0) {
  if (process.env.CI === "true") { console.error("CI must run Test-RunScheduled.ps1 (pwsh missing)"); process.exit(1); }
  console.log("  - اختبار الغلاف المجدول: متخطى (لا pwsh)");
} else {
  const ps = spawnSync("pwsh", ["-NoProfile", "-File", psTest], { encoding: "utf8" });
  const m = /run-scheduled: (\d+) PASS, (\d+) FAIL/.exec(ps.stdout || "");
  if (ps.status !== 0 || !m || m[2] !== "0") {
    console.error(ps.stdout, ps.stderr);
    console.error("check-drive-invoice-archive: فشل Test-RunScheduled.ps1");
    process.exit(1);
  }
  console.log(`  ✓ الغلاف المجدول (pwsh ${pwshProbe.stdout.trim()}): ${m[1]} تأكيداً`);
}

// مسار الغلاف في قالب المهمة: يجب أن يقابل tools/drive-invoice-archive/run-scheduled.ps1 بجوار
// worker.js تحت app (القالب الأول أشار إلى app\run-scheduled.ps1 فكانت كل دورة ستفشل برمز 12).
if (pwshProbe.status === 0) {
  const tt = spawnSync("pwsh", ["-NoProfile", "-File", path.join(dir, "__tests__", "Test-TaskTemplate.ps1")], { encoding: "utf8" });
  const t = /Test-TaskTemplate: (\d+) PASS, (\d+) FAIL/.exec(tt.stdout || "");
  if (tt.status !== 0 || !t || t[2] !== "0") {
    console.error(tt.stdout, tt.stderr);
    console.error("check-drive-invoice-archive: فشل Test-TaskTemplate.ps1");
    process.exit(1);
  }
  console.log(`  ✓ قالب المهمة: ${t[1]} تأكيدات`);
}

// ── ٣) الهجرة على PostgreSQL محلي ────────────────────────────────────────────
const DB = "ozk_document_archive_test";
const LOCAL_HOSTS = new Set(["", "localhost", "127.0.0.1", "::1"]);
if (!LOCAL_HOSTS.has(String(process.env.PGHOST || "").trim().toLowerCase())) {
  console.error("check-drive-invoice-archive: refusing non-local PGHOST");
  process.exit(1);
}
function psql(args, options = {}) {
  const viaTcp = Boolean(process.env.PGHOST);
  return spawnSync(viaTcp ? "psql" : "sudo", viaTcp ? args : ["-n", "-u", "postgres", "psql", ...args], { encoding: "utf8", ...options });
}
const output = (r) => `${r.stdout || ""}${r.stderr || ""}`;
const probe = psql(["-d", "postgres", "-tAc", "select 1"]);
if (probe.status !== 0) {
  if (process.env.CI === "true" || process.env.PGHOST) {
    console.error(output(probe) || "psql is not available");
    console.error("CI must execute supabase/tests/document-archive.sql");
    process.exit(1);
  }
  console.log("  - SQL حي: متخطى (لا PostgreSQL محلي)");
} else {
  psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${DB}`]);
  const create = psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `create database ${DB}`]);
  const testSql = read("supabase/tests/document-archive.sql");
  const bundled = testSql.replace("\\i :migration", () => migration)
    .replace("\\i :rollback", () => read("supabase/proposed/22-document-archive-rollback.sql"));
  const run = psql(["-d", DB, "-X", "-v", "ON_ERROR_STOP=1"], { input: bundled });
  psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${DB}`]);
  const text = `${output(create)}${output(run)}`;
  const passes = (text.match(/PASS /g) || []).length;
  if (create.status !== 0 || run.status !== 0 || !text.includes("DOCUMENT_ARCHIVE_OK") || /TEST FAIL/.test(text)) {
    console.error(text);
    console.error("check-drive-invoice-archive: live SQL test failed");
    process.exit(run.status || 1);
  }
  assert.ok(passes >= 25, `عدد تأكيدات SQL (${passes}) أقل من المتوقع`);
  console.log(`  ✓ الهجرة 22 والتراجع على PostgreSQL محلي: ${passes} تأكيداً`);
  checkPaymentVoucherType();
  await checkNotifyClaims();
}

// 42 فوق 22: نوع سند الدفع يُقبل بعد الهجرة، والنوع المجهول يبقى مرفوضاً، والتراجع يرفض ما دام سند دفع مؤرشفاً.
function checkPaymentVoucherType() {
  const PDB = "ozk_document_archive_m42_test";
  psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${PDB}`]);
  psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `create database ${PDB}`]);
  try {
    const row = (type, n) => `insert into public.document_archive_items (job_id, doc_type, source_guid, doc_number, doc_date, version, version_hash, status)
      values ('${String(n).repeat(32)}', '${type}', gen_random_uuid(), '${n}', '2026-12-12', 1, '${"a".repeat(64)}', 'rendered');`;
    const pre = `do $$ begin if not exists (select 1 from pg_roles where rolname = 'anon') then create role anon; end if;
      if not exists (select 1 from pg_roles where rolname = 'authenticated') then create role authenticated; end if;
      if not exists (select 1 from pg_roles where rolname = 'service_role') then create role service_role; end if; end $$;
      create schema if not exists auth; create or replace function auth.uid() returns uuid language sql as 'select null::uuid';
      create or replace function public.is_owner() returns boolean language sql as 'select false';`;
    const base = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: `${pre}\n${migration}` });
    assert.equal(base.status, 0, `22: ${output(base)}`);
    const before = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("payment_voucher", 1)]);
    assert.notEqual(before.status, 0, "قبل 42: payment_voucher مرفوض");
    const m42 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: read("supabase/proposed/42-document-archive-payment-voucher.sql") });
    assert.equal(m42.status, 0, `42: ${output(m42)}`);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("payment_voucher", 2)]).status, 0, "بعد 42: payment_voucher مقبول");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("receipt", 3)]).status, 0, "بعد 42: receipt ما زال مقبولاً");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("retail_invoice", 6)]).status, 0, "بعد 42: retail_invoice مرفوض (المفرق لا يُرسل أبداً)");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("journal", 4)]).status, 0, "بعد 42: نوع مجهول مرفوض");
    const rbFile = read("supabase/proposed/42-document-archive-payment-voucher-rollback.sql");
    const refused = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rbFile });
    assert.ok(refused.status !== 0 && /rollback 42 refused/.test(output(refused)), "التراجع يرفض مع وجود سند دفع");
    psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", "delete from public.document_archive_items where doc_type = 'payment_voucher'"]);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rbFile }).status, 0, "التراجع بلا سندات دفع");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("payment_voucher", 5)]).status, 0, "بعد التراجع: payment_voucher مرفوض");
    console.log("  ✓ الهجرة 42 (سند دفع) والتراجع على PostgreSQL محلي");
    // 60 فوق 42: فاتورة المشتريات. حارسها يرفض التطبيق قبل 42.
    const m60File = read("supabase/proposed/60-document-archive-purchase-invoice.sql");
    const early = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m60File });
    assert.ok(early.status !== 0 && /migration 60 guard/.test(output(early)), "60 يرفض قبل 42");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: read("supabase/proposed/42-document-archive-payment-voucher.sql") }).status, 0, "42 من جديد");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("purchase_invoice", 7)]).status, 0, "قبل 60: purchase_invoice مرفوض");
    const m60 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m60File });
    assert.equal(m60.status, 0, `60: ${output(m60)}`);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("purchase_invoice", 8)]).status, 0, "بعد 60: purchase_invoice مقبول");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("purchase_return", "c")]).status, 0, "بعد 60: purchase_return مقبول");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m60File }).status, 0, "60 مرة ثانية بلا ضرر");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("payment_voucher", 9)]).status, 0, "بعد 60: payment_voucher ما زال مقبولاً");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("retail_invoice", "a")]).status, 0, "بعد 60: retail_invoice مرفوض");
    const rb60 = read("supabase/proposed/60-document-archive-purchase-invoice-rollback.sql");
    const refused60 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rb60 });
    assert.ok(refused60.status !== 0 && /rollback 60 refused/.test(output(refused60)), "تراجع 60 يرفض مع وجود فاتورة مشتريات");
    psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", "delete from public.document_archive_items where doc_type = 'purchase_invoice'"]);
    const refusedRet = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rb60 });
    assert.ok(refusedRet.status !== 0 && /rollback 60 refused/.test(output(refusedRet)), "تراجع 60 يرفض مع وجود مرتجع مشتريات وحده");
    psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", "delete from public.document_archive_items where doc_type = 'purchase_return'"]);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rb60 }).status, 0, "تراجع 60 بلا فواتير مشتريات");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("purchase_invoice", "b")]).status, 0, "بعد تراجع 60: purchase_invoice مرفوض");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row("purchase_return", "d")]).status, 0, "بعد تراجع 60: purchase_return مرفوض");
    console.log("  ✓ الهجرة 60 (فاتورة/مرتجع مشتريات) والتراجع على PostgreSQL محلي");
    // 61 فوق 60: مرتجع المبيعات. حارسها يرفض التطبيق قبل 60. معرّف المهمة 32 خانة hex فريدة لكل صف.
    const row61 = (type, n) => row(type, "x").replace("'" + "x".repeat(32) + "'", `'${(Number(n) + 0xe0).toString(16).padStart(32, "e")}'`);
    const m61File = read("supabase/proposed/61-document-archive-sale-return.sql");
    const early61 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m61File });
    assert.ok(early61.status !== 0 && /migration 61 guard/.test(output(early61)), "61 يرفض قبل 60");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m60File }).status, 0, "60 من جديد");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("sale_return", 14)]).status, 0, "قبل 61: sale_return مرفوض");
    const m61 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m61File });
    assert.equal(m61.status, 0, `61: ${output(m61)}`);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("sale_return", 19)]).status, 0, "بعد 61: sale_return مقبول");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: m61File }).status, 0, "61 مرة ثانية بلا ضرر");
    for (const [t, n] of [["wholesale_invoice", 20], ["receipt", 21], ["payment_voucher", 22], ["purchase_invoice", 23], ["purchase_return", 24]]) {
      assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61(t, n)]).status, 0, `بعد 61: ${t} ما زال مقبولاً`);
    }
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("retail_invoice", 15)]).status, 0, "بعد 61: retail_invoice مرفوض");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("retail_return", 16)]).status, 0, "بعد 61: مرتجع المفرق مرفوض");
    const rb61 = read("supabase/proposed/61-document-archive-sale-return-rollback.sql");
    const refused61 = psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rb61 });
    assert.ok(refused61.status !== 0 && /rollback 61 refused/.test(output(refused61)), "تراجع 61 يرفض مع وجود مرتجع مبيعات");
    psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", "delete from public.document_archive_items where doc_type = 'sale_return'"]);
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1"], { input: rb61 }).status, 0, "تراجع 61 بلا مرتجعات مبيعات");
    assert.notEqual(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("sale_return", 17)]).status, 0, "بعد تراجع 61: sale_return مرفوض");
    assert.equal(psql(["-d", PDB, "-X", "-q", "-v", "ON_ERROR_STOP=1", "-c", row61("purchase_return", 18)]).status, 0, "بعد تراجع 61: purchase_return باقٍ مقبولاً");
    console.log("  ✓ الهجرة 61 (مرتجع مبيعات) والتراجع على PostgreSQL محلي");
  } finally {
    psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${PDB}`]);
  }
}

// 26 فوق 22: الحالات، ثم تزامن حقيقي (عمليات psql متوازية تحجز المهمة نفسها)، ثم التراجع.
async function checkNotifyClaims() {
  const CDB = "ozk_document_archive_claims_test";
  psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${CDB}`]);
  const created = psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `create database ${CDB}`]);
  try {
    const sql = read("supabase/tests/document-archive-notify-claims.sql")
      .replace("\\i :migration22", () => migration)
      .replace("\\i :migration26", () => claims)
      .replace("\\i :migration29", () => claims29)
      .replaceAll("\\i :owner_retry", () => read("supabase/proposed/26-document-archive-owner-retry.sql").replaceAll("<job_id>", "8".repeat(32)));
    const run = psql(["-d", CDB, "-X", "-v", "ON_ERROR_STOP=1"], { input: sql });
    const text = `${output(created)}${output(run)}`;
    const passes = (text.match(/PASS /g) || []).length;
    if (created.status !== 0 || run.status !== 0 || !text.includes("NOTIFY_CLAIMS_SQL_OK") || /TEST FAIL/.test(text)) {
      console.error(text);
      throw new Error("notify claims SQL test failed");
    }
    assert.ok(passes >= 30, `عدد تأكيدات حجوزات الإشعار (${passes}) أقل من المتوقع`);

    // تزامن: 12 عملية منفصلة تحجز job_id نفسه في اللحظة نفسها ⇒ claimed واحدة بالضبط.
    const job = "1".repeat(32);
    const one = `set role service_role; select public.document_archive_claim_notification('${job}', 300) ->> 'status';`;
    const runs = await Promise.all(Array.from({ length: 12 }, () => psqlAsync(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-c", one])));
    const statuses = runs.map((r) => r.stdout.trim().split("\n").pop());
    if (runs.some((r) => r.status !== 0)) throw new Error(`concurrent claim failed: ${runs.map(output).join("\n")}`);
    assert.equal(statuses.filter((x) => x === "claimed").length, 1, `حجز واحد فقط بالتزامن (${statuses.join(",")})`);
    assert.equal(statuses.filter((x) => x === "in_progress").length, 11, "البقية in_progress");

    // التنبيه بالتزامن: الحجز نفسه بعد انتهاء مهلته ⇒ 12 طلباً متزامناً كلها unknown وتنبيه واحد للحادثة.
    const expire = psql(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-c",
      `update public.document_archive_notify_claims set claimed_at = now() - interval '10 minutes' where job_id = '${job}'`]);
    if (expire.status !== 0) throw new Error(`expire lease failed: ${output(expire)}`);
    const late = await Promise.all(Array.from({ length: 12 }, () => psqlAsync(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-c", one])));
    if (late.some((r) => r.status !== 0)) throw new Error(`concurrent expired claim failed: ${late.map(output).join("\n")}`);
    assert.ok(late.every((r) => r.stdout.trim().split("\n").pop() === "unknown"), "حجز منتهٍ ⇒ unknown للجميع");
    const alerts = psql(["-d", CDB, "-X", "-tA", "-c", `select count(*) from public.test_alerts where dedupe_key like 'document-archive-unknown:${job}:%'`]);
    assert.equal(alerts.stdout.trim(), "1", "حادثة واحدة بالتزامن ⇒ تنبيه واحد");

    // 29 بالتزامن: الحجز 's' (مُجهَّز بالملف أعلاه) يُحرَّر بـtoken نفسه من 12 عملية متزامنة ⇒ واحدة بالضبط released=true.
    const sTokenMatch = text.match(/RELEASE_CLAIM_TEST_TOKEN:([0-9a-f-]{36})/);
    assert.ok(sTokenMatch, "رمز حجز 's' لاختبار التحرير المتزامن مفقود من ناتج SQL");
    const sJob = "0".repeat(32);
    const sToken = sTokenMatch[1];
    const releaseOne = `set role service_role; select (public.document_archive_release_notification_claim('${sJob}', '${sToken}') ->> 'released');`;
    const releaseRuns = await Promise.all(Array.from({ length: 12 }, () => psqlAsync(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1", "-c", releaseOne])));
    if (releaseRuns.some((r) => r.status !== 0)) throw new Error(`concurrent release failed: ${releaseRuns.map(output).join("\n")}`);
    const releaseResults = releaseRuns.map((r) => r.stdout.trim().split("\n").pop());
    assert.equal(releaseResults.filter((x) => x === "true").length, 1, `تحرير واحد فقط ينجح بالتزامن (${releaseResults.join(",")})`);
    assert.equal(releaseResults.filter((x) => x === "false").length, 11, "البقية لا أثر لها (no-op)");
    const sState = psql(["-d", CDB, "-X", "-tA", "-c", `select state from public.document_archive_notify_claims where job_id = '${sJob}'`]);
    assert.equal(sState.stdout.trim(), "released", "حالة الحجز 's' بعد التحرير المتزامن: released بالضبط مرة واحدة");

    // التراجع بترتيب معكوس للتطبيق: 29 أولاً (تعتمد على جدول 26)، ثم 26 نفسها.
    const rb29 = psql(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1"], { input: `${read("supabase/proposed/29-document-archive-notify-release-claim-rollback.sql")}
select (to_regprocedure('public.document_archive_release_notification_claim(text,uuid)') is null
  and to_regclass('public.document_archive_notify_claims') is not null)::text;` });
    if (rb29.status !== 0 || rb29.stdout.trim().split("\n").pop() !== "true") throw new Error(`rollback 29 failed: ${output(rb29)}`);

    const rb = psql(["-d", CDB, "-X", "-tA", "-v", "ON_ERROR_STOP=1"], { input: `${read("supabase/proposed/26-document-archive-notify-claims-rollback.sql")}
select (to_regclass('public.document_archive_notify_claims') is null
  and to_regprocedure('public.document_archive_claim_notification(text,int,text)') is null
  and to_regprocedure('private.document_archive_alert_unknown(text,text)') is null
  and to_regclass('public.document_archive_items') is not null)::text;` });
    if (rb.status !== 0 || rb.stdout.trim().split("\n").pop() !== "true") throw new Error(`rollback 26 failed: ${output(rb)}`);
    console.log(`  ✓ الهجرة 26 (حجز الإشعار) على PostgreSQL محلي: ${passes} تأكيداً + تزامن 12 عملية (حجز واحد، ثم تنبيه واحد للحادثة) + تحرير حجز واحد (29) بالتزامن + التراجع بترتيبه المعكوس`);
  } catch (err) {
    console.error(`check-drive-invoice-archive: ${err.message}`);
    process.exitCode = 1;
  } finally {
    psql(["-d", "postgres", "-v", "ON_ERROR_STOP=1", "-c", `drop database if exists ${CDB}`]);
  }
  if (process.exitCode) process.exit(process.exitCode);
}

function psqlAsync(args) {
  const viaTcp = Boolean(process.env.PGHOST);
  return new Promise((resolve) => {
    const child = spawn(viaTcp ? "psql" : "sudo", viaTcp ? args : ["-n", "-u", "postgres", "psql", ...args]);
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}
console.log("check-drive-invoice-archive: OK");
