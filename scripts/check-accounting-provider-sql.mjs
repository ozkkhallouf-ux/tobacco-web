// ============================================================================
// فحص Migration 32 المقترحة (التحكم بمزوّد المحاسبة لكل مجال) على Postgres مؤقت.
//
// يشغّل الملف الحقيقي supabase/proposed/32-accounting-provider-control.sql في
// قاعدة مؤقتة معزولة (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج)،
// ثم يثبت بالتنفيذ:
//   * البذر = الإنتاج اليوم: 13 مجالاً كلها على الأمين بلا ظل، ولا عامل مسجّل.
//   * قرار التبديل تحسبه القاعدة من أدلتها: لا «مسموح» من المستدعي، والطالب لا يحسم طلبه،
//     والمالك غير المسجّل عاملاً لا يحسم ولا يطالب ولا يقفل.
//   * تبديل الفواتير يجرّ المُصدِرات ذرياً، ولا تبديل أثناء كتابة أو إصدار جارٍ.
//   * فترة الظل 7 أيام نظيفة من نتائج المقارن، والتراجع يحتاج فحصاً حديثاً بلا نواقص.
//   * مطالبة غير مؤكدة لا تُستعاد تلقائياً: in_doubt حتى مصالحة بدليل.
//   * المنقول والتاريخي وما قبل cutover لا يُصدَر، والمفتاح المحاسبي مشترك بين المزوّدين.
//   * قفل الكتابة: سياج، لا انتزاع بالمهلة، كسر بدليل، والعامل القديم لا يكمل.
//   * is_owner التي تعيد NULL رفض صريح؛ anon وservice_role بلا أي صلاحية.
//   * التراجع: يرفض مع مستهلكين أو عمليات معلّقة أو نشاط حديث، ويحفظ السجلات قبل الحذف.
// Postgres غائب محلياً ⇒ تخطٍّ صريح؛ وفي CI غيابه فشل.
// ============================================================================

import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync, spawn } from "node:child_process";
import assert from "node:assert/strict";

const migration = readFileSync(new URL("../supabase/proposed/32-accounting-provider-control.sql", import.meta.url), "utf8");
const rollback = readFileSync(new URL("../supabase/proposed/32-accounting-provider-control-rollback.sql", import.meta.url), "utf8");
const isolation = readFileSync(new URL("../supabase/proposed/33-accounting-worker-isolation.sql", import.meta.url), "utf8");
const isolationRollback = readFileSync(new URL("../supabase/proposed/33-accounting-worker-isolation-rollback.sql", import.meta.url), "utf8");
const registerWorker = readFileSync(new URL("../supabase/proposed/34-accounting-worker-register.sql", import.meta.url), "utf8");
const registerWorkerRollback = readFileSync(new URL("../supabase/proposed/34-accounting-worker-register-rollback.sql", import.meta.url), "utf8");
const pricesTarget = readFileSync(new URL("../supabase/proposed/35-prices-write-target.sql", import.meta.url), "utf8");
const pricesTargetRollback = readFileSync(new URL("../supabase/proposed/35-prices-write-target-rollback.sql", import.meta.url), "utf8");
const priceFeed = readFileSync(new URL("../supabase/proposed/36-edari-price-feed.sql", import.meta.url), "utf8");
const priceFeedRollback = readFileSync(new URL("../supabase/proposed/36-edari-price-feed-rollback.sql", import.meta.url), "utf8");
const reportPublish = readFileSync(new URL("../supabase/proposed/37-edari-report-publish.sql", import.meta.url), "utf8");
const reportPublishRollback = readFileSync(new URL("../supabase/proposed/37-edari-report-publish-rollback.sql", import.meta.url), "utf8");
const shadowDays = readFileSync(new URL("../supabase/proposed/38-shadow-evidence.sql", import.meta.url), "utf8");
const shadowDaysRollback = readFileSync(new URL("../supabase/proposed/38-shadow-evidence-rollback.sql", import.meta.url), "utf8");
const invoicesDomain = readFileSync(new URL("../supabase/proposed/39-customer-invoices-domain.sql", import.meta.url), "utf8");
const invoicesDomainRollback = readFileSync(new URL("../supabase/proposed/39-customer-invoices-domain-rollback.sql", import.meta.url), "utf8");
const ownerCutover = readFileSync(new URL("../supabase/proposed/46-owner-source-cutover.sql", import.meta.url), "utf8");
const ownerCutoverRollback = readFileSync(new URL("../supabase/proposed/46-owner-source-cutover-rollback.sql", import.meta.url), "utf8");
const claimBegin = readFileSync(new URL("../supabase/proposed/44-emitter-claim-begin.sql", import.meta.url), "utf8");
const claimBeginRollback = readFileSync(new URL("../supabase/proposed/44-emitter-claim-begin-rollback.sql", import.meta.url), "utf8");
const providerStatusRead = readFileSync(new URL("../supabase/proposed/45-service-role-read-provider-status.sql", import.meta.url), "utf8");
const providerStatusReadRollback = readFileSync(new URL("../supabase/proposed/45-service-role-read-provider-status-rollback.sql", import.meta.url), "utf8");
// ملفات لصق الظل الرسمي لمجالات القراءة (ليست هجرات): بدء، إيقاف، جاهزية.
const createdTime = readFileSync(new URL("../supabase/proposed/43-edari-archive-created-time-eligibility.sql", import.meta.url), "utf8");
const createdTimeRollback = readFileSync(new URL("../supabase/proposed/43-edari-archive-created-time-eligibility-rollback.sql", import.meta.url), "utf8");
const shadowStart = readFileSync(new URL("../supabase/proposed/shadow-start-read-domains.sql", import.meta.url), "utf8");
const pricesWriteSwitch = readFileSync(new URL("../supabase/proposed/prices-write-shadow-then-cutover.sql", import.meta.url), "utf8");
const shadowStop = readFileSync(new URL("../supabase/proposed/shadow-stop-read-domains.sql", import.meta.url), "utf8");
const ownerCutoverPaste = readFileSync(new URL("../supabase/proposed/owner-cutover-read-domains.sql", import.meta.url), "utf8");
const shadowReadiness = readFileSync(new URL("../supabase/proposed/shadow-readiness-check.sql", import.meta.url), "utf8");
// ظل مجالات القطع (invoices، supabase_sync، reports_profit): نسخة حرفية من ملفي القراءة بقائمة مختلفة.
const cutStart = readFileSync(new URL("../supabase/proposed/shadow-start-cutover-domains.sql", import.meta.url), "utf8");
const cutStop = readFileSync(new URL("../supabase/proposed/shadow-stop-cutover-domains.sql", import.meta.url), "utf8");

const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); }
  catch (error) { failed += 1; results.push(`  ❌ ${name}\n     ${error && error.message}`); }
}

// ── فحوص ثابتة ───────────────────────────────────────────────────────────────
test("الهجرة لا تلمس أي جدول قائم ولا الأمين", () => {
  const code = migration.replace(/^\s*--.*$/gm, "");
  const touched = [...code.matchAll(/\b(?:alter|drop|update|delete\s+from|insert\s+into)\s+(?:table\s+)?public\.([a-z_%]+)/gi)]
    .map((m) => m[1]).filter((t) => !t.startsWith("accounting_") && t !== "%I");
  assert.deepEqual(touched, [], "الهجرة تلمس جداول خارج accounting_*");
  assert.ok(!/approved_price_items|inventory_reports|telegram_outbox|customer_requests/.test(code), "الهجرة تذكر جداول إنتاج قائمة");
});
test("الهجرة محاطة بمعاملة وحارس تطبيق مكرر", () => {
  assert.match(migration, /^begin;/m);
  assert.match(migration, /^commit;/m);
  assert.match(migration, /migration 32 guard: already applied/);
});
test("لا دالة تعدّل وسيلة الإداري الرسمية ولا جدول العمّال", () => {
  assert.doesNotMatch(migration, /update\s+public\.accounting_provider_edari_access/i);
  assert.doesNotMatch(migration, /insert\s+into\s+public\.accounting_provider_workers/i);
});
test("الصلاحيات تُسحب بقائمة صريحة لكائنات الهجرة وحدها، لا ببادئة الاسم", () => {
  const code = migration.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /like\s+'accounting/i, "سحب بالبادئة قد يمسّ كائنات قائمة");
  const created = [...code.matchAll(/^create function (public\.[a-z_]+)\(/gm)].map((m) => m[1]);
  for (const f of created) assert.ok(code.includes(`'${f}(`), `دالة بلا سحب صريح: ${f}`);
  assert.equal(created.length, 21);
});
test("ملفا التطبيق والتراجع منفصلان: كلٌّ يرفض العمل إن نُفّذ الآخر في الجلسة نفسها", () => {
  const code = migration.replace(/^\s*--.*$/gm, "");
  const rb = rollback.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /^\s*drop\s/im, "ملف التطبيق لا يحذف شيئاً");
  assert.doesNotMatch(rb, /create\s+(function|table\s+public\.)/i, "ملف التراجع لا ينشئ كائنات الهجرة");
  assert.match(code, /current_setting\('ozk\.migration32_rollback_ran', true\) = 'yes'/);
  assert.match(code, /set_config\('ozk\.migration32_apply_ran', 'yes', false\)/);
  assert.match(rb, /current_setting\('ozk\.migration32_apply_ran', true\) = 'yes'/);
  assert.match(rb, /set_config\('ozk\.migration32_rollback_ran', 'yes', false\)/);
  // علامة كل ملف تأتي بعد كل عمله وقبل commit، وحارسه قبل أي عمل.
  assert.ok(code.indexOf("migration32_apply_ran") > code.indexOf("accounting_reprint_authorize(text"), "علامة التطبيق في آخره");
  assert.ok(rb.indexOf("migration32_apply_ran") < rb.indexOf("lock table"), "حارس التراجع قبل أي قفل أو حذف");
});
test("ترتيب الأقفال ثابت: الحسم يقفل الأوضاع قبل الطلب، والإغلاق يقفل سطر القفل قبل الدفعة", () => {
  const fn = (name) => { const i = migration.indexOf(`create function public.${name}(`); return migration.slice(i, migration.indexOf("end; $$;", i)); };
  const res = fn("accounting_provider_resolve_switch");
  assert.ok(res.indexOf("from public.accounting_provider_modes order by domain for update") < res.indexOf("from public.accounting_provider_switch_requests where id = p_request_id for update"));
  const em = fn("accounting_provider_emergency_off");
  assert.ok(em.indexOf("order by domain for update") < em.indexOf("update public.accounting_provider_switch_requests"));
  const fin = fn("accounting_write_batch_finish");
  assert.ok(fin.indexOf("from public.accounting_write_leases where domain = v_domain for update") < fin.indexOf("from public.accounting_write_batches where id = p_batch for update"));
  const rel = fn("accounting_provider_release_write_lease");
  assert.match(rel, /p_fence bigint/);
  assert.ok(rel.indexOf("accounting_write_leases where domain = p_domain for update") < rel.indexOf("accounting_write_batches b"));
});
test("حسم التبديل لا يقبل قرار «مسموح» من المستدعي", () => {
  assert.doesNotMatch(migration, /p_allowed/);
  assert.match(migration, /function public\.accounting_provider_resolve_switch\(p_request_id bigint\)/);
});
test("ملف التراجع يحفظ السجلات قبل الحذف ويشترط توقف المستهلكين", () => {
  const snap = rollback.indexOf("accounting_provider_archive.snapshots (table_name");
  const firstDrop = rollback.search(/^drop /m);
  assert.ok(snap > 0 && firstDrop > snap, "الحفظ يجب أن يسبق أول حذف");
  assert.ok(rollback.indexOf("in access exclusive mode") > 0 && rollback.indexOf("in access exclusive mode") < rollback.indexOf("refusing rollback: some domain"), "القفل الحصري قبل أول فحص للجداول");
  assert.match(rollback, /accounting_write_lease_grants,\s+public\.accounting_reprint_requests in access exclusive mode/);
  for (const guard of ["workers still registered", "write lease is held", "unresolved write batch", "unconfirmed emitter claims", "pending switch request", "activity within the last 15 minutes", "stopped from edari"]) {
    assert.ok(rollback.includes(guard), `شرط ناقص: ${guard}`);
  }
});

test("الهجرة 33: قائمة دوال العامل المسموحة = كل دالة في 32 تتحقق من العامل، لا أقل ولا أكثر", () => {
  const workerFns = [];
  for (const m of migration.matchAll(/^create function public\.([a-z_]+)\(/gm)) {
    const body = migration.slice(m.index, migration.indexOf("end; $$;", m.index));
    if (body.includes("accounting_provider_assert_worker()") && m[1] !== "accounting_provider_assert_worker") workerFns.push(m[1]);
  }
  const allowed = [...isolation.matchAll(/'\/rpc\/([a-z_]+)'/g)].map((m) => m[1]);
  assert.deepEqual([...allowed].sort(), [...workerFns].sort());
  assert.equal(allowed.length, 12);
  assert.doesNotMatch(isolation.replace(/^\s*--.*$/gm, ""), /\b(revoke|grant)\b[^;]*\bon\s+(table|all\s+tables)/i, "لا تغيير لصلاحيات الجداول القائمة");
  assert.match(isolation, /^notify pgrst, 'reload config';/m);
  assert.ok(isolation.indexOf("notify pgrst") > isolation.indexOf("commit;"), "إعادة القراءة بعد commit");
});

test("الهجرة 37: قائمة الحارس = قائمة 36 حرفياً + مسار النشر، والتراجع يعيد قائمة 36 حرفياً", () => {
  const paths = (t) => [...t.replace(/^\s*--.*$/gm, "").matchAll(/^\s*'(\/rpc\/[a-z_]+)'/gm)].map((m) => m[1]);
  const p36 = paths(priceFeed);
  assert.equal(p36.length, 13);
  assert.deepEqual(paths(reportPublish), [...p36, "/rpc/accounting_edari_publish_report"]);
  assert.deepEqual(paths(reportPublishRollback), p36);
  for (const [text, flag, other] of [[reportPublish, "migration37_apply_ran", "migration37_rollback_ran"], [reportPublishRollback, "migration37_rollback_ran", "migration37_apply_ran"]]) {
    assert.match(text, /^begin;/m);
    assert.match(text, /^commit;/m);
    assert.ok(text.includes(`set_config('ozk.${flag}', 'yes', false)`), `علامة ${flag}`);
    assert.ok(text.includes(`current_setting('ozk.${other}', true) = 'yes'`), `حارس ${other}`);
    assert.ok(text.indexOf("notify pgrst, 'reload schema'") > text.indexOf("commit;"), "إعادة قراءة المخطط بعد commit");
  }
  assert.ok(reportPublish.indexOf("insert into supabase_migrations.schema_migrations") < reportPublish.indexOf("commit;"), "تسجيل الإصدار داخل المعاملة");
  const code = reportPublish.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /\b(revoke|grant)\b[^;]*\bon\s+(table|all\s+tables)/i, "لا تغيير لصلاحيات الجداول القائمة");
  assert.doesNotMatch(code, /update\s+public\.accounting_provider_(modes|edari_access)/i, "لا تغيير للأوضاع ولا لوسيلة الإداري");
});

test("ملفات الظل الرسمي: ليست هجرات، لا تغيّر المخطط ولا الصلاحيات، ولا تنتحل حساب العامل", () => {
  for (const [name, text] of [["start", shadowStart], ["stop", shadowStop], ["readiness", shadowReadiness]]) {
    const code = text.replace(/^\s*--.*$/gm, "");
    assert.doesNotMatch(code, /\b(create|alter|drop|grant|revoke|truncate)\s/i, `${name}: تغيير مخطط أو صلاحيات`);
    assert.doesNotMatch(code, /schema_migrations|accounting_worker'|accounting_provider_resolve_switch\(/i, `${name}: تسجيل هجرة أو انتحال العامل أو حسم`);
    assert.doesNotMatch(code, /\b(insert\s+into|update\s+public\.|delete\s+from)\b/i, `${name}: كتابة مباشرة على جدول`);
  }
  assert.match(shadowStart, /accounting_provider_request_switch\(d, 'ameen', 'edari', null,/, "البدء طلب ظل إداري والأساسي الأمين");
  assert.doesNotMatch(shadowStart, /'invoices'/, "الفواتير بلا مقارِن ظل فلا تُطلب");
  assert.match(shadowStop, /accounting_provider_emergency_off\(d,/);
  assert.doesNotMatch(shadowReadiness.replace(/^\s*--.*$/gm, ""), /\b(begin|commit|perform|set_config)\b/i, "الجاهزية قراءة فقط");
});
test("ملفا ظل مجالات القطع: نسخة حرفية من ملفي القراءة، لا يختلف إلا قائمة المجالات", () => {
  const body = (t) => t.slice(t.indexOf("begin;"));
  const swap = (t) => t.split("'items_prices_read', 'stock', 'receivables'").join("'invoices', 'supabase_sync', 'reports_profit'");
  assert.equal(body(cutStart), swap(body(shadowStart)));
  assert.equal(body(cutStop), swap(body(shadowStop)));
});

function candidateDirs() {
  const dirs = [];
  for (const root of ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"]) {
    if (!existsSync(root)) continue;
    for (const name of readdirSync(root).sort().reverse()) {
      if (root.endsWith("postgresql") || name.startsWith("postgresql")) dirs.push(path.join(root, name, "bin"));
    }
  }
  for (const p of (process.env.PATH || "").split(path.delimiter)) if (p) dirs.push(p);
  return dirs;
}
const pgBin = candidateDirs().find((d) => ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));

if (!pgBin) {
  if (process.env.CI) { results.push("  ❌ Postgres غير موجود على CI"); failed += 1; }
  else results.push("  ⚠️ Postgres غير موجود محلياً — تُخطّيت فحوص التنفيذ");
} else if (typeof process.getuid === "function" && process.getuid() === 0) {
  if (process.env.CI) { results.push("  ❌ initdb لا يعمل كـroot على CI"); failed += 1; }
  else results.push("  ⚠️ initdb يرفض العمل كـroot — شغّل الفحص بمستخدم عادي لتنفيذ فحوص Postgres");
} else {
  await runDbTests();
}

async function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "acctp-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  const run = (b, args) => spawnSync(bin(b), args, { encoding: "utf8", env });
  const psqlArgs = (file) => ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", file];
  let started = false;
  let n = 0;
  const sql = (text) => {
    const file = path.join(work, `q${++n}.sql`);
    writeFileSync(file, text);
    const out = run("psql", psqlArgs(file));
    if (out.status !== 0) throw new Error(`psql: ${out.stderr.trim()}`);
    return out.stdout.trim();
  };
  const sqlError = (text) => {
    try { sql(text); } catch (e) { return e.message; }
    return null;
  };
  const jwt = (sub, email, role) => `set role authenticated; select set_config('request.jwt.claims', '{"sub":"${sub}","email":"${email}","app_metadata":{"role":"${role}"}}', false);`;
  const OWNER_UID = "00000000-0000-0000-0000-00000000000a";
  const WORKER_UID = "00000000-0000-0000-0000-00000000000c";
  const OWNER = jwt(OWNER_UID, "owner@test.invalid", "owner");           // المالك من اللوحة: يطلب ويصالح، لا يحسم
  const WORKER = jwt(WORKER_UID, "worker@test.invalid", "accounting_worker"); // عامل Windows: دور مستقل ليس مالكاً، ومسجّل
  const STAFF = jwt("00000000-0000-0000-0000-00000000000b", "staff@test.invalid", "staff");
  const as = (who) => (q) => sql(`\\o /dev/null\n${who}\n\\o\n${q}`);
  const asErr = (who) => (q) => sqlError(`\\o /dev/null\n${who}\n\\o\n${q}`);
  const asOwner = as(OWNER), asWorker = as(WORKER);
  const asOwnerErr = asErr(OWNER), asWorkerErr = asErr(WORKER), asStaffErr = asErr(STAFF);
  const asAnonErr = (q) => sqlError(`set role anon;\n${q}`);
  // مطالبة مُصدِر. opts: provider, key, date, created, migrated, stale.
  const claimSql = (emitter, docId, token, o = {}) => {
    const v = (x) => (x === null ? "null" : `'${x}'`);
    return `select accounting_emitter_claim('${emitter}', '${o.provider || "ameen"}', 'invoice', '${docId}', '${o.key || `sale:wholesale:${docId}`}', ${v(o.date === undefined ? "2026-12-01" : o.date)}, ${v(o.created === undefined ? null : o.created)}, ${o.migrated === undefined ? "false" : o.migrated}, '${token}', null, ${o.stale || 900});`;
  };
  const claim = (...a) => asWorker(claimSql(...a));
  // finishRaw: إغلاق المطالبة وحده. finish(…, true): إعلان بدء الأثر ثم تأكيده (المسار الطبيعي للعامل).
  const finishRaw = (emitter, docId, token, ok, provider = "ameen") => asWorker(`select accounting_emitter_finish('${emitter}', '${provider}', 'invoice', '${docId}', '${token}', ${ok});`);
  const beginEffect = (emitter, docId, token, provider = "ameen") => asWorker(`select accounting_emitter_begin_effect('${emitter}', '${provider}', 'invoice', '${docId}', '${token}');`);
  const finish = (emitter, docId, token, ok, provider = "ameen") => ok
    ? asWorker(`\\o /dev/null\nselect accounting_emitter_begin_effect('${emitter}', '${provider}', 'invoice', '${docId}', '${token}');\n\\o\nselect accounting_emitter_finish('${emitter}', '${provider}', 'invoice', '${docId}', '${token}', true);`)
    : finishRaw(emitter, docId, token, false, provider);
  // يجعل مطالبة متقادمة (عاملها لم يعد يستطيع البدء)، ومعلنة البدء منذ زمن إن وُجد البدء.
  const ageClaim = (docId) => sql(`update accounting_emitter_ledger set claimed_at = now() - interval '2 hours', stale_after = now() - interval '1 hour',
      effect_started_at = case when effect_started_at is null then null else now() - interval '2 hours' end where doc_id = '${docId}';`);
  // تحرير القفل بالرمز والسياج: السياج من سجل المنح (العامل يعرفه من نتيجة الاستحواذ).
  const fenceOf = (tok) => sql(`select coalesce(max(fence), 0) from accounting_write_lease_grants where token = '${tok}';`);
  const rel = (tok) => asWorker(`select accounting_provider_release_write_lease('prices_write','${tok}', ${fenceOf(tok)});`);
  const relErr = (tok) => asWorkerErr(`select accounting_provider_release_write_lease('prices_write','${tok}', ${fenceOf(tok)});`);
  const bg = (file) => new Promise((resolveOut) => {
    const p = spawn(bin("psql"), psqlArgs(file), { env });
    let o = "", e = "";
    p.stdout.on("data", (d) => { o += d; });
    p.stderr.on("data", (d) => { e += d; });
    p.on("close", (code) => resolveOut({ out: o.trim(), err: e.trim(), code }));
  });
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const request = (args) => asOwner(`select accounting_provider_request_switch(${args});`);
  const resolve = (id) => asWorker(`select accounting_provider_resolve_switch(${id});`);
  // يجعل موعد التحويل لطلب معلّق قد حلّ (بدل الانتظار): يسبق الطلبُ الموعدَ كما في الواقع.
  const ripen = (id) => sql(`update accounting_provider_switch_requests set requested_at = now() - interval '2 hours', cutover_at = now() - interval '1 hour' where id = ${id};`);
  const mode = (d) => asOwner(`select primary_provider || '/' || coalesce(shadow_provider, '-') from accounting_provider_modes where domain = '${d}';`);
  try {
    spawnSync("mkdir", ["-p", sock]);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, `initdb: ${r.stderr}`);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, `pg_ctl start: ${r.stderr}`);
    started = true;

    sql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      -- صلاحيات Supabase الافتراضية كما قُرئت من الإنتاج (pg_default_acl): كل جدول/تسلسل/دالة
      -- جديدة تُمنح لـanon وauthenticated وservice_role تلقائياً؛ الهجرة يجب أن تسحبها بنفسها.
      alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
      alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      create schema auth; grant usage on schema auth to anon, authenticated, service_role;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
      grant execute on all functions in schema auth to anon, authenticated, service_role;
      -- نسخة الإنتاج حرفياً (قُرئت من pg_proc).
      create function public.is_owner() returns boolean language sql stable set search_path = public, pg_temp as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) = 'owner' $$;
      revoke execute on function public.is_owner() from public, anon;
    `);
    sql(migration);

    test("البذر: 13 مجالاً على الأمين بلا ظل، الإداري غير متحقق منه، ولا عامل مسجّل", () => {
      assert.equal(asOwner("select count(*) from accounting_provider_modes where primary_provider='ameen' and shadow_provider is null;"), "13");
      assert.equal(asOwner("select read_verified::text || write_verified::text from accounting_provider_edari_access;"), "falsefalse");
      assert.equal(sql("select count(*) from accounting_provider_workers;"), "0");
    });
    test("إعادة التطبيق يرفضها الحارس", () => {
      assert.match(sqlError(migration) || "", /already applied/);
    });
    test("بلا عامل مسجّل لا قدرة تشغيلية: المالك لا يحسم ولا يطالب ولا يقفل", () => {
      const id = request("'archive','off'");
      assert.match(asOwnerErr(`select accounting_provider_resolve_switch(${id});`) || "", /not_a_worker/);
      assert.match(asOwnerErr(claimSql("print_auto", "doc-x", "token-x-0001")) || "", /not_a_worker/);
      assert.match(asOwnerErr("select accounting_provider_acquire_write_lease('prices_write','ameen','token-own-01');") || "", /not_a_worker/);
      assert.match(asOwnerErr("select accounting_provider_report_status('stock','ameen','ok', now(), now());") || "", /not_a_worker/);
      assert.match(asWorkerErr(claimSql("print_auto", "doc-x", "token-x-0002")) || "", /not_a_worker/, "دور العامل بلا تسجيل");
      asOwner(`select accounting_provider_cancel_switch(${id});`);
    });

    // تسجيل عامل الاختبار (في الإنتاج: هجرة لاحقة بموافقة المالك فقط).
    sql(`insert into accounting_provider_workers (user_id, label, added_by) values ('${WORKER_UID}', 'test worker', 'check');`);

    test("غير المالك و anon لا يقرؤون ولا يكتبون", () => {
      assert.equal(sql(`\\o /dev/null\n${STAFF}\n\\o\nselect count(*) from accounting_provider_modes;`), "0");
      assert.match(asStaffErr("select accounting_provider_request_switch('stock','ameen');") || "", /not_allowed/);
      assert.match(asAnonErr("select count(*) from accounting_provider_modes;") || "", /permission denied/);
      assert.match(asAnonErr(claimSql("print_auto", "x", "token-anon-1")) || "", /permission denied/);
      assert.match(asOwnerErr("update accounting_provider_modes set primary_provider='off' where domain='site';") || "", /permission denied/);
    });
    test("is_owner تعيد NULL أو JWT بلا هوية ⇒ رفض صريح", () => {
      assert.match(sqlError(`begin;
        create or replace function public.is_owner() returns boolean language sql stable as $$ select null::boolean $$;
        \\o /dev/null\n${WORKER}\n\\o
        select accounting_provider_request_switch('stock','ameen');
        rollback;`) || "", /not_allowed/);
      assert.match(sqlError(`set role authenticated; select set_config('request.jwt.claims', '{"app_metadata":{"role":"owner"}}', false);
        select accounting_provider_request_switch('stock','ameen');`) || "", /not_allowed/, "مالك بلا sub");
      assert.match(sqlError("set role authenticated; select accounting_provider_request_switch('stock','ameen');") || "", /not_allowed/, "بلا JWT");
    });
    test("حسم التبديل: لا معامل «مسموح»، والعامل والمالك دوران منفصلان، وغير العامل مرفوض", () => {
      const id = request("'archive','off'");
      assert.match(asWorkerErr(`select accounting_provider_resolve_switch(${id}, true);`) || "", /does not exist/);
      assert.match(asStaffErr(`select accounting_provider_resolve_switch(${id});`) || "", /not_a_worker/);
      asOwner(`select accounting_provider_cancel_switch(${id});`);
      // فصل الدورين: العامل لا يطلب ولا يكسر ولا يصالح ولا يقرأ الجداول؛ والمالك المسجّل في الجدول ليس عاملاً.
      assert.match(asWorkerErr("select accounting_provider_request_switch('archive','off');") || "", /not_allowed/);
      assert.match(asWorkerErr("select accounting_emitter_reconcile('print_auto','ameen','invoice','x','emitted','دليل طويل بما يكفي');") || "", /not_allowed/);
      assert.match(asWorkerErr("select accounting_provider_break_write_lease('prices_write','tttttttt','دليل طويل بما يكفي للكسر هنا');") || "", /not_allowed/);
      assert.equal(asWorker("select count(*) from accounting_provider_modes;"), "0");
      sql(`insert into accounting_provider_workers (user_id, label, added_by) values ('${OWNER_UID}', 'owner misregistered', 'check');`);
      assert.match(asOwnerErr(`select accounting_provider_resolve_switch(${request("'archive','off'")});`) || "", /not_a_worker/);
      sql(`delete from accounting_provider_workers where user_id = '${OWNER_UID}';`);
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
      assert.equal(mode("archive"), "ameen/-");
    });
    test("الإداري مرفوض في primary وshadow (وسيلة رسمية غير متحقق منها) ولا يتغير شيء", () => {
      const id = request("'stock','ameen','edari'");
      assert.match(resolve(id), /edari_read_unverified/);
      assert.equal(mode("stock"), "ameen/-");
      assert.match(asOwnerErr("select accounting_provider_request_switch('stock','edari');") || "", /cutover_required/);
    });
    test("المُصدِر يتبع الفواتير ولا ظل له", () => {
      const a = request("'print_auto','ameen','edari'");
      assert.match(resolve(a), /emitter_cannot_shadow/);
      const b = request("'print_auto','edari',null, now() + interval '1 day'");
      assert.match(resolve(b), /emitter_must_follow_invoices/);
      assert.equal(mode("print_auto"), "ameen/-");
    });
    test("تبديل الفواتير يجرّ المُصدِرات ذرياً مع سطر تدقيق لكل مجال، وتيليغرام مستقل", () => {
      const id = request("'invoices','off'");
      assert.match(resolve(id), /"status": "applied"/);
      assert.equal(asOwner("select string_agg(domain || '=' || primary_provider, ',' order by domain) from accounting_provider_modes where domain in ('invoices','print_auto','print_manual','reprint','archive','telegram');"),
        "archive=off,invoices=off,print_auto=off,print_manual=off,reprint=off,telegram=ameen");
      assert.equal(asOwner(`select count(*) from accounting_provider_modes_audit where request_id = ${id};`), "5");
      assert.match(resolve(request("'invoices','ameen'")), /"domains": \["invoices"\]/, "العودة لا تعيد تشغيل المُصدِرات المطفأة ضمنياً");
      for (const d of ["print_auto", "print_manual", "reprint", "archive"]) assert.match(resolve(request(`'${d}','ameen'`)), /applied/);
      assert.equal(asOwner("select count(*) from accounting_provider_modes where primary_provider='ameen';"), "13");
    });
    test("لا تبديل أثناء إصدار غير مؤكد أو قفل كتابة قائم", () => {
      assert.match(claim("print_auto", "DOC-INFLIGHT", "token-if-0001"), /"emit": true/);
      assert.match(resolve(request("'invoices','off'")), /emissions_in_flight/);
      assert.equal(mode("invoices"), "ameen/-");
      assert.equal(finish("print_auto", "DOC-INFLIGHT", "token-if-0001", true), "confirmed");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-sw-0001');"), /"granted": true/);
      assert.match(resolve(request("'prices_write','off'")), /write_lease_active/);
      assert.equal(rel("token-sw-0001"), "t");
    });

    test("دفتر المُصدِرات: مرة واحدة لكل مستند، والمزوّد غير النشط لا يُصدَر", () => {
      assert.match(claim("print_auto", "DOC-A", "token-a-0001"), /"emit": true/);
      assert.match(claim("print_auto", "doc-a", "token-b-0001"), /in_progress/);
      assert.equal(finish("print_auto", "DOC-A", "token-b-0001", true), "token_mismatch");
      assert.equal(finish("print_auto", "DOC-A", "token-a-0001", true), "confirmed");
      assert.match(claim("print_auto", "doc-a", "token-c-0001"), /already_emitted/);
      assert.match(claim("archive", "DOC-A", "token-d-0001"), /"emit": true/);
      assert.equal(finish("archive", "DOC-A", "token-d-0001", true), "confirmed");
      assert.match(claim("print_auto", "E-1", "token-e-0001", { provider: "edari" }), /suppress_inactive_provider/);
    });
    test("المنقول أو غير المصرّح بنقله لا يُصدَر، والهوية والتاريخ إلزاميان", () => {
      assert.match(claim("print_auto", "DOC-M", "token-m-0001", { migrated: true }), /suppress_migrated/);
      assert.match(claim("print_auto", "DOC-M", "token-m-0002", { migrated: "null" }), /suppress_migrated/);
      assert.match(asWorkerErr(claimSql("print_auto", "DOC-M", "token-m-0003", { key: " " })) || "", /doc_identity_required/);
      assert.match(asWorkerErr(claimSql("print_auto", "DOC-M", "token-m-0004", { date: null })) || "", /doc_date_required/);
    });
    test("فشل مؤكد قبل الأثر ⇒ تحرير، فتُعاد المحاولة مرة واحدة", () => {
      assert.match(claim("print_auto", "DOC-F", "token-f-0001"), /"emit": true/);
      assert.equal(finish("print_auto", "DOC-F", "token-f-0001", false), "released");
      assert.match(claim("print_auto", "DOC-F", "token-f-0002"), /"emit": true/);
      assert.equal(finish("print_auto", "DOC-F", "token-f-0002", true), "confirmed");
    });
    test("لا emit=true ثانٍ لنفس المطالبة ولا لصاحب الرمز نفسه، والمنتهية تبقى in_doubt", () => {
      assert.match(claim("print_auto", "DOC-RT", "token-rt-0001"), /"emit": true/);
      assert.match(claim("print_auto", "DOC-RT", "token-rt-0001"), /"emit": false, "reason": "already_claimed"/);
      assert.match(beginEffect("print_auto", "DOC-RT", "token-rt-0001"), /"go": true/);
      assert.match(beginEffect("print_auto", "DOC-RT", "token-rt-0001"), /effect_already_started/, "لا بدء ثانٍ لأثر قد يكون حصل");
      ageClaim("doc-rt");
      assert.match(claim("print_auto", "DOC-RT", "token-rt-0001", { stale: 86400 }), /"emit": false, "reason": "in_doubt"/, "المستدعي لا يمدّد مهلة التقادم");
      assert.match(asWorkerErr("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-RT','k','2026-12-01',null,false,null);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-RT',null,true);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_emitter_claim('print_auto',null,'invoice','DOC-RT','k','2026-12-01',null,false,'token-rt-0002');") || "", /invalid_provider/);
      assert.equal(finishRaw("print_auto", "DOC-RT", "token-rt-0001", true), "confirmed", "العامل الذي بدأ الأثر وأتمّه يؤكده");
    });
    test("طُبع ثم مات العامل قبل التأكيد ⇒ in_doubt بلا إعادة تلقائية، والمصالحة بدليل تحسم", () => {
      assert.match(claim("print_auto", "DOC-S", "token-s-0001"), /"emit": true/);
      ageClaim("doc-s");
      assert.match(claim("print_auto", "DOC-S", "token-s-0002", { stale: 60 }), /in_doubt/);
      assert.match(claim("print_auto", "DOC-S", "token-s-0003", { stale: 86400 }), /in_doubt/);
      assert.equal(asOwner("select count(*) from accounting_emitter_ledger where doc_id = 'doc-s' and claim_token = 'token-s-0001';"), "1", "لا استعادة صامتة");
      assert.match(asStaffErr("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','سجل الطابعة يثبت الطباعة');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','قصير');") || "", /check constraint/);
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','سجل الطابعة 14:02 يثبت الطباعة');"), "emitted");
      assert.match(claim("print_auto", "DOC-S", "token-s-0004"), /already_emitted/);
      assert.match(claim("print_auto", "DOC-T", "token-t-0001"), /"emit": true/);
      const recT = "select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-T','not_emitted','طابور الطابعة فارغ ولا ورقة');";
      assert.equal(asOwner(recT), "claim_still_active", "مطالبة حديثة: عاملها قد يبدأ الآن");
      ageClaim("doc-t");
      assert.equal(asOwner(recT), "not_emitted");
      assert.match(claim("print_auto", "DOC-T", "token-t-0002"), /"emit": true/);
      assert.match(claim("print_auto", "DOC-T", "token-t-0003"), /in_progress/);
      finish("print_auto", "DOC-T", "token-t-0002", true);
      assert.equal(asOwner("select count(*) from accounting_emitter_reconciliations;"), "2");
    });
    test("رقم وتاريخ لمستند آخر من نفس المزوّد ⇒ doc_key_conflict حتى يحسمه المالك", () => {
      assert.match(claim("print_auto", "GUID-1", "token-k-0001", { key: "sale:wholesale:500:2026-12-01" }), /"emit": true/);
      finish("print_auto", "GUID-1", "token-k-0001", true);
      assert.match(claim("print_auto", "GUID-2", "token-k-0002", { key: "sale:wholesale:500:2026-12-01" }), /doc_key_conflict/);
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','GUID-1','distinct_document','رقم أُعيد استعماله بعد حذف الفاتورة');"), "distinct_document");
      assert.match(claim("print_auto", "GUID-2", "token-k-0003", { key: "sale:wholesale:500:2026-12-01" }), /"emit": true/);
      finish("print_auto", "GUID-2", "token-k-0003", true);
    });

    test("بدء الأثر: إعلان قبل التنفيذ، ولا تأكيد بلا إعلان، والمتقادمة لا تبدأ", () => {
      assert.match(claim("print_auto", "DOC-E1", "token-e1-0001"), /"emit": true/);
      assert.equal(finishRaw("print_auto", "DOC-E1", "token-e1-0001", true), "effect_not_begun");
      assert.match(beginEffect("print_auto", "DOC-E1", "token-e1-9999"), /token_mismatch/);
      assert.match(asWorkerErr("select accounting_emitter_begin_effect('print_auto','ameen','invoice','DOC-E1',null);") || "", /token_required/);
      ageClaim("doc-e1");
      assert.match(beginEffect("print_auto", "DOC-E1", "token-e1-0001"), /"go": false, "reason": "claim_stale"/, "العامل المتأخر لا يبدأ بعد التقادم");
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-E1','not_emitted','لم يبدأ الأثر وسجل الطابعة فارغ');"), "not_emitted");
      assert.match(beginEffect("print_auto", "DOC-E1", "token-e1-0001"), /not_claimed/, "بعد المصالحة لا يبدأ الرمز القديم");
      assert.match(claim("print_auto", "DOC-E1", "token-e1-0002"), /"emit": true/);
      assert.equal(finish("print_auto", "DOC-E1", "token-e1-0002", true), "confirmed");
    });
    test("لا مصالحة لمطالبة طباعة ما زال عاملها ينفّذها، فلا تُعاد الفاتورة مرتين", () => {
      assert.match(claim("print_auto", "DOC-P1", "token-p1-0001"), /"emit": true/);
      assert.match(beginEffect("print_auto", "DOC-P1", "token-p1-0001"), /"go": true/);
      const rec = "select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-P1','not_emitted','الطابعة لا تظهر شيئاً في الطابور');";
      assert.equal(asOwner(rec), "claim_still_active");
      // تقادمت المطالبة لكن البدء أُعلن قبل قليل: العامل قد يكون يطبع الآن.
      sql("update accounting_emitter_ledger set claimed_at = now() - interval '20 minutes', stale_after = now() - interval '5 minutes', effect_started_at = now() - interval '6 minutes' where doc_id = 'doc-p1';");
      assert.equal(asOwner(rec), "claim_still_active", "بدء معلن حديث يُمهل مدة المطالبة كاملة");
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-P1','emitted','الطابعة لا تظهر شيئاً في الطابور');"), "claim_still_active");
      assert.match(claim("print_auto", "DOC-P1", "token-p1-0002"), /in_doubt/, "ولا يُمنح لغيره");
      assert.equal(finishRaw("print_auto", "DOC-P1", "token-p1-0001", true), "confirmed", "العامل يكمل ويؤكد");
      assert.match(claim("print_auto", "DOC-P1", "token-p1-0003"), /already_emitted/);
    });
    test("إعادة الطباعة اليدوية المقصودة مسموحة لكل طلب جديد، وتكرار الطلب نفسه لا يطبع مرتين", () => {
      const rp = (req, doc = "DOC-A", prov = "ameen") => asWorker(`select accounting_reprint_authorize('${prov}', 'invoice', '${doc}', '${req}', '2026-12-01', null, false);`);
      assert.match(rp("reprint-req-0001"), /"go": true/, "مستند طُبع وأُرشف سابقاً");
      assert.match(rp("reprint-req-0001"), /request_already_authorized/, "نقرتان أو إعادة محاولة = طلب واحد");
      assert.match(rp("reprint-req-0002"), /"go": true/, "طلب جديد للمستند نفسه");
      assert.match(rp("reprint-req-0003", "E-1", "edari"), /suppress_inactive_provider/);
      assert.match(asWorkerErr("select accounting_reprint_authorize('ameen','invoice','DOC-A',null,'2026-12-01',null,false);") || "", /request_id_required/);
      assert.match(asOwnerErr("select accounting_reprint_authorize('ameen','invoice','DOC-A','reprint-req-0004','2026-12-01',null,false);") || "", /not_a_worker/);
      // الطباعة اليدوية الأولى عبر الدفتر: النسخة الثانية العرضية مرفوضة، والمقصودة تمرّ بإعادة الطباعة.
      assert.match(claim("print_manual", "DOC-A", "token-pm-0001"), /"emit": true/);
      assert.equal(finish("print_manual", "DOC-A", "token-pm-0001", true), "confirmed");
      assert.match(claim("print_manual", "DOC-A", "token-pm-0002"), /already_emitted/);
      assert.match(rp("reprint-req-0005"), /"go": true/);
      assert.match(resolve(request("'reprint','off'")), /applied/);
      assert.match(rp("reprint-req-0006"), /emitter_off/);
      assert.match(resolve(request("'reprint','ameen'")), /applied/);
      assert.equal(asOwner("select count(*) from accounting_reprint_requests;"), "3");
    });

    // تزامن حقيقي: 8 عمليات psql متوازية تطالب بنفس المستند.
    const parallel = async (file) => Promise.all(Array.from({ length: 8 }, () => new Promise((resolveOut) => {
      const p = spawn(bin("psql"), psqlArgs(file), { env });
      let o = "";
      p.stdout.on("data", (d) => { o += d; });
      p.on("close", () => resolveOut(o.trim()));
    })));
    const claimFile = path.join(work, "claim.sql");
    writeFileSync(claimFile, `\\o /dev/null\n${WORKER}\n\\o\nselect (accounting_emitter_claim('print_auto','ameen','invoice','RACE-1','sale:wholesale:race-1','2026-12-01',null,false,'token-race-' || pg_backend_pid()))->>'emit';`);
    const outs = await parallel(claimFile);
    test("8 مطالبات متوازية بنفس المستند ⇒ إصدار واحد فقط", () => {
      assert.equal(outs.filter((o) => o === "true").length, 1, outs.join(","));
      assert.equal(outs.filter((o) => o === "false").length, 7);
    });
    sql("delete from accounting_emitter_ledger where confirmed_at is null;");

    test("قفل الكتابة: الهدف النشط وحده، سياج ثابت عند التجديد، ودورة واحدة", () => {
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','edari','token-edari-1');"), /not_active_target/);
      const first = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-1');"));
      assert.equal(first.granted, true);
      const renew = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-1');"));
      assert.equal(renew.renewed, true);
      assert.equal(renew.fence, first.fence);
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-ameen-2');"), /held_by_other_run/);
      assert.equal(rel("token-ameen-1"), "t");
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('stock','ameen','token-ameen-3');") || "", /not_a_write_domain/);
    });
    test("دفعة كتابة: تُفتح بالسياج الحي فقط، ولا يُحرَّر القفل قبل إغلاقها", () => {
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-b1-0001');"));
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-b1-0001', ${l.fence + 1}, 'batch-x', 3);`) || "", /lease_lost/);
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-b1-0001', ${l.fence}, 'batch-1', 3);`);
      assert.match(relErr("token-b1-0001") || "", /batch_unfinished/);
      assert.equal(asWorker(`select accounting_write_batch_finish(${b}, 'token-b1-0001', 'verified');`), "verified");
      assert.equal(rel("token-b1-0001"), "t");
    });
    test("انتهاء المهلة لا يمنح القفل لغيره، والعامل القديم لا يجدّد ولا يبدأ دفعة", () => {
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-old-0001');"));
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-old-0001', ${l.fence}, 'batch-old', 5);`);
      sql("update accounting_write_leases set expires_at = now() - interval '1 second' where domain = 'prices_write';");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-new-0001');"), /stale_lease_needs_break/);
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-old-0001');"), /lease_expired_stop/);
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-old-0001', ${l.fence}, 'batch-old-2', 5);`) || "", /lease_expired|batch/);
      // المالك يكسر القفل بدليل؛ الدفعة الجارية تصير in_doubt ولا قفل جديد قبل مصالحتها.
      assert.match(asStaffErr("select accounting_provider_break_write_lease('prices_write','token-old-0001','عملية العامل غير موجودة في مدير المهام');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_provider_break_write_lease('prices_write','token-old-0001','قصير');") || "", /check constraint/);
      assert.equal(asOwner("select accounting_provider_break_write_lease('prices_write','token-old-0001','عملية العامل غير موجودة في مدير المهام منذ 14:00');"), "broken");
      assert.equal(asOwner(`select status from accounting_write_batches where id = ${b};`), "in_doubt");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-new-0001');"), /write_batch_unreconciled/);
      assert.equal(asWorker(`select accounting_write_batch_finish(${b}, 'token-old-0001', 'verified');`), "not_started:in_doubt", "العامل القديم الذي استيقظ لا يحسم شيئاً");
      assert.equal(asOwner(`select accounting_write_batch_reconcile(${b}, 'applied', 'قراءة الأسعار بعد الكتابة مطابقة للدفعة');`), "reconciled_applied");
      const n2 = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-new-0001');"));
      assert.ok(n2.granted && n2.fence > l.fence, "سياج جديد أكبر");
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-old-0001', ${l.fence}, 'batch-old-3', 5);`) || "", /lease_lost/);
      assert.equal(rel("token-old-0001"), "f");
      // انتهت المهلة أثناء الكتابة (بلا كسر): التحقق لا يُعدّ موثوقاً ⇒ in_doubt.
      const b2 = asWorker(`select accounting_write_batch_begin('prices_write','token-new-0001', ${n2.fence}, 'batch-new', 2);`);
      sql("update accounting_write_leases set expires_at = now() - interval '1 second' where domain = 'prices_write';");
      assert.equal(asWorker(`select accounting_write_batch_finish(${b2}, 'token-new-0001', 'verified');`), "verified:lease_lost");
      assert.equal(asOwner(`select status from accounting_write_batches where id = ${b2};`), "in_doubt");
      asOwner(`select accounting_write_batch_reconcile(${b2}, 'applied', 'قراءة لاحقة مطابقة للدفعة');`);
      assert.equal(rel("token-new-0001"), "t");
    });

    test("NULL في الرمز أو السياج مرفوض صراحةً في كل دوال القفل والدفعات", () => {
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('prices_write','ameen',null);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('prices_write',null,'token-nl-0001');") || "", /invalid_holder/);
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-nl-0001');"));
      assert.match(asWorkerErr("select accounting_write_batch_begin('prices_write',null, " + l.fence + ", 'b', 1);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_write_batch_begin('prices_write','token-nl-0001', null, 'b', 1);") || "", /fence_required/);
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-nl-0001', ${l.fence}, 'b-nl', 1);`);
      assert.match(asWorkerErr(`select accounting_write_batch_finish(${b}, null, 'verified');`) || "", /token_required/);
      assert.match(asWorkerErr(`select accounting_provider_release_write_lease('prices_write', null, ${l.fence});`) || "", /token_required/);
      assert.match(asWorkerErr("select accounting_provider_release_write_lease('prices_write', 'token-nl-0001', null);") || "", /fence_required/);
      sql("update accounting_write_leases set expires_at = now() - interval '1 second' where domain = 'prices_write';");
      assert.match(asOwnerErr("select accounting_provider_break_write_lease('prices_write', null, 'العامل متوقف فعلاً منذ ساعة كاملة');") || "", /token_required/);
      assert.equal(asWorker(`select accounting_write_batch_finish(${b}, 'token-nl-0001', 'failed');`), "failed:lease_lost");
      assert.equal(asOwner(`select status from accounting_write_batches where id = ${b};`), "in_doubt", "فقدان القفل: حتى «فشل بلا أثر» لا يُوثق به");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-nl-0001');"), /write_batch_unreconciled/);
      asOwner("select accounting_provider_break_write_lease('prices_write','token-nl-0001','العامل متوقف فعلاً منذ ساعة كاملة');");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-nl-0002');"), /write_batch_unreconciled/);
      asOwner(`select accounting_write_batch_reconcile(${b}, 'not_applied', 'قراءة لاحقة: لا سعر تغيّر');`);
    });
    test("عدم المطابقة يحجب القفل والدفعات الجديدة حتى المصالحة", () => {
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-mm-0001');"));
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-mm-0001', ${l.fence}, 'b-mm', 2);`);
      assert.equal(asWorker(`select accounting_write_batch_finish(${b}, 'token-mm-0001', 'mismatch');`), "mismatch");
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-mm-0001', ${l.fence}, 'b-mm-2', 2);`) || "", /write_batch_unreconciled/, "ولو بالقفل الحي نفسه");
      assert.equal(rel("token-mm-0001"), "t");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-mm-0002');"), /write_batch_unreconciled/);
      assert.match(resolve(request("'prices_write','off'")), /write_batch_unresolved/);
      assert.equal(asOwner(`select accounting_write_batch_reconcile(${b}, 'applied', 'صُحّحت الأسعار يدوياً وطابقت');`), "reconciled_applied");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-mm-0002');"), /"granted": true/);
      assert.equal(rel("token-mm-0002"), "t");
    });

    test("رمز القفل لمرة واحدة، والتحرير يحتاج الرمز والسياج: العامل القديم لا يحرر قفل غيره", () => {
      const a = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-tr-0001');"));
      assert.equal(asWorker(`select accounting_provider_release_write_lease('prices_write','token-tr-0001', ${a.fence + 100});`), "f", "سياج خاطئ");
      assert.equal(rel("token-tr-0001"), "t");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-tr-0001');"), /token_reused/, "رمز محرَّر لا يُعاد");
      // العامل القديم (A) يتوقف، يُكسر قفله، يأخذ (B) القفل، ثم يستيقظ A ويحاول التحرير.
      const old = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-tr-000A');"));
      sql("update accounting_write_leases set expires_at = now() - interval '1 second' where domain = 'prices_write';");
      asOwner("select accounting_provider_break_write_lease('prices_write','token-tr-000A','العامل متوقف فعلاً منذ ربع ساعة');");
      const b = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-tr-000B');"));
      assert.ok(b.granted && b.fence > old.fence);
      assert.equal(asWorker(`select accounting_provider_release_write_lease('prices_write','token-tr-000A', ${old.fence});`), "f");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-tr-000A');"), /token_reused/, "ولا يحصل على قفل جديد برمزه القديم");
      assert.equal(sql("select token from accounting_write_leases where domain = 'prices_write';"), "token-tr-000B", "قفل B سليم");
      assert.equal(sql("select string_agg(end_reason, ',' order by fence) from accounting_write_lease_grants where token in ('token-tr-0001','token-tr-000A');"), "released,broken");
      // مفتاح الدفعة: إعادة نداء الفتح نفسه تعيد الدفعة نفسها، والمفتاح لا يُفتح ثانية في الدورة.
      const b1 = asWorker(`select accounting_write_batch_begin('prices_write','token-tr-000B', ${b.fence}, 'batch-dup', 2);`);
      assert.equal(asWorker(`select accounting_write_batch_begin('prices_write','token-tr-000B', ${b.fence}, 'batch-dup', 2);`), b1, "إعادة محاولة الفتح");
      assert.equal(sql("select count(*) from accounting_write_batches where batch_id = 'batch-dup';"), "1");
      assert.equal(asWorker(`select accounting_write_batch_finish(${b1}, 'token-tr-000B', 'verified');`), "verified");
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-tr-000B', ${b.fence}, 'batch-dup', 2);`) || "", /batch_id_reused_in_run/);
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-tr-000B', ${b.fence}, null, 2);`) || "", /batch_id_required/);
      const b2 = asWorker(`select accounting_write_batch_begin('prices_write','token-tr-000B', ${b.fence}, 'batch-next', 1);`);
      asWorker(`select accounting_write_batch_finish(${b2}, 'token-tr-000B', 'verified');`);
      assert.equal(rel("token-tr-000B"), "t");
    });

    // تزامن حقيقي على قفل الكتابة: 8 عمليات تبدأ معاً على قفل غائب.
    const leaseFile = path.join(work, "lease.sql");
    const startAt = new Date(Date.now() + 1500).toISOString();
    writeFileSync(leaseFile, `\\o /dev/null\n${WORKER}\nselect pg_sleep(greatest(0, extract(epoch from ('${startAt}'::timestamptz - clock_timestamp()))));\n\\o\nselect (accounting_provider_acquire_write_lease('prices_write','ameen', 'lease-race-' || pg_backend_pid()))->>'granted';`);
    const leaseOuts = await parallel(leaseFile);
    test("8 استحواذات متوازية على قفل غائب ⇒ كاتب واحد فقط، والقفل باسمه", () => {
      assert.equal(leaseOuts.filter((o) => o === "true").length, 1, leaseOuts.join(","));
      assert.equal(leaseOuts.filter((o) => o === "false").length, 7);
      assert.equal(sql("select count(*) from accounting_write_leases where domain = 'prices_write';"), "1");
    });
    sql("delete from accounting_write_leases;");

    // ── الانتقال إلى الإداري بأدلة القاعدة (بيئة الاختبار وحدها تفترض وسيلة رسمية متحققاً منها) ──
    sql("update accounting_provider_edari_access set read_verified = true, read_method = 'test-only', read_evidence = 'isolated check';");
    // تاريخ مستند الأمين الذي يُنقل برقمه إلى الإداري: غداً بتوقيت دمشق، فيقع دائماً في يوم التحويل أو بعده.
    // تاريخ ثابت (كان 2026-12-02) صار «تاريخياً» حين تجاوزت دمشق منتصف الليل، فتغيّر سبب الرفض.
    let day900 = null;
    test("الانتقال إلى الإداري: 7 أيام ظل نظيفة من نتائج المقارن المخزّنة، لا من المستدعي", () => {
      day900 = asOwner("select ((now() + interval '1 day') at time zone 'Asia/Damascus')::date;");
      assert.match(resolve(request("'invoices','ameen','edari'")), /applied/);
      const cut = "now() + interval '1 minute'";
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /no_shadow_period/);
      sql("update accounting_provider_modes set shadow_since = now() - interval '8 days' where domain = 'invoices';");
      const ss = "(select shadow_since from accounting_provider_modes where domain = 'invoices')";
      sql(`insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, run_at) select 'invoices','ameen','edari', ${ss}, 0, now() - k * interval '1 day' from generate_series(0, 5) k;`);
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /shadow_not_clean_enough/);
      // اليوم السابع من فترة ظل سابقة لا يُحتسب، ولو وقع داخل الأيام السبعة.
      sql("insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, run_at) values ('invoices','ameen','edari', now() - interval '20 days', 0, now() - interval '6 days');");
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /shadow_not_clean_enough/, "نتيجة فترة ظل سابقة");
      assert.match(asWorker("select accounting_shadow_record_run('invoices', 0, '{}', '[]');"), /^\d+$/);
      assert.equal(asOwner("select (s.shadow_since = m.shadow_since)::text from accounting_shadow_compare_runs s join accounting_provider_modes m on m.domain = s.domain where s.domain = 'invoices' order by s.id desc limit 1;"), "true", "العامل يسجّل الفترة الحالية");
      sql(`insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, run_at) values ('invoices','ameen','edari', ${ss}, 2, now() - interval '6 days');`);
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /unexplained_diffs/);
      sql("update accounting_shadow_compare_runs set total_diffs = 0 where total_diffs > 0;");
      // مستند أمين صدر قبل التبديل بالمفتاح المحاسبي نفسه الذي سيحمله في الإداري.
      assert.match(claim("print_auto", "AMEEN-GUID-900", "token-x-0900", { key: `sale:wholesale:900:${day900}`, date: day900 }), /"emit": true/);
      finish("print_auto", "AMEEN-GUID-900", "token-x-0900", true);
      const id = request(`'invoices','edari',null, ${cut}`);
      const early = resolve(id);
      assert.match(early, /"status": "pending"/, "الشروط مستوفاة لكن الموعد لم يحن");
      assert.match(early, /cutover_not_reached/);
      assert.equal(mode("invoices"), "ameen/edari");
      ripen(id);
      const res = resolve(id);
      assert.match(res, /"status": "applied"/);
      assert.match(res, /archive.*print_auto.*print_manual.*reprint/);
      assert.equal(asOwner("select string_agg(primary_provider, ',' order by domain) from accounting_provider_modes where domain in ('invoices','print_auto','print_manual','reprint','archive');"), "edari,edari,edari,edari,edari");
    });
    test("بعد التبديل: لا إصدار للمنقول ولا التاريخي ولا ما قبل cutover، ولا مرة ثانية من المزوّد الآخر", () => {
      const cutIso = asOwner("select to_char(cutover_at at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='invoices';");
      const after = asOwner("select to_char((cutover_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='invoices';");
      const day = asOwner("select ((cutover_at + interval '1 hour') at time zone 'Asia/Damascus')::date from accounting_provider_modes where domain='invoices';");
      assert.match(claim("print_auto", "AMEEN-GUID-1", "token-y-0001"), /suppress_inactive_provider/);
      assert.match(claim("print_auto", "E-10", "token-y-0002", { provider: "edari", created: after, date: day, migrated: true }), /suppress_migrated/);
      assert.match(claim("print_auto", "E-11", "token-y-0003", { provider: "edari", created: null, date: day }), /suppress_unknown_created_at/);
      assert.match(claim("print_auto", "E-12", "token-y-0004", { provider: "edari", created: "2026-01-01T00:00:00Z", date: day }), /suppress_before_cutover/);
      assert.match(claim("print_auto", "E-13", "token-y-0005", { provider: "edari", created: after, date: "2026-06-30" }), /suppress_historical_date/);
      assert.match(claim("print_auto", "E-900", "token-y-0006", { provider: "edari", created: after, date: day900, key: `sale:wholesale:900:${day900}` }), /already_emitted_other_provider/);
      assert.match(claim("print_auto", "E-14", "token-y-0007", { provider: "edari", created: after, date: day }), /"emit": true/);
      finish("print_auto", "E-14", "token-y-0007", true, "edari");
      assert.ok(cutIso.endsWith("Z"));
    });
    test("43: الأرشيف بوقت الإنشاء (مستند جديد بتاريخ محاسبي سابق يُصدر)، الطباعة على شرط التاريخ، والتراجع يعيده", () => {
      const after = asOwner("select to_char((cutover_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='invoices';");
      const acl = () => asOwner("select proacl::text || '|' || prosecdef || '|' || pg_get_userbyid(proowner) from pg_proc where proname = 'accounting_emitter_claim';");
      const aclBefore = acl();
      assert.match(claim("archive", "E-430", "token-z-0430", { provider: "edari", created: after, date: "2026-06-30" }), /suppress_historical_date/, "قبل 43");
      sql(createdTime);
      assert.equal(acl(), aclBefore, "43 يحفظ المالك والصلاحيات وSECURITY DEFINER");
      assert.match(sqlError(createdTime) || "", /already applied/, "43 لا يُطبَّق مرتين");
      assert.match(claim("archive", "E-431", "token-z-0431", { provider: "edari", created: after, date: "2026-06-30" }), /"emit": true/, "جديد بتاريخ سابق ⇒ يُصدر");
      finish("archive", "E-431", "token-z-0431", true, "edari");
      assert.match(claim("archive", "E-431", "token-z-0432", { provider: "edari", created: after, date: "2026-06-30" }), /already_emitted/, "لا مرة ثانية");
      assert.match(claim("archive", "E-433", "token-z-0433", { provider: "edari", created: "2026-01-01T00:00:00Z", date: "2026-06-30" }), /suppress_before_cutover/, "الأرشيف القديم لا يُعاد");
      assert.match(claim("archive", "E-434", "token-z-0434", { provider: "edari", created: after, date: "2026-06-30", migrated: true }), /suppress_migrated/);
      assert.match(claim("print_auto", "E-435", "token-z-0435", { provider: "edari", created: after, date: "2026-06-30" }), /suppress_historical_date/, "الطباعة بلا تغيير");
      sql(createdTimeRollback);
      assert.equal(acl(), aclBefore);
      assert.match(claim("archive", "E-436", "token-z-0436", { provider: "edari", created: after, date: "2026-06-30" }), /suppress_historical_date/, "بعد التراجع");
      assert.match(sqlError(createdTimeRollback) || "", /not found exactly once/);
    });
    test("تعديل الظل وحده لا يغيّر موعد التحويل الأصلي", () => {
      const before = asOwner("select cutover_at || '|' || approved_at from accounting_provider_modes where domain='invoices';");
      assert.match(asOwnerErr("select accounting_provider_request_switch('invoices','edari','ameen', now() + interval '3 days');") || "", /cutover_immutable/);
      assert.match(asOwnerErr("select accounting_provider_request_switch('stock','ameen',null, now() + interval '3 days');") || "", /cutover_only_for_edari/);
      assert.match(resolve(request("'invoices','edari','ameen'")), /applied/);
      assert.equal(mode("invoices"), "edari/ameen");
      assert.equal(asOwner("select cutover_at || '|' || approved_at from accounting_provider_modes where domain='invoices';"), before);
      // طلب قديم بموعد مختلف (أُدخل قبل التحقق) لا يمرّ عند الحسم.
      const id = request("'invoices','edari'");
      sql(`update accounting_provider_switch_requests set cutover_at = now() + interval '9 days' where id = ${id};`);
      assert.match(resolve(id), /cutover_immutable/);
      assert.match(resolve(request("'invoices','edari'")), /applied/);
      assert.equal(asOwner("select cutover_at || '|' || approved_at from accounting_provider_modes where domain='invoices';"), before);
    });
    test("إيقاف الإداري طارئاً بحسم عادي: بلا دليل عودة ولا انتظار الجاري، ولا أثر جديد بعده", () => {
      // تيليغرام ينتقل إلى الإداري (يتبع فترة الفواتير)، ثم يُوقف بحسم عادي ومطالبة جارية قائمة.
      const t = request("'telegram','edari',null, now() + interval '1 minute'");
      assert.match(resolve(t), /cutover_not_reached/);
      ripen(t);
      assert.match(resolve(t), /applied/);
      const tCut = asOwner("select cutover_at from accounting_provider_modes where domain='telegram';");
      const after = asOwner("select to_char((cutover_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='telegram';");
      const day = asOwner("select ((cutover_at + interval '1 hour') at time zone 'Asia/Damascus')::date from accounting_provider_modes where domain='telegram';");
      assert.match(claim("telegram", "E-T1", "token-tg-0001", { provider: "edari", created: after, date: day }), /"emit": true/);
      assert.match(beginEffect("telegram", "E-T1", "token-tg-0001", "edari"), /"go": true/, "أثر بدأ قبل الإطفاء");
      assert.match(claim("telegram", "E-T3", "token-tg-0003", { provider: "edari", created: after, date: day }), /"emit": true/);
      assert.match(resolve(request("'telegram','off'")), /"status": "applied"/);
      assert.equal(asOwner("select primary_provider || '/' || off_from_provider || '/' || (cutover_at = '" + tCut + "')::text from accounting_provider_modes where domain='telegram';"), "off/edari/true");
      assert.equal(finishRaw("telegram", "E-T1", "token-tg-0001", true, "edari"), "confirmed", "ما بدأ قبل الإطفاء يُغلق بتأكيده");
      assert.match(beginEffect("telegram", "E-T3", "token-tg-0003", "edari"), /"go": false, "reason": "emitter_off"/, "ما لم يبدأ لا يبدأ بعد الإطفاء");
      assert.equal(asOwner("select count(*) from accounting_emitter_ledger where doc_id = 'e-t3';"), "0", "ويُحرَّر بلا أثر");
      assert.match(claim("telegram", "E-T2", "token-tg-0002", { provider: "edari", created: after, date: day }), /emitter_off/);
    });
    test("الإيقاف الطارئ بقرار المالك: صلاحيات وسبب إلزامي", () => {
      assert.match(asWorkerErr("select accounting_provider_emergency_off('invoices','الإداري يعطي أرقاماً خاطئة الآن');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_provider_emergency_off('invoices','قصير');") || "", /reason_required/);
      assert.match(asOwner("select accounting_provider_emergency_off('site','الإداري يعطي أرقاماً خاطئة الآن');"), /not_on_edari/);
    });

    // تزامن حقيقي: الإيقاف الطارئ وحسم طلب على المجال نفسه معاً، مع أثر بدأ وآخر لم يبدأ.
    // جلسة ثالثة تمسك الأوضاع، فيصطف الإيقاف أولاً ثم الحسم. بالترتيب القديم (الطلب قبل الأوضاع)
    // يمسك الحسم الطلب وينتظر الأوضاع، ويمسك الإيقاف الأوضاع وينتظر الطلب ⇒ deadlock.
    const eAfter = asOwner("select to_char((cutover_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='invoices';");
    const eDay = asOwner("select ((cutover_at + interval '1 hour') at time zone 'Asia/Damascus')::date from accounting_provider_modes where domain='invoices';");
    claim("print_auto", "E-20", "token-em-0020", { provider: "edari", created: eAfter, date: eDay });
    beginEffect("print_auto", "E-20", "token-em-0020", "edari");
    claim("archive", "E-21", "token-em-0021", { provider: "edari", created: eAfter, date: eDay });
    const pend = request("'invoices','edari','ameen'");
    const modesHold = path.join(work, "modes-hold.sql");
    writeFileSync(modesHold, "begin; select 1 from accounting_provider_modes order by domain for update; select pg_sleep(1.5); commit;");
    const emFile = path.join(work, "emergency.sql");
    writeFileSync(emFile, `\\o /dev/null\n${OWNER}\n\\o\nselect accounting_provider_emergency_off('invoices','الإداري يعطي أرقاماً خاطئة الآن');`);
    const rsFile = path.join(work, "resolve-concurrent.sql");
    writeFileSync(rsFile, `\\o /dev/null\n${WORKER}\n\\o\nselect accounting_provider_resolve_switch(${pend});`);
    const holdP = bg(modesHold);
    await sleep(400);
    const emP = bg(emFile);
    await sleep(400);
    const rsP = bg(rsFile);
    const [, emOut, rsOut] = await Promise.all([holdP, emP, rsP]);
    test("الإيقاف الطارئ مع حسم متزامن: لا deadlock، الإيقاف يسبق ويلغي الطلب، ولا أثر جديد", () => {
      assert.match(emOut.out, /"status": "off"/, emOut.err);
      assert.doesNotMatch(emOut.err + rsOut.err, /deadlock/i);
      assert.match(rsOut.err, /request_not_pending/, "الحسم يرى الطلب ملغى بعد انتظار الأقفال");
      assert.equal(asOwner("select string_agg(domain || '=' || primary_provider || '/' || coalesce(off_from_provider, '-'), ',' order by domain) from accounting_provider_modes where domain in ('invoices','print_auto','print_manual','reprint','archive');"),
        "archive=off/edari,invoices=off/edari,print_auto=off/edari,print_manual=off/edari,reprint=off/edari");
      assert.equal(asOwner(`select status from accounting_provider_switch_requests where id = ${pend};`), "cancelled");
      assert.equal(asOwner("select count(*) from accounting_provider_modes_audit where note like 'emergency_off:%';"), "5");
      assert.equal(finishRaw("print_auto", "E-20", "token-em-0020", true, "edari"), "confirmed", "طباعة بدأت قبل الإيقاف تُغلق");
      assert.match(beginEffect("archive", "E-21", "token-em-0021", "edari"), /emitter_off/, "أرشفة لم تبدأ لا تبدأ");
      assert.match(claim("print_auto", "E-22", "token-em-0022", { provider: "edari", created: eAfter, date: eDay }), /emitter_off/);
      assert.match(asWorker("select accounting_reprint_authorize('edari','invoice','E-20','reprint-em-0001','" + eDay + "','" + eAfter + "',false);"), /emitter_off/);
    });
    test("العودة إلى الأمين بعد الإداري (أو بعد إطفائه): دليل لفترة التحويل الحالية وآخر حركة، ومزامنة بعده", () => {
      assert.match(resolve(request("'invoices','ameen'")), /rollback_evidence_missing/, "الإطفاء الطارئ ليس عودة محاسبية");
      assert.match(asWorkerErr("select accounting_provider_record_rollback_check('invoices', 10, 0, now(), null);") || "", /edari_last_txn_required_within_period/);
      assert.match(asWorkerErr("select accounting_provider_record_rollback_check('invoices', 10, 0, now(), now() - interval '30 days');") || "", /edari_last_txn_required_within_period/);
      asWorker("select accounting_provider_record_rollback_check('invoices', 10, 2, now(), now() - interval '1 minute');");
      assert.match(resolve(request("'invoices','ameen'")), /edari_ops_missing_in_ameen/);
      asWorker("select accounting_provider_record_rollback_check('invoices', 10, 0, now() - interval '5 minutes', now());");
      assert.match(resolve(request("'invoices','ameen'")), /ameen_older_than_edari/);
      asWorker("select accounting_provider_record_rollback_check('invoices', 10, 0, now(), now() - interval '1 minute');");
      sql("update accounting_rollback_checks set checked_at = now() - interval '2 hours';");
      assert.match(resolve(request("'invoices','ameen'")), /rollback_evidence_stale/);
      asWorker("select accounting_provider_record_rollback_check('invoices', 10, 0, now(), now() - interval '1 minute');");
      sql("update accounting_rollback_checks set period_cutover_at = period_cutover_at - interval '1 day' where id = (select max(id) from accounting_rollback_checks);");
      assert.match(resolve(request("'invoices','ameen'")), /rollback_evidence_other_period/);
      asWorker("select accounting_provider_record_rollback_check('invoices', 10, 0, now(), now() - interval '1 minute');");
      assert.match(resolve(request("'invoices','ameen'")), /edari_not_synced_after_check/);
      asWorker("select accounting_provider_report_status('invoices','edari','ok', now(), now());");
      assert.match(resolve(request("'invoices','ameen'")), /edari_moved_after_check/, "حركة في الإداري بعد الفحص");
      // دليل مزامنة صارم: T آخر حركة فعلية في الإداري، ويُبلَّغ بها بعد الفحص.
      const T = "'" + sql("select to_char((now() - interval '1 minute') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"');") + "'";
      assert.match(asWorkerErr(`select accounting_provider_record_rollback_check('invoices', 11, 0, null, ${T});`) || "", /ameen_last_txn_required/);
      assert.match(asWorkerErr(`select accounting_provider_record_rollback_check('invoices', 11, 0, now(), now() + interval '1 hour');`) || "", /txn_time_in_future/);
      assert.match(asWorkerErr("select accounting_provider_report_status('invoices','edari','ok', now() + interval '1 hour', now());") || "", /status_time_in_future/);
      const check = () => asWorker(`select accounting_provider_record_rollback_check('invoices', 11, 0, now(), ${T});`);
      const st = (prov, conn, txn, err = "null") => asWorker(`select accounting_provider_report_status('invoices','${prov}','${conn}', now(), ${txn}, ${err});`);
      const back = () => resolve(request("'invoices','ameen'"));
      check();
      st("edari", "error", T);
      assert.match(back(), /edari_connection_not_ok/);
      st("edari", "ok", `${T}::timestamptz - interval '1 hour'`);
      assert.match(back(), /edari_txn_regressed/, "آخر حركة أقدم من الفحص");
      sql("update accounting_provider_status set last_source_txn_at = null where domain = 'invoices' and provider = 'edari';");
      assert.match(back(), /edari_last_txn_unknown/);
      st("edari", "ok", T, "'timeout after check'");
      assert.match(back(), /edari_error_after_check/);
      check();
      st("edari", "ok", T);
      sql("update accounting_provider_status set last_sync_at = now() - interval '20 minutes', last_error_at = null where domain = 'invoices' and provider = 'edari'; update accounting_rollback_checks set checked_at = now() - interval '30 minutes' where domain = 'invoices';");
      assert.match(back(), /edari_sync_stale/);
      check();
      st("edari", "ok", T);
      sql("delete from accounting_provider_status where domain = 'invoices' and provider = 'ameen';");
      assert.match(back(), /ameen_not_synced_after_check/);
      st("ameen", "error", "now()");
      assert.match(back(), /ameen_connection_not_ok/);
      st("ameen", "ok", `${T}::timestamptz - interval '1 day'`);
      assert.match(back(), /ameen_txn_regressed/);
      st("ameen", "ok", "now()");
      const ok = back();
      assert.match(ok, /"status": "applied"/, ok);
      assert.equal(asOwner("select coalesce(cutover_at::text, '-') || '/' || coalesce(off_from_provider, '-') from accounting_provider_modes where domain='invoices';"), "-/-", "العودة تغلق فترة التحويل");
      // المُصدِرات المطفأة تعود بطلباتها، وتيليغرام مستقل.
      for (const d of ["print_auto", "print_manual", "reprint", "archive", "telegram"]) assert.match(resolve(request(`'${d}','ameen'`)), /applied/, d);
      assert.equal(asOwner("select count(*) from accounting_provider_modes where primary_provider = 'ameen' and shadow_provider is null and off_from_provider is null and cutover_at is null;"), "13");
    });
    sql("update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");

    test("حالة المزوّد تُحدَّث دون مسح القيم السابقة، ونتائج المقارن مرفوضة لمجال بلا ظل", () => {
      asWorker("select accounting_provider_report_status('stock','ameen','ok', now(), '2026-12-01T10:00:00Z');");
      asWorker("select accounting_provider_report_status('stock','ameen','error', null, null, 'timeout');");
      assert.equal(asOwner("select connection || '|' || (last_source_txn_at is not null)::text || '|' || last_error from accounting_provider_status where domain='stock' and provider='ameen';"), "error|true|timeout");
      assert.match(asWorkerErr("select accounting_shadow_record_run('stock', 0, '{}', '[]');") || "", /domain_has_no_shadow/);
    });
    test("حماية إعدادات الاتصال: رسالة الخطأ تُطمس، والإثبات يرفض بيانات الدخول", () => {
      asWorker("select accounting_provider_report_status('invoices','ameen','error', null, null, 'Login failed: Server=OZK;User Id=tobacco_sync_reader;Password=S3cr3t!x;Database=AmnDb002');");
      const err = asOwner("select last_error from accounting_provider_status where domain='invoices' and provider='ameen';");
      assert.ok(!err.includes("S3cr3t") && !err.includes("tobacco_sync_reader"), err);
      assert.match(err, /Password=\*\*\*/);
      assert.match(err, /Server=OZK/, "بقية الرسالة تبقى مفيدة للتشخيص");
      assert.match(sqlError("update accounting_provider_edari_access set read_method = 'odbc', read_evidence = 'pwd=abc';") || "", /violates check constraint/);
      assert.match(sqlError("insert into accounting_write_lease_breaks (domain, holder, token, fence, expired_at, evidence, broken_by_email) values ('prices_write','ameen','tttttttt',1,now(),'connection password=hunter2 used to verify','x');") || "", /violates check constraint/);
    });
    test("الإصدار مسجَّل مرة واحدة داخل المعاملة نفسها", () => {
      assert.equal(sql("select string_agg(version || ':' || name, ',') from supabase_migrations.schema_migrations;"), "20261201180000:accounting_provider_control");
    });
    const relLeak = (role) => sql(`select coalesce(string_agg(x, ','), '') from (
        select c.relname x from pg_class c where c.relnamespace = 'public'::regnamespace and c.relname like 'accounting\\_%'
          and c.relkind in ('r','S') and (has_table_privilege('${role}', c.oid, 'select,insert,update,delete,truncate,references,trigger')
            or case when c.relkind = 'S' then has_sequence_privilege('${role}', c.oid, 'usage,select,update') else false end)
        union all select p.proname from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'accounting\\_%'
          and has_function_privilege('${role}', p.oid, 'execute')) q;`);
    test("رغم صلاحيات Supabase الافتراضية: anon وservice_role بلا أي صلاحية على جدول أو تسلسل أو دالة", () => {
      assert.equal(relLeak("anon"), "");
      assert.equal(relLeak("service_role"), "");
    });
    test("authenticated: قراءة فقط (والسياسة تحصرها بالمالك)، بلا تسلسلات ولا دوال داخلية", () => {
      assert.equal(sql(`select coalesce(string_agg(relname, ','), '') from pg_class where relnamespace = 'public'::regnamespace and relname like 'accounting\\_%'
        and relkind = 'r' and has_table_privilege('authenticated', oid, 'insert,update,delete,truncate,references,trigger');`), "");
      assert.equal(sql(`select count(*) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'S' and relname like 'accounting\\_%'
        and case when relkind = 'S' then has_sequence_privilege('authenticated', oid, 'usage,select,update') else false end;`), "0");
      assert.equal(sql(`select string_agg(p.proname, ',' order by p.proname) from pg_proc p where p.pronamespace = 'public'::regnamespace and p.proname like 'accounting\\_%'
        and not has_function_privilege('authenticated', p.oid, 'execute');`), "accounting_provider_assert_owner,accounting_provider_assert_worker,accounting_provider_modes_validate");
      const tables = sql("select string_agg(relname, ' ') from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname like 'accounting\\_%';").split(" ");
      assert.equal(tables.length, 15);
      for (const t of tables) {
        assert.equal(sql(`\\o /dev/null\n${STAFF}\n\\o\nselect count(*) from ${t};`), "0", `${t} مقروء لغير المالك`);
        assert.match(asStaffErr(`insert into ${t} default values;`) || "", /permission denied/, `${t} قابل للكتابة`);
      }
    });

    test("التراجع يرفض مع مستهلكين مسجّلين أو عمليات معلّقة أو نشاط حديث، ولا يحذف شيئاً", () => {
      assert.match(sqlError(rollback) || "", /workers still registered/);
      sql("delete from accounting_provider_workers;");
      sql("insert into accounting_write_leases values ('prices_write','ameen','token-rb-0001', 999, now(), now(), now() + interval '5 minutes');");
      assert.match(sqlError(rollback) || "", /write lease is held/);
      sql("delete from accounting_write_leases;");
      sql("insert into accounting_emitter_ledger (emitter, provider, doc_type, doc_id, doc_key, doc_date, claim_token, stale_after) values ('archive','ameen','invoice','rb-1','rb-1','2026-12-01','token-rb-0002', now());");
      assert.match(sqlError(rollback) || "", /unconfirmed emitter claims/);
      sql("update accounting_emitter_ledger set confirmed_at = now() where doc_id = 'rb-1';");
      assert.match(sqlError(rollback) || "", /activity within the last 15 minutes/);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace and relkind = 'r';"), "15");
    });
    // كل السجلات «قديمة» (المستهلكون متوقفون منذ ساعة).
    const ageAll = () => sql(`update accounting_provider_status set updated_at = now() - interval '1 hour';
           update accounting_emitter_ledger set claimed_at = now() - interval '1 hour', confirmed_at = now() - interval '1 hour', effect_started_at = least(effect_started_at, now() - interval '1 hour');
           update accounting_write_lease_grants set granted_at = now() - interval '1 hour', ended_at = least(ended_at, now() - interval '1 hour');
           update accounting_reprint_requests set authorized_at = now() - interval '1 hour';
           update accounting_write_batches set started_at = now() - interval '1 hour', finished_at = now() - interval '1 hour', reconciled_at = now() - interval '1 hour';
           update accounting_shadow_compare_runs set run_at = now() - interval '1 hour';
           update accounting_rollback_checks set checked_at = now() - interval '1 hour';
           update accounting_provider_switch_requests set requested_at = now() - interval '1 hour', decided_at = now() - interval '1 hour';
           update accounting_provider_modes set updated_at = now() - interval '1 hour';
           update accounting_provider_modes_audit set changed_at = now() - interval '1 hour';
           update accounting_write_lease_breaks set broken_at = now() - interval '1 hour';
           update accounting_emitter_reconciliations set decided_at = now() - interval '1 hour';`);
    // تزامن حقيقي: كتابة جارية (لم تُثبَّت بعد) لحظة بدء التراجع. بلا قفل حصري يجتاز التراجع
    // فحوصه بلقطة قديمة ثم يؤرشف ويحذف؛ مع القفل ينتظرها ثم يراها فيرفض بلا أي حذف.
    ageAll();
    const holderFile = path.join(work, "holder.sql");
    writeFileSync(holderFile, "begin; update accounting_provider_status set updated_at = now() where domain = 'stock'; select pg_sleep(2); commit;");
    const holder = new Promise((resolveHolder) => { spawn(bin("psql"), psqlArgs(holderFile), { env }).on("close", resolveHolder); });
    await new Promise((r) => setTimeout(r, 600));
    const concurrentErr = sqlError(rollback);
    await holder;
    test("التراجع يقفل الجداول قبل الفحص: كتابة متزامنة تُنتظر ثم تُرى، فلا أرشفة ناقصة ولا حذف", () => {
      assert.match(concurrentErr || "", /activity within the last 15 minutes/);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace and relkind = 'r';"), "15");
      assert.equal(sql("select count(*) from pg_namespace where nspname = 'accounting_provider_archive';"), "0", "لا أرشيف من محاولة فاشلة");
    });
    test("التراجع بعد التوقف: يحفظ كل السجلات في مخطط مغلق ثم يحذف، وإعادة التطبيق نظيفة", () => {
      const ledgerRows = sql("select count(*) from accounting_emitter_ledger;");
      const auditRows = sql("select count(*) from accounting_provider_modes_audit;");
      ageAll();
      sql(rollback);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace;"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname like 'accounting\\_%';"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations;"), "0", "التراجع يحذف التسجيل");
      assert.equal(sql("select count(*) from accounting_provider_archive.snapshots;"), "15");
      assert.equal(sql("select row_count from accounting_provider_archive.snapshots where table_name = 'accounting_emitter_ledger';"), ledgerRows);
      assert.equal(sql("select row_count from accounting_provider_archive.snapshots where table_name = 'accounting_provider_modes_audit';"), auditRows);
      for (const role of ["anon", "authenticated", "service_role"]) {
        assert.equal(sql(`select has_schema_privilege('${role}', 'accounting_provider_archive', 'usage')::text || has_table_privilege('${role}', 'accounting_provider_archive.snapshots', 'select')::text;`), "falsefalse", role);
      }
      // إصدار مسجَّل بلا جداول (تطبيق جزئي مزعوم) ⇒ الحارس يرفض ولا يُنشئ شيئاً.
      sql("insert into supabase_migrations.schema_migrations values ('20261201180000', '{}', 'accounting_provider_control');");
      assert.match(sqlError(migration) || "", /already registered/);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace;"), "0");
      sql("delete from supabase_migrations.schema_migrations;");
      sql(migration);
      assert.equal(sql("select count(*) from accounting_provider_modes;"), "13");
      assert.equal(sql("select count(*) from accounting_provider_archive.snapshots;"), "15", "السجلات المحفوظة تبقى بعد إعادة التطبيق");
    });
    test("لصق ملفي التطبيق والتراجع معاً في تشغيل واحد يفشل بأي ترتيب، ولا يُنفَّذ الثاني", () => {
      // التطبيق ثم التراجع في الجلسة نفسها: التطبيق تمّ، والتراجع يرفض قبل أي قفل أو حذف.
      sql(rollback);
      assert.match(sqlError(migration + "\n" + rollback) || "", /apply file ran in this same session/);
      assert.equal(sql("select count(*) from accounting_provider_modes;"), "13", "التطبيق باقٍ");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations;"), "1");
      // التراجع ثم التطبيق في الجلسة نفسها: التراجع تمّ، والتطبيق يرفض في حارسه.
      assert.match(sqlError(rollback + "\n" + migration) || "", /rollback ran in this same session/);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace;"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations;"), "0");
      // كلٌّ وحده في تشغيل جديد يعمل.
      sql(migration);
      assert.equal(sql("select count(*) from accounting_provider_modes;"), "13");
    });

    // ── الهجرة 33: عزل العامل بفحص ما قبل الطلب (PostgREST يستدعيه بدور الطلب وGUCs الطلب) ──
    sql("create role authenticator noinherit; grant anon, authenticated, service_role to authenticator;");
    sql(isolation);
    const req = (who, method, pathName) => sqlError(`\\o /dev/null\n${who}\nselect set_config('request.method', '${method}', false), set_config('request.path', '${pathName}', false);\n\\o\nselect public.accounting_worker_request_guard();`);
    test("الهجرة 33: العامل لا يصل إلا إلى دوال عمله، وكل حساب آخر يمرّ كما هو", () => {
      assert.equal(req(WORKER, "POST", "/rpc/accounting_emitter_claim"), null);
      assert.equal(req(WORKER, "POST", "/rpc/accounting_reprint_authorize"), null);
      for (const [m, p] of [["GET", "/v_profit_loss"], ["GET", "/approved_price_items"], ["PATCH", "/customer_requests"], ["POST", "/rpc/is_owner"],
        ["POST", "/rpc/accounting_provider_request_switch"], ["POST", "/rpc/accounting_emitter_reconcile"], ["GET", "/rpc/accounting_emitter_claim"], ["POST", "/rpc/accounting_emitter_claim/x"]]) {
        assert.match(req(WORKER, m, p) || "", /accounting_worker_not_allowed/, `${m} ${p}`);
      }
      for (const who of [OWNER, STAFF, "set role anon;", "set role service_role;"]) {
        assert.equal(req(who, "GET", "/v_profit_loss"), null, "الحسابات القائمة لا تتأثر");
      }
      assert.equal(sqlError("set role authenticated; select set_config('request.jwt.claims', 'not json', false); select public.accounting_worker_request_guard();"), null, "مطالبات تالفة لا تكسر أي طلب");
      assert.match(sql("select array_to_string(setconfig, ',') from pg_db_role_setting where setrole = 'authenticator'::regrole;"), /pgrst\.db_pre_request=public\.accounting_worker_request_guard/);
      assert.match(sqlError(isolation) || "", /already applied/);
      assert.match(sqlError(isolation + "\n" + isolationRollback) || "", /already applied/);
    });
    test("تراجع الهجرة 33: يرفض في جلسة التطبيق ومع عامل مسجّل، ثم يزيل الإعداد والدالة وحدهما", () => {
      sql(`insert into accounting_provider_workers (user_id, label, added_by) values ('${WORKER_UID}', 'w', 'check');`);
      assert.match(sqlError(isolationRollback) || "", /workers still registered/);
      sql("delete from accounting_provider_workers;");
      sql(isolationRollback);
      assert.equal(sql("select count(*) from pg_db_role_setting where setrole = 'authenticator'::regrole;"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_worker_request_guard';"), "0");
      assert.equal(sql("select count(*) from accounting_provider_modes;"), "13", "الهجرة 32 باقية");
      // لصق الملفين معاً بأي ترتيب: الأول ينجح والثاني يرفض في حارسه.
      assert.match(sqlError(isolation + "\n" + isolationRollback) || "", /apply file ran in this same session/);
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_worker_request_guard';"), "1");
      assert.match(sqlError(isolationRollback + "\n" + isolation) || "", /rollback ran in this same session/);
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_worker_request_guard';"), "0");
    });

    // ── الهجرة 34: تسجيل الحساب الوحيد بدور accounting_worker، بلا هوية مكتوبة في الملف ──
    sql(`create table auth.users (id uuid primary key, email text, raw_app_meta_data jsonb, email_confirmed_at timestamptz,
           banned_until timestamptz, deleted_at timestamptz, is_anonymous boolean not null default false, is_sso_user boolean not null default false);
         insert into auth.users (id, email, raw_app_meta_data, email_confirmed_at) values
           ('${OWNER_UID}', 'owner@test.invalid', '{"role":"owner"}', now()),
           ('00000000-0000-0000-0000-00000000000b', 'staff@test.invalid', '{"role":"staff"}', now());`);
    const addWorkerUser = () => sql(`insert into auth.users (id, email, raw_app_meta_data, email_confirmed_at)
      values ('${WORKER_UID}', 'worker@test.invalid', '{"role":"Accounting_Worker"}', now());`);
    test("الهجرة 34: ترفض بلا عزل 33 فعّال، وبلا عامل واحد سليم بالضبط، ولا تكتب شيئاً", () => {
      addWorkerUser();
      assert.match(sqlError(registerWorker) || "", /migration 33 \(worker isolation\) is not active/);
      sql(isolation);
      sql(`delete from auth.users where id = '${WORKER_UID}';`);
      assert.match(sqlError(registerWorker) || "", /exactly one accounting_worker account, found 0/);
      addWorkerUser();
      sql(`insert into auth.users (id, email, raw_app_meta_data, email_confirmed_at) values ('00000000-0000-0000-0000-00000000000d', 'w2@test.invalid', '{"role":"accounting_worker"}', now());`);
      assert.match(sqlError(registerWorker) || "", /found 2/);
      sql("delete from auth.users where id = '00000000-0000-0000-0000-00000000000d';");
      for (const [set, why] of [["email_confirmed_at = null", /not confirmed/], ["banned_until = now() + interval '1 day'", /banned/],
        ["deleted_at = now()", /deleted/], ["is_anonymous = true", /regular password account/], ["is_sso_user = true", /regular password account/]]) {
        sql(`update auth.users set ${set} where id = '${WORKER_UID}';`);
        assert.match(sqlError(registerWorker) || "", why, set);
        sql(`update auth.users set email_confirmed_at = now(), banned_until = null, deleted_at = null, is_anonymous = false, is_sso_user = false where id = '${WORKER_UID}';`);
      }
      sql(`insert into accounting_provider_workers (user_id, label, added_by) values ('${OWNER_UID}', 'x', 'manual');`);
      assert.match(sqlError(registerWorker) || "", /a worker is already registered/);
      sql("delete from accounting_provider_workers;");
      assert.equal(sql("select count(*) from accounting_provider_workers;"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261201200000';"), "0");
    });
    test("الهجرة 34: تسجّل العامل وحده، فيصل إلى دوال عمله؛ والتراجع يعيده إلى not_a_worker", () => {
      assert.match(asWorkerErr("select accounting_provider_report_status('stock','ameen','ok', now(), now());") || "", /not_a_worker/);
      assert.equal(sql(registerWorker), `${WORKER_UID}|1`);
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261201200000';"), "1");
      assert.equal(sqlError(`\\o /dev/null\n${WORKER}\n\\o\nselect accounting_provider_report_status('stock','ameen','ok', now(), now());`), null, "العامل المسجّل يبلّغ");
      assert.match(asOwnerErr("select accounting_provider_report_status('stock','ameen','ok', now(), now());") || "", /not_a_worker/, "المالك لا يصير عاملاً");
      assert.equal(asOwner("select primary_provider from accounting_provider_modes where domain = 'stock';"), "ameen", "لا تغيير بالأوضاع");
      assert.match(sqlError(registerWorker) || "", /already registered/);
      assert.match(sqlError(registerWorker + "\n" + registerWorkerRollback) || "", /already registered/);
      // التراجع: يرفض في جلسة التطبيق، وحده يلغي التسجيل والإصدار فقط.
      sql("delete from accounting_provider_status;");
      assert.equal(sql(registerWorkerRollback), "0");
      assert.match(asWorkerErr("select accounting_provider_report_status('stock','ameen','ok', now(), now());") || "", /not_a_worker/);
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_worker_request_guard';"), "1", "العزل باقٍ");
      assert.equal(sql("select count(*) from auth.users;"), "3", "الحساب نفسه باقٍ");
      assert.match(sqlError(registerWorkerRollback) || "", /migration 34 is not applied/);
      assert.match(sqlError(registerWorker + "\n" + registerWorkerRollback) || "", /apply file ran in this same session/);
      assert.equal(sql("select count(*) from accounting_provider_workers;"), "1", "التطبيق باقٍ");
      assert.match(sqlError(registerWorkerRollback + "\n" + registerWorker) || "", /rollback ran in this same session/);
      assert.equal(sql("select count(*) from accounting_provider_workers;"), "0");
    });

    // ── الهجرة 35: هدف كتابة الأسعار + قفل دورة كاتب الأمين (منع الكتابة المتزامنة على الأمين والإداري) ──
    const v35 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261202130000';");
    const f35 = () => sql("select count(*) from pg_proc where proname in ('accounting_prices_write_target','accounting_prices_ameen_lease_acquire','accounting_prices_ameen_lease_release');");
    const acq = (tok, ttl = 900) => JSON.parse(asOwner(`select accounting_prices_ameen_lease_acquire('${tok}', ${ttl});`));
    const relA = (tok) => asOwner(`select accounting_prices_ameen_lease_release('${tok}');`);
    test("الهجرة 35: الهدف للمالك وحده، والقفل يمنع دورتين متزامنتين ويُحرَّر بالرمز نفسه", () => {
      sql("delete from accounting_write_leases; delete from accounting_provider_status;");
      sql(pricesTarget);
      assert.equal(v35(), "1");
      assert.equal(f35(), "3");
      assert.match(sqlError(pricesTarget) || "", /function already exists/, "إعادة التطبيق يرفضها الحارس");
      assert.equal(asOwner("select accounting_prices_write_target();"), "ameen");
      for (const err of [asWorkerErr, asStaffErr]) assert.match(err("select accounting_prices_write_target();") || "", /not_allowed/);
      assert.match(asAnonErr("select accounting_prices_write_target();") || "", /permission denied/);
      assert.match(asWorkerErr("select accounting_prices_ameen_lease_acquire('token-worker-1');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_prices_ameen_lease_acquire('short');") || "", /token_required/);
      assert.match(asOwnerErr("select accounting_prices_ameen_lease_acquire('token-ttl-001', 30);") || "", /invalid_ttl/);
      assert.equal(acq("token-ameen-001").granted, true);
      assert.equal(acq("token-ameen-002").reason, "held_by_other_run", "دورة ثانية لا تبدأ والأولى قائمة");
      assert.equal(relA("token-ameen-999"), "f", "رمز آخر لا يحرر");
      assert.equal(relA("token-ameen-001"), "t");
      assert.equal(sql("select end_reason from accounting_write_lease_grants where token = 'token-ameen-001';"), "released");
      assert.equal(acq("token-ameen-001").reason, "token_reused");
      // قفل أمين منتهٍ من دورة تعطلت: يحلّ محله الحجز التالي ويُغلق كمكسور.
      assert.equal(acq("token-ameen-003").granted, true);
      sql("update accounting_write_leases set expires_at = now() - interval '1 minute' where token = 'token-ameen-003';");
      assert.equal(acq("token-ameen-004").granted, true);
      assert.equal(sql("select end_reason from accounting_write_lease_grants where token = 'token-ameen-003';"), "broken");
      assert.equal(relA("token-ameen-004"), "t");
      assert.equal(asOwner("select primary_provider from accounting_provider_modes where domain = 'prices_write';"), "ameen", "لا تغيير بالأوضاع");
    });
    test("الهجرة 35: قفل الإداري لا يُمسّ، وحين لا يكون الأمين الهدف يرفض الحجز ويعيد الهدف", () => {
      sql("insert into accounting_write_leases (domain, holder, token, fence, acquired_at, renewed_at, expires_at) values ('prices_write', 'edari', 'token-edari-01', nextval('accounting_write_fence_seq'), now(), now(), now() - interval '1 minute');");
      assert.equal(acq("token-ameen-005").reason, "held_by_other", "قفل إداري منتهٍ لا يحلّ محله الأمين");
      assert.equal(sql("select holder from accounting_write_leases where domain = 'prices_write';"), "edari");
      sql("delete from accounting_write_leases;");
      // الإطفاء (off) هو الحالة غير الأمين الوحيدة الممكنة بلا تحقق من الإداري؛ المسار نفسه لأي هدف غير الأمين.
      sql("update accounting_provider_modes set primary_provider = 'off', off_from_provider = 'ameen' where domain = 'prices_write';");
      assert.equal(asOwner("select accounting_prices_write_target();"), "off");
      const r = acq("token-ameen-006");
      assert.equal(r.granted, false);
      assert.equal(r.reason, "not_active_target");
      assert.equal(r.target, "off");
      sql("update accounting_provider_modes set primary_provider = 'ameen', off_from_provider = null where domain = 'prices_write';");
    });
    test("الهجرة 35: التراجع يرفض أثناء دورة أمين قائمة وفي جلسة التطبيق، ووحده يحذف الدوال الثلاث والإصدار فقط", () => {
      sql("update accounting_provider_modes set primary_provider = 'off', off_from_provider = 'ameen' where domain = 'prices_write';");
      assert.match(sqlError(pricesTargetRollback) || "", /prices_write target is off \(must be ameen\)/, "لا تراجع والأمين ليس الهدف");
      assert.equal(f35(), "3");
      assert.equal(v35(), "1");
      sql("update accounting_provider_modes set primary_provider = 'ameen', off_from_provider = null where domain = 'prices_write';");
      assert.equal(acq("token-ameen-007").granted, true);
      assert.match(sqlError(pricesTargetRollback) || "", /lease row exists/, "قفل ساري: لا تراجع");
      assert.equal(f35(), "3");
      sql("update accounting_write_leases set expires_at = now() - interval '1 minute' where token = 'token-ameen-007';");
      assert.match(sqlError(pricesTargetRollback) || "", /lease row exists/, "قفل منتهٍ: لا يُحذف بلا دليل");
      assert.equal(sql("select count(*) from accounting_write_leases;"), "1");
      assert.equal(asOwner("select accounting_provider_break_write_lease('prices_write','token-ameen-007','دورة الأسعار متوقفة والمهمة معطّلة مؤقتاً للتراجع');"), "broken");
      assert.match(sqlError(pricesTargetRollback) || "", /granted the lease in the last 10 minutes/, "منح حديث: المهمة لم تتوقف بعد");
      assert.equal(f35(), "3");
      sql("update accounting_write_lease_grants set granted_at = now() - interval '11 minutes' where holder = 'ameen' and domain = 'prices_write';");
      sql(pricesTargetRollback);
      assert.equal(f35(), "0");
      assert.equal(v35(), "0");
      assert.equal(sql("select count(*) from accounting_write_leases;"), "0", "قفل الأمين المتروك أُغلق");
      assert.equal(sql("select end_reason from accounting_write_lease_grants where token = 'token-ameen-007';"), "broken");
      assert.equal(sql("select count(*) from accounting_provider_modes where primary_provider = 'ameen';"), "13", "الأوضاع كما هي");
      assert.match(sqlError(pricesTargetRollback) || "", /migration 35 is not applied/);
      assert.match(sqlError(pricesTarget + "\n" + pricesTargetRollback) || "", /apply file ran in this same session/);
      assert.equal(f35(), "3", "التطبيق باقٍ");
      assert.match(sqlError(pricesTargetRollback + "\n" + pricesTarget) || "", /rollback ran in this same session/);
      assert.equal(f35(), "0");
    });

    // ── الهجرة 36: مصدر الأسعار للعامل + مسار واحد زائد في حارس 33 ──
    const guardPaths = () => sql("select string_agg(m[1], ',' order by n) from pg_proc, regexp_matches(prosrc, '(/rpc/[a-z_]+)', 'g') with ordinality as t(m, n) where proname = 'accounting_worker_request_guard';");
    test("الهجرة 36: تضيف مساراً واحداً للحارس، وتعيد المواد ذات المعرّف والرقم للعامل والمالك وحدهما", () => {
      sql(`create table public.approved_price_items (item_key text primary key, item_guid text, item_code text, item_name text, unit1_name text,
             sale_price numeric, unit2_price numeric, unit2_factor numeric, price_payload jsonb, updated_at timestamptz default now());
           insert into approved_price_items values
             ('a', 'g-1', '3001', 'item a', 'u1', 18.3, 915, 50, '{"retail":{"price":920}}'),
             ('b', 'g-2', null, 'no code', 'u1', 1, 10, 10, null),
             ('c', null, '9', 'no guid', 'u1', 1, 10, 10, null);`);
      const before = guardPaths();
      assert.equal(before.split(",").length, 12);
      sql(`insert into accounting_provider_workers (user_id, label, added_by) values ('${WORKER_UID}', 'test worker', 'check');`);
      sql(pricesTarget);
      sql(priceFeed);
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261202140000';"), "1");
      assert.match(sqlError(priceFeed) || "", /function already exists/);
      assert.equal(guardPaths(), `${before},/rpc/accounting_edari_price_feed`, "القائمة نفسها حرفياً + المسار الجديد في آخرها");
      assert.equal(req(WORKER, "POST", "/rpc/accounting_edari_price_feed"), null);
      for (const p of ["/rpc/accounting_prices_write_target", "/rpc/accounting_prices_ameen_lease_acquire", "/approved_price_items"]) {
        assert.match(req(WORKER, "POST", p) || "", /accounting_worker_not_allowed/, `العامل لا يصل إلى ${p}`);
      }
      assert.equal(asWorker("select item_code || '|' || unit2_factor || '|' || retail_carton_usd from accounting_edari_price_feed();"), "3001|50|920");
      assert.equal(asOwner("select count(*) from accounting_edari_price_feed();"), "1");
      assert.match(asStaffErr("select * from accounting_edari_price_feed();") || "", /not_a_worker/);
      assert.match(asAnonErr("select * from accounting_edari_price_feed();") || "", /permission denied/);
      assert.equal(sql("select count(*) from accounting_provider_modes where primary_provider = 'ameen';"), "13", "الأوضاع كما هي");
    });
    test("الهجرة 36: التراجع يعيد الحارس بقائمته الأصلية ويحذف الدالة والإصدار فقط", () => {
      const withFeed = guardPaths();
      assert.match(sqlError(priceFeed + "\n" + priceFeedRollback) || "", /function already exists/);
      sql(priceFeedRollback);
      assert.equal(`${guardPaths()},/rpc/accounting_edari_price_feed`, withFeed);
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_edari_price_feed';"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261202140000';"), "0");
      assert.match(req(WORKER, "POST", "/rpc/accounting_edari_price_feed") || "", /accounting_worker_not_allowed/);
      assert.equal(req(WORKER, "POST", "/rpc/accounting_emitter_claim"), null, "مسارات العامل الأصلية باقية");
      assert.equal(f35(), "3", "تراجع 36 لا يمسّ 35");
      assert.match(sqlError(priceFeedRollback) || "", /migration 36 is not applied/);
      assert.match(sqlError(priceFeed + "\n" + priceFeedRollback) || "", /apply file ran in this same session/);
      assert.match(sqlError(priceFeedRollback + "\n" + priceFeed) || "", /rollback ran in this same session/);
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_edari_price_feed';"), "0");
    });

    // ── الهجرة 37: نشر تقارير الإداري إلى جداول الموقع بحساب العامل ──
    const v37 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261205200000';");
    const f37 = () => sql("select count(*) from pg_proc where proname = 'accounting_edari_publish_report';");
    const today = () => sql("select to_char((now() at time zone 'Asia/Damascus')::date, 'YYYY-MM-DD');");
    const pub = (domain, kind, payload) => `select accounting_edari_publish_report('${domain}', '${kind}', '${JSON.stringify(payload).replace(/'/g, "''")}'::jsonb);`;
    const stockPayload = () => ({ report_date: today(), summary: { reportDate: today(), source: "ameen_sql_agent", totalStockItems: 1 }, items: [{ key: "ماستر", name: "ماستر", stockQty: 120 }] });
    const toEdari = (d) => sql(`update accounting_provider_modes set primary_provider = 'edari', cutover_at = now() - interval '1 minute', approved_by_email = 'owner@test.invalid', approved_at = now() where domain = '${d}';`);
    const toAmeen = (d) => sql(`update accounting_provider_modes set primary_provider = 'ameen', cutover_at = null, approved_by_email = null, approved_at = null where domain = '${d}';`);
    test("الهجرة 37: تشترط 36 وجداول التقارير، وتضيف مساراً واحداً للحارس (14)", () => {
      sql(`create table public.inventory_reports (id uuid primary key default gen_random_uuid(), report_date date not null default current_date,
             source text not null default 'ameen_excel', summary jsonb not null default '{}'::jsonb, items jsonb not null default '[]'::jsonb,
             created_by uuid not null, created_at timestamptz not null default now());
           alter table public.inventory_reports enable row level security;
           create unique index inventory_reports_ameen_daily_profit_date_uidx on public.inventory_reports (report_date) where source = 'ameen_daily_profit';
           create table public.daily_movement_reports (id bigserial primary key, report_date date, created_at timestamptz not null default now(), payload jsonb);
           alter table public.daily_movement_reports enable row level security;`);
      assert.match(sqlError(reportPublish) || "", /migration 36 is not applied/);
      sql(priceFeed);
      const before = guardPaths();
      assert.equal(before.split(",").length, 13);
      sql(reportPublish);
      assert.equal(v37(), "1");
      assert.equal(f37(), "1");
      assert.match(sqlError(reportPublish) || "", /function already exists/, "إعادة التطبيق يرفضها الحارس");
      assert.equal(guardPaths(), `${before},/rpc/accounting_edari_publish_report`, "القائمة نفسها حرفياً + المسار الجديد في آخرها");
      assert.equal(guardPaths().split(",").length, 14);
      assert.equal(req(WORKER, "POST", "/rpc/accounting_edari_publish_report"), null);
      for (const p of ["/inventory_reports", "/daily_movement_reports", "/rpc/upsert_ameen_daily_profit"]) {
        assert.match(req(WORKER, "POST", p) || "", /accounting_worker_not_allowed/, `العامل لا يصل إلى ${p}`);
      }
      assert.equal(sql("select count(*) from accounting_provider_modes where primary_provider = 'ameen';"), "13", "الأوضاع كما هي");
    });
    test("الهجرة 37: غير العامل مرفوض (المالك، موظف، anon)", () => {
      assert.match(asOwnerErr(pub("stock", "stock", stockPayload())) || "", /not_a_worker/);
      assert.match(asStaffErr(pub("stock", "stock", stockPayload())) || "", /not_a_worker/);
      assert.match(asAnonErr(pub("stock", "stock", stockPayload())) || "", /permission denied/);
      assert.equal(sql("select count(*) from inventory_reports;"), "0");
    });
    test("الهجرة 37: العامل مرفوض ووسيلة قراءة الإداري غير متحقق منها", () => {
      assert.equal(sql("select read_verified::text from accounting_provider_edari_access;"), "false");
      assert.match(asWorkerErr(pub("stock", "stock", stockPayload())) || "", /edari_read_unverified/);
      assert.equal(sql("select count(*) from inventory_reports;"), "0");
    });
    test("الهجرة 37: العامل مرفوض والمجال على الأمين (أو قبل موعد التحويل)", () => {
      sql("update accounting_provider_edari_access set read_verified = true, read_method = 'live server', read_evidence = 'test evidence';");
      assert.match(asWorkerErr(pub("stock", "stock", stockPayload())) || "", /domain_not_edari: stock primary is ameen/);
      sql("update accounting_provider_modes set primary_provider = 'edari', cutover_at = now() + interval '1 hour', approved_by_email = 'o@test.invalid', approved_at = now() where domain = 'stock';");
      assert.match(asWorkerErr(pub("stock", "stock", stockPayload())) || "", /before_cutover/);
      toAmeen("stock");
      assert.equal(sql("select count(*) from inventory_reports;"), "0");
    });
    test("الهجرة 37: المجال على الإداري ⇒ صف بالمصدر نفسه، موسوم edari بمعرّف العامل؛ والنوع يتبع مجاله وحده", () => {
      toEdari("stock");
      const r = JSON.parse(asWorker(pub("stock", "stock", stockPayload())));
      assert.equal(r.published, true);
      assert.equal(r.source, "ameen_sql_agent");
      assert.equal(sql("select source || '|' || (summary ->> 'provider') || '|' || created_by || '|' || jsonb_array_length(items) from inventory_reports;"),
        `ameen_sql_agent|edari|${WORKER_UID}|1`);
      // ادعاء «ameen» في الملخص لا ينجو: الدالة تفرض الوسم.
      asWorker(pub("stock", "stock", { ...stockPayload(), summary: { ...stockPayload().summary, provider: "ameen" } }));
      assert.equal(sql("select count(*) from inventory_reports where summary ->> 'provider' is distinct from 'edari';"), "0");
      assert.match(asWorkerErr(pub("receivables", "stock", stockPayload())) || "", /kind_domain_mismatch/);
      assert.match(asWorkerErr(pub("stock", "balances", stockPayload())) || "", /kind_domain_mismatch/);
      assert.match(asWorkerErr(pub("stock", "nope", stockPayload())) || "", /unknown_kind/);
      assert.match(asWorkerErr(pub("receivables", "balances", { report_date: today(), summary: { source: "ameen_customer_balances" }, items: [{ key: "x" }] })) || "", /domain_not_edari: receivables/);
      assert.match(asWorkerErr(pub("stock", "stock", { ...stockPayload(), summary: { source: "ameen_customer_balances" } })) || "", /summary\.source must be ameen_sql_agent/);
      assert.match(asWorkerErr(pub("stock", "stock", { ...stockPayload(), items: [] })) || "", /needs items with key/);
      assert.match(asWorkerErr(pub("stock", "stock", { ...stockPayload(), report_date: "2020-01-01" })) || "", /out of range/);
      assert.match(asWorkerErr(pub("stock", "stock", { ...stockPayload(), report_date: "12/05/2026" })) || "", /YYYY-MM-DD/);
      assert.equal(sql("select count(*) from inventory_reports;"), "2");
    });
    test("الهجرة 37: الذمم والفواتير والحركة والربح — الشكل والهدف نفسهما لسكربتات الأمين", () => {
      for (const d of ["receivables", "supabase_sync", "reports_profit"]) toEdari(d);
      asWorker(pub("receivables", "balances", { report_date: today(), summary: { reportDate: today(), source: "ameen_customer_balances" }, items: [{ key: "زبون", balance: 500 }] }));
      sql(`insert into inventory_reports (source, report_date, created_by, created_at) values ('ameen_customer_invoices', current_date - 3, '${WORKER_UID}', now() - interval '3 days');`);
      assert.match(asWorkerErr(pub("receivables", "customer_invoices", { report_date: today(), summary: { payloadVersion: 1 }, items: [] })) || "", /payloadVersion must be 2/);
      const inv = JSON.parse(asWorker(pub("receivables", "customer_invoices", { report_date: today(), summary: { payloadVersion: 2, provider: "edari" }, items: [] })));
      assert.equal(inv.pruned, 1, "الاحتفاظ نفسه: يومان");
      assert.equal(sql("select count(*) from inventory_reports where source = 'ameen_customer_invoices';"), "1");
      // دفتر حركات الزبائن (كشف الحساب): الهدف والاحتفاظ نفسهما في push-customer-movements.ps1.
      sql(`insert into inventory_reports (source, report_date, created_by, created_at) values ('ameen_customer_movements', current_date - 3, '${WORKER_UID}', now() - interval '3 days');`);
      const movSummary = { periodDays: 92, fromDate: "2026-09-01", customers: 1, billLinks: null, lineKinds: null };
      assert.match(asWorkerErr(pub("receivables", "customer_movements", { report_date: today(), summary: { fromDate: "2026-09-01" }, items: [] })) || "", /needs periodDays and fromDate/);
      assert.match(asWorkerErr(pub("receivables", "customer_movements", { report_date: today(), summary: movSummary, items: [{ name: "زبون" }] })) || "", /items need movements/);
      assert.match(asWorkerErr(pub("supabase_sync", "customer_movements", { report_date: today(), summary: movSummary, items: [] })) || "", /kind_domain_mismatch/);
      const mov = JSON.parse(asWorker(pub("receivables", "customer_movements", { report_date: today(), summary: { ...movSummary, provider: "ameen" },
        items: [{ name: "زبون", customerGuid: "g1", openingBalance: 0, closingBalance: 5, truncated: false, movements: [{ date: today(), debit: 5, credit: 0, billGuid: "edari:1", balance: 5 }] }] })));
      assert.equal(mov.source, "ameen_customer_movements");
      assert.equal(mov.pruned, 1, "الاحتفاظ نفسه: يومان");
      assert.equal(sql("select count(*) || '|' || max(summary ->> 'provider') || '|' || max(jsonb_array_length(items)) from inventory_reports where source = 'ameen_customer_movements';"), "1|edari|1");
      const mv = { date: today(), provider: "edari", payments: [], cashboxes: [{ name: "صندوق" }] };
      assert.match(asWorkerErr(pub("supabase_sync", "daily_movement", { report_date: today(), payload: { ...mv, date: "2026-01-01" } })) || "", /daily movement needs/);
      asWorker(pub("supabase_sync", "daily_movement", { report_date: today(), payload: mv }));
      assert.equal(sql("select (report_date = (now() at time zone 'Asia/Damascus')::date)::text || '|' || (payload ->> 'provider') from daily_movement_reports;"), "true|edari");
      const profit = (net) => ({ report_date: today(), summary: { report_date: today(), currency: "USD", sales_gross: 100, net_profit: net } });
      asWorker(pub("reports_profit", "daily_profit", profit(10)));
      asWorker(pub("reports_profit", "daily_profit", profit(12)));
      assert.equal(sql("select count(*) || '|' || max(summary ->> 'net_profit') || '|' || max(summary ->> 'provider') from inventory_reports where source = 'ameen_daily_profit';"), "1|12|edari", "upsert: صف واحد لليوم");
      assert.match(asWorkerErr(pub("reports_profit", "daily_profit", { report_date: today(), summary: { report_date: today() } })) || "", /daily profit summary needs/);
    });
    test("الهجرة 37: التراجع يرفض والمجالات على الإداري، ثم يعيد الحارس بقائمة 36 ويحذف الدالة والإصدار فقط", () => {
      const with37 = guardPaths();
      assert.match(sqlError(reportPublishRollback) || "", /report domains still on edari \(receivables,reports_profit,stock,supabase_sync\)/);
      assert.equal(f37(), "1");
      for (const d of ["stock", "receivables", "supabase_sync", "reports_profit"]) toAmeen(d);
      assert.match(sqlError(reportPublish + "\n" + reportPublishRollback) || "", /function already exists/);
      const rows = sql("select (select count(*) from inventory_reports) + (select count(*) from daily_movement_reports);");
      sql(reportPublishRollback);
      assert.equal(`${guardPaths()},/rpc/accounting_edari_publish_report`, with37);
      assert.equal(guardPaths().split(",").length, 13);
      assert.equal(f37(), "0");
      assert.equal(v37(), "0");
      assert.match(req(WORKER, "POST", "/rpc/accounting_edari_publish_report") || "", /accounting_worker_not_allowed/);
      assert.equal(req(WORKER, "POST", "/rpc/accounting_edari_price_feed"), null, "مسار 36 باقٍ");
      assert.equal(sql("select (select count(*) from inventory_reports) + (select count(*) from daily_movement_reports);"), rows, "الصفوف المنشورة لا تُحذف");
      assert.match(sqlError(reportPublishRollback) || "", /migration 37 is not applied/);
      assert.match(sqlError(reportPublish + "\n" + reportPublishRollback) || "", /apply file ran in this same session/);
      assert.equal(f37(), "1", "التطبيق باقٍ");
      assert.match(sqlError(reportPublishRollback + "\n" + reportPublish) || "", /rollback ran in this same session/);
      assert.equal(f37(), "0");
      assert.equal(sql("select count(*) from accounting_provider_modes where primary_provider = 'ameen';"), "13");
    });
    // ── الظل الرسمي لمجالات القراءة: ملفات اللصق نفسها فوق 32–36 (حساب المالك من auth.users الاختباري) ──
    const READ3 = ["items_prices_read", "receivables", "stock"];
    const OWNER_EMAIL_IN_FILES = "ozkkhallouf@gmail.com";
    const startSql = shadowStart.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
    const stopSql = shadowStop.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
    const modes3 = () => READ3.map((d) => sql(`select primary_provider || '/' || coalesce(shadow_provider, '-') from accounting_provider_modes where domain = '${d}';`)).join(",");
    const pending3 = () => sql("select count(*) from accounting_provider_switch_requests where status = 'pending' and domain in ('items_prices_read','stock','receivables');");
    const readiness = () => Object.fromEntries(JSON.parse(sql(`select json_agg(q) from (${shadowReadiness.trim().replace(/;$/, "")}\n) q;`)).map((r) => [r.domain, r]));
    const recordRun = (d, total = 0, byKind = "{}") => asWorker(`select accounting_shadow_record_run('${d}', ${total}, '${byKind}', '[]');`);
    test("ملف بدء الظل: يرفض بلا تحقق القراءة الرسمية ولا يكتب شيئاً", () => {
      assert.equal(startSql.split("owner@test.invalid").length - 1, 1, "بريد المالك مرة واحدة في الملف");
      // 32–36 كلها مطبّقة: 36 أُعيدت بعد اختبار تراجعها (في كتلة الهجرة 37 إن سبقت هذه الكتلة).
      if (sql("select count(*) from pg_proc where proname = 'accounting_edari_price_feed';") === "0") sql(priceFeed);
      sql("update accounting_provider_switch_requests set status = 'cancelled' where status = 'pending'; delete from accounting_write_leases;");
      sql("update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");
      assert.equal(modes3(), "ameen/-,ameen/-,ameen/-");
      assert.equal(sql("select count(*) from accounting_provider_workers;"), "1", "العامل مسجّل");
      assert.match(sqlError(startSql) || "", /Edari official read access is not verified/);
      assert.equal(pending3(), "0");
      assert.equal(modes3(), "ameen/-,ameen/-,ameen/-");
    });
    test("ملف بدء الظل: حراس الأساسي والقفل والطلب المعلّق وحساب المالك", () => {
      sql("update accounting_provider_edari_access set read_verified = true, read_method = 'test-only method', read_evidence = 'fixture evidence';");
      sql("update accounting_provider_modes set primary_provider = 'off', off_from_provider = 'ameen' where domain = 'stock';");
      assert.match(sqlError(startSql) || "", /stock primary is off \(must stay ameen\)/);
      sql("update accounting_provider_modes set primary_provider = 'ameen', off_from_provider = null where domain = 'stock';");
      sql("insert into accounting_write_leases (domain, holder, token, fence, acquired_at, renewed_at, expires_at) values ('stock', 'ameen', 'token-shadow-1', nextval('accounting_write_fence_seq'), now(), now(), now() + interval '5 minutes');");
      assert.match(sqlError(startSql) || "", /write lease is held/);
      sql("delete from accounting_write_leases;");
      const other = request("'receivables','off'");
      assert.match(sqlError(startSql) || "", /already pending/);
      asOwner(`select accounting_provider_cancel_switch(${other});`);
      sql("update auth.users set email = 'owner2@test.invalid' where email = 'owner@test.invalid';");
      assert.match(sqlError(startSql) || "", /exactly one owner account, found 0/);
      sql("update auth.users set email = 'owner@test.invalid' where email = 'owner2@test.invalid';");
      assert.equal(pending3(), "0", "لا طلب من أي محاولة مرفوضة");
      assert.equal(modes3(), "ameen/-,ameen/-,ameen/-");
    });
    let shadowIds = [];
    test("ملف بدء الظل مع قراءة متحقق منها: طلبات المالك فقط، والعامل يحسم، والأساسي يبقى الأمين", () => {
      const out = sql(startSql).split("\n").filter(Boolean);
      assert.equal(out.length, 3, out.join("\n"));
      shadowIds = out.map((l) => Number(l.split("|")[0]));
      assert.match(out[0], new RegExp(`-ResolveSwitchRequestIds ${shadowIds.join(",")}$`), "أمر الجهاز بأرقام الطلبات");
      assert.equal(asOwner(`select string_agg(domain || ':' || to_primary || '/' || to_shadow || ':' || requested_by_email, ',' order by domain) from accounting_provider_switch_requests where id in (${shadowIds.join(",")});`),
        "items_prices_read:ameen/edari:owner@test.invalid,receivables:ameen/edari:owner@test.invalid,stock:ameen/edari:owner@test.invalid");
      assert.equal(modes3(), "ameen/-,ameen/-,ameen/-", "الطلب لا يبدّل شيئاً");
      assert.match(asWorkerErr("select accounting_shadow_record_run('stock', 0, '{}', '[]');") || "", /domain_has_no_shadow/, "قبل الحسم لا تسجيل");
      assert.equal(sql("select current_setting('request.jwt.claims', true);"), "", "هوية المالك لا تبقى بعد المعاملة");
      for (const id of shadowIds) assert.match(resolve(id), /"status": "applied"/);
      assert.equal(modes3(), "ameen/edari,ameen/edari,ameen/edari");
      assert.equal(sql("select count(*) from accounting_provider_modes where domain in ('items_prices_read','stock','receivables') and primary_provider = 'ameen' and shadow_since is not null and cutover_at is null;"), "3");
      assert.equal(sql(`select count(*) from accounting_provider_modes_audit where request_id in (${shadowIds.join(",")});`), "3");
      assert.equal(sql("select count(*) from accounting_provider_modes where domain not in ('items_prices_read','stock','receivables') and shadow_provider is not null;"), "0", "لا مجال آخر تغيّر");
      assert.match(sqlError(startSql) || "", /already has shadow edari/, "اللصق الثاني يرفض");
    });
    test("العامل: تسجيل الظل مقبول في المجالات الثلاثة وحدها، والبلاغ بالحالة", () => {
      for (const d of READ3) assert.match(recordRun(d), /^\d+$/, d);
      assert.match(asWorkerErr("select accounting_shadow_record_run('invoices', 0, '{}', '[]');") || "", /domain_has_no_shadow/);
      assert.match(asWorkerErr("select accounting_shadow_record_run('prices_write', 0, '{}', '[]');") || "", /domain_has_no_shadow/);
      asWorker("select accounting_provider_report_status('stock','edari','ok', now(), null, null, null, 0);");
      assert.equal(asOwner("select count(*) from accounting_shadow_compare_runs s join accounting_provider_modes m on m.domain = s.domain and m.shadow_since = s.shadow_since where s.domain in ('items_prices_read','stock','receivables');"), "3");
    });
    test("ملف prices_write: ظل الإداري أولاً ثم طلب التبديل، والحسم للعامل والبوابة وحدها", () => {
      const pwShadow = pricesWriteSwitch.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
      const pwCutover = pwShadow.replace("STAGE constant text := 'shadow';", "STAGE constant text := 'cutover';");
      assert.notEqual(pwCutover, pwShadow, "المرحلة الثانية بتغيير سطر STAGE وحده");
      const pw = () => sql("select primary_provider || '/' || coalesce(shadow_provider, '-') from accounting_provider_modes where domain = 'prices_write';");
      const pending = () => sql("select count(*) from accounting_provider_switch_requests where status = 'pending' and domain = 'prices_write';");
      const accessBefore = sql("select write_verified::text || '|' || coalesce(write_method, '') || '|' || coalesce(write_evidence, '') from accounting_provider_edari_access;");
      sql("update accounting_provider_edari_access set write_verified = false, write_method = null, write_evidence = null;");
      assert.match(sqlError(pwShadow) || "", /read\/write access is not verified/);
      sql("update accounting_provider_edari_access set write_verified = true, write_method = 'test-only method', write_evidence = 'fixture evidence';");
      assert.equal(pw(), "ameen/-");
      assert.match(sqlError(pwCutover) || "", /Edari is not the shadow yet/, "لا تبديل قبل الظل");
      const out = sql(pwShadow).split("\n").filter(Boolean);
      assert.equal(out.length, 1, out.join("\n"));
      const id = Number(out[0].split("|")[0]);
      assert.match(out[0], new RegExp(`-ResolveSwitchRequestIds ${id}$`));
      assert.equal(pw(), "ameen/-", "الطلب لا يبدّل شيئاً");
      assert.match(resolve(id), /"status": "applied"/);
      assert.equal(pw(), "ameen/edari");
      assert.match(sqlError(pwShadow) || "", /shadow already edari/);
      assert.match(recordRun("prices_write", 0), /^\d+$/, "العامل يسجّل دليل الظل للأسعار");
      const out2 = sql(pwCutover).split("\n").filter(Boolean);
      const id2 = Number(out2[0].split("|")[0]);
      assert.equal(sql(`select to_primary || '/' || coalesce(to_shadow, '-') || '/' || (cutover_at > requested_at)::text from accounting_provider_switch_requests where id = ${id2};`), "edari/-/true");
      assert.doesNotMatch(resolve(id2), /"status": "applied"/, "موعد التحويل لم يحن: لا تبديل فوري");
      assert.equal(pw(), "ameen/edari", "الأساسي ما زال الأمين");
      // إعادة المجال إلى حالته الأولى للفحوص التالية.
      sql("update accounting_provider_switch_requests set status = 'cancelled' where status = 'pending'; update accounting_provider_modes set shadow_provider = null, shadow_since = null where domain = 'prices_write'; delete from accounting_shadow_compare_runs where domain = 'prices_write';");
      assert.equal(pending(), "0");
      const [wv, wm, we] = accessBefore.split("|");
      if (wv === "true") sql(`update accounting_provider_edari_access set write_verified = true, write_method = '${wm}', write_evidence = '${we}';`);
      else sql("update accounting_provider_edari_access set write_verified = false, write_method = null, write_evidence = null;");
    });
    test("ملف الجاهزية: قراءة فقط، ويحسب شرط الأيام السبعة كما يحسبه الحسم", () => {
      const before = sql("select count(*) from accounting_shadow_compare_runs;");
      let r = readiness();
      assert.deepEqual(Object.keys(r).sort(), ["invoices", "items_prices_read", "receivables", "reports_profit", "stock", "supabase_sync"]);
      assert.equal(r.stock.rule, "migration32_7days");
      assert.equal(r.stock.edari_read_verified, true);
      assert.equal(r.stock.edari_connection, "ok");
      assert.equal(r.stock.min_shadow_days, 7, "قبل الهجرة 38: نص 32");
      assert.equal(r.stock.runs_window, 1);
      assert.equal(r.stock.switch_criterion_met, false);
      assert.ok(r.stock.not_met_reasons.includes("shadow_younger_than_min_days"));
      assert.ok(r.invoices.not_met_reasons.includes("no_edari_shadow"));
      // فترة ظل عمرها 8 أيام بنتيجة نظيفة كل يوم ⇒ الشرط متحقق، ويتطابق مع حكم الحسم نفسه.
      sql("update accounting_provider_modes set shadow_since = now() - interval '8 days' where domain = 'stock';");
      sql("update accounting_shadow_compare_runs s set shadow_since = m.shadow_since from accounting_provider_modes m where m.domain = s.domain and s.domain = 'stock';");
      sql("insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, run_at) select 'stock','ameen','edari', (select shadow_since from accounting_provider_modes where domain = 'stock'), 0, now() - k * interval '1 day' - interval '1 hour' from generate_series(1, 6) k;");
      r = readiness();
      assert.equal(r.stock.clean_days_window, 7);
      assert.equal(r.stock.switch_criterion_met, true, JSON.stringify(r.stock.not_met_reasons));
      assert.equal(r.stock.identity_clean_window, true);
      assert.match(resolve(request("'stock','edari',null, now() + interval '1 hour'")), /cutover_not_reached/, "الحسم يوافق: الشروط مستوفاة");
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
      // فرق هوية واحد يكسر الشرطين.
      recordRun("stock", 2, '{"stock:unmapped":1,"stock:value":1}');
      r = readiness();
      assert.equal(r.stock.identity_diffs_window, 1);
      assert.equal(r.stock.identity_clean_window, false);
      assert.deepEqual(r.stock.diffs_by_kind_window, { "stock:unmapped": 1, "stock:value": 1 });
      assert.equal(r.stock.switch_criterion_met, false);
      assert.ok(r.stock.not_met_reasons.includes("identity_diffs_in_window"));
      assert.match(resolve(request("'stock','edari',null, now() + interval '1 hour'")), /unexplained_diffs/, "والحسم يرفض بالسبب نفسه");
      assert.equal(sql("select count(*) from accounting_shadow_compare_runs;"), String(Number(before) + 7), "الجاهزية لم تكتب شيئاً");
      assert.equal(modes3(), "ameen/edari,ameen/edari,ameen/edari");
    });
    test("ملف إيقاف الظل: يعيد المجالات الثلاثة بلا ظل فوراً، والأساسي الأمين، وبعده لا تسجيل", () => {
      const out = sql(stopSql).split("\n");
      assert.deepEqual(out.map((l) => l.split("|").slice(0, 4).join("|")), READ3.map((d) => `${d}|ameen||`), "النتيجة: على الأمين بلا ظل ولا shadow_since");
      assert.equal(modes3(), "ameen/-,ameen/-,ameen/-");
      assert.equal(sql("select count(*) from accounting_provider_modes where domain in ('items_prices_read','stock','receivables') and shadow_since is null and primary_provider = 'ameen' and off_from_provider is null;"), "3");
      for (const d of READ3) assert.match(asWorkerErr(`select accounting_shadow_record_run('${d}', 0, '{}', '[]');`) || "", /domain_has_no_shadow/, d);
      assert.equal(sql("select count(*) from accounting_provider_modes_audit where note like 'emergency_off: owner stopped the official Edari read shadow%';"), "3");
      assert.equal(sql("select current_setting('request.jwt.claims', true);"), "");
      sql(stopSql); // مرة ثانية: not_on_edari بلا أثر
      assert.equal(sql("select count(*) from accounting_provider_modes_audit where note like 'emergency_off: owner stopped the official Edari read shadow%';"), "3");
      // مجال مصدره الإداري: الملف يرفض (الإيقاف الطارئ هناك يُطفئ المجال، وليس غرض الملف).
      sql("update accounting_provider_modes set primary_provider = 'edari', cutover_at = now(), approved_by_email = 'owner@test.invalid', approved_at = now() where domain = 'stock';");
      assert.match(sqlError(stopSql) || "", /already on edari as primary/);
      assert.equal(sql("select primary_provider from accounting_provider_modes where domain = 'stock';"), "edari", "لا أثر");
      sql("update accounting_provider_modes set primary_provider = 'ameen', cutover_at = null, approved_by_email = null, approved_at = null where domain = 'stock';");
      sql("update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");
      assert.equal(sql("select count(*) from accounting_provider_modes where primary_provider = 'ameen' and shadow_provider is null;"), "13");
    });
    test("ظل مجالات القطع: طلبات المالك، حسم العامل، ثم التسجيل مقبول للمجالات الثلاثة، والإيقاف يعيدها", () => {
      const CUT3 = ["invoices", "supabase_sync", "reports_profit"];
      const cut3 = () => CUT3.map((d) => sql(`select primary_provider || '/' || coalesce(shadow_provider, '-') from accounting_provider_modes where domain = '${d}';`)).join(",");
      const startCut = cutStart.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
      const stopCut = cutStop.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
      sql("update accounting_provider_switch_requests set status = 'cancelled' where status = 'pending'; delete from accounting_write_leases;");
      sql("update accounting_provider_edari_access set read_verified = true, read_method = 'test-only method', read_evidence = 'fixture evidence';");
      assert.equal(cut3(), "ameen/-,ameen/-,ameen/-");
      for (const d of CUT3) assert.match(asWorkerErr(`select accounting_shadow_record_run('${d}', 0, '{}', '[]');`) || "", /domain_has_no_shadow/, d);
      const out = sql(startCut).split("\n").filter(Boolean);
      assert.equal(out.length, 3, out.join("\n"));
      for (const id of out.map((l) => Number(l.split("|")[0]))) assert.match(resolve(id), /"status": "applied"/);
      assert.equal(cut3(), "ameen/edari,ameen/edari,ameen/edari");
      for (const d of CUT3) assert.match(recordRun(d), /^\d+$/, d);
      assert.equal(sql("select count(*) from accounting_provider_modes where domain in ('items_prices_read','stock','receivables') and shadow_provider is not null;"), "0", "مجالات القراءة لم تتغير");
      sql(stopCut);
      assert.equal(cut3(), "ameen/-,ameen/-,ameen/-");
      for (const d of CUT3) assert.match(asWorkerErr(`select accounting_shadow_record_run('${d}', 0, '{}', '[]');`) || "", /domain_has_no_shadow/, d);
      sql("update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");
    });
    // ── الهجرة 38: دليل مطابقة حديث بدل عدد أيام (قرار المالك 2026-12-07)، بالملفين الحقيقيين فوق 32–37 ──
    const rsDef = () => sql("select pg_get_functiondef('public.accounting_provider_resolve_switch(bigint)'::regprocedure);");
    const v38 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261207160000';");
    // runs: [{ ago: "2 hours", diffs: 0 }] بالنسبة إلى now().
    const stockShadow = (since, runs) => {
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
      sql("delete from accounting_shadow_compare_runs where domain = 'stock';");
      sql(`update accounting_provider_modes set shadow_provider = 'edari', shadow_since = now() - interval '${since}' where domain = 'stock';`);
      for (const r of runs) sql(`insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, shadow_since, total_diffs, run_at)
        values ('stock','ameen','edari', (select shadow_since from accounting_provider_modes where domain = 'stock'), ${r.diffs || 0}, now() - interval '${r.ago}');`);
    };
    const tryStock = () => resolve(request("'stock','edari',null, now() + interval '1 hour'"));
    let def32 = null;
    test("الهجرة 38: تطبيق ذرّي يغيّر الشرط وحده، والصلاحيات والمالك كما هي", () => {
      sql("update accounting_provider_edari_access set read_verified = true, read_method = 'test-only', read_evidence = 'isolated check';");
      def32 = rsDef();
      const leaks = `${relLeak("anon")}|${relLeak("service_role")}`;
      const acl = () => sql("select coalesce(proacl::text, '') || '|' || proowner::regrole::text || '|' || prosecdef::text from pg_proc where oid = 'public.accounting_provider_resolve_switch(bigint)'::regprocedure;");
      const acl32 = acl();
      sql(shadowDays);
      const after = rsDef();
      assert.equal(v38(), "1");
      assert.equal(sql("select public.accounting_provider_shadow_min_days();"), "0");
      assert.doesNotMatch(after, /interval '7 days'|v_days < 7/);
      assert.match(after, /shadow_not_fresh/);
      assert.equal(after.split("\n").length, def32.split("\n").length + 7, "سبعة أسطر شرط الحداثة وحدها أُضيفت");
      assert.equal(acl(), acl32);
      assert.equal(`${relLeak("anon")}|${relLeak("service_role")}`, leaks, "لا صلاحية جديدة لـanon أو service_role");
      assert.match(sqlError(shadowDays) || "", /function already exists|version 20261207160000 already registered/, "التطبيق الثاني يرفض");
    });
    test("الهجرة 38: لا أيام انتظار، لكن صفر فرق في كامل الفترة ونتيجة نظيفة حديثة", () => {
      stockShadow("10 minutes", []);
      assert.match(tryStock(), /shadow_not_clean_enough/, "بلا أي نتيجة");
      stockShadow("10 minutes", [{ ago: "5 minutes" }]);
      assert.match(tryStock(), /cutover_not_reached/, "نتيجة نظيفة واحدة حديثة تكفي: الشروط مستوفاة");
      stockShadow("3 hours", [{ ago: "2 hours" }]);
      const stale = tryStock();
      assert.match(stale, /shadow_not_fresh/, "آخر نتيجة نظيفة أقدم من ساعة");
      stockShadow("20 days", [{ ago: "15 days", diffs: 2 }, { ago: "10 minutes" }]);
      assert.match(tryStock(), /unexplained_diffs/, "فرق قديم في الفترة نفسها لا يُنسى (كان يسقط بعد 7 أيام)");
      stockShadow("2 hours", [{ ago: "90 minutes", diffs: 1 }, { ago: "5 minutes" }]);
      assert.match(tryStock(), /unexplained_diffs/, "فرق ثم نتيجة نظيفة: يبقى الرفض حتى فترة ظل جديدة");
      let r = readiness();
      assert.equal(r.stock.rule, "migration38_evidence");
      assert.equal(r.stock.switch_criterion_met, false);
      assert.ok(r.stock.not_met_reasons.includes("diffs_in_window"));
      stockShadow("10 minutes", [{ ago: "5 minutes" }]);
      r = readiness();
      assert.equal(r.stock.min_shadow_days, 0);
      assert.equal(r.stock.fresh_clean_run, true);
      assert.equal(r.stock.switch_criterion_met, true, JSON.stringify(r.stock.not_met_reasons));
      stockShadow("3 hours", [{ ago: "2 hours" }]);
      r = readiness();
      assert.equal(r.stock.switch_criterion_met, false);
      assert.ok(r.stock.not_met_reasons.includes("no_clean_run_in_last_60_minutes"));
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
    });
    // ---- الهجرة 46: تبديل مجال قراءة بقرار المالك بلا مطابقة مع الأمين (قرار المالك 2026-12-13) ----
    const v46 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213120000';");
    const ownerReq = (args) => asOwner(`select accounting_provider_request_owner_cutover(${args});`);
    const ownerReqErr = (args) => asOwnerErr(`select accounting_provider_request_owner_cutover(${args});`);
    const REASON = "'قرار المالك: الإداري المصدر الوحيد للموقع'";
    let def38 = null;
    test("الهجرة 46: تشترط 38، وتضيف أربعة أسطر للحسم وحدها، والصلاحيات كما هي", () => {
      def38 = rsDef();
      const acl = () => sql("select coalesce(proacl::text, '') || '|' || proowner::regrole::text || '|' || prosecdef::text from pg_proc where oid = 'public.accounting_provider_resolve_switch(bigint)'::regprocedure;");
      const acl38 = acl();
      const leaks = `${relLeak("anon")}|${relLeak("service_role")}`;
      sql(ownerCutover);
      assert.equal(v46(), "1");
      const after = rsDef();
      assert.equal(after.split("\n").length, def38.split("\n").length + 4);
      assert.equal(after.split("r.owner_waiver is").length - 1, 2);
      assert.equal(acl(), acl38);
      assert.equal(`${relLeak("anon")}|${relLeak("service_role")}`, leaks, "لا صلاحية جديدة لـanon أو service_role");
      const fn = "'public.accounting_provider_request_owner_cutover(text,text,timestamptz,text)'";
      assert.equal(sql(`select has_function_privilege('anon', ${fn}, 'execute')::text || has_function_privilege('authenticated', ${fn}, 'execute')::text || has_function_privilege('service_role', ${fn}, 'execute')::text;`), "falsetruefalse");
      assert.ok(ownerCutover.indexOf("insert into supabase_migrations.schema_migrations") < ownerCutover.indexOf("commit;"), "تسجيل الإصدار داخل المعاملة");
      assert.match(sqlError(ownerCutover) || "", /already registered|already exists/, "التطبيق الثاني يرفض");
    });
    test("الهجرة 46: الطلب للمالك وحده، لمجالات القراءة الستة، بسبب مكتوب وموعد صالح", () => {
      assert.match(asWorkerErr(`select accounting_provider_request_owner_cutover('stock','edari', now() + interval '1 hour', ${REASON});`) || "", /not_allowed|not_owner/);
      assert.match(asStaffErr(`select accounting_provider_request_owner_cutover('stock','edari', now() + interval '1 hour', ${REASON});`) || "", /not_allowed|not_owner/);
      for (const d of ["prices_write", "print_auto", "archive", "telegram", "invoices"]) {
        assert.match(ownerReqErr(`'${d}','edari', now() + interval '1 hour', ${REASON}`) || "", /owner_cutover_domain_not_allowed/, d);
      }
      assert.match(ownerReqErr("'stock','edari', now() + interval '1 hour', 'قصير'") || "", /owner_cutover_reason_required/);
      assert.match(ownerReqErr(`'stock','edari', null, ${REASON}`) || "", /cutover_required/);
      assert.match(ownerReqErr(`'stock','edari', now() - interval '1 hour', ${REASON}`) || "", /cutover_required/);
      assert.match(ownerReqErr(`'stock','ameen', null, ${REASON}`) || "", /owner_cutover_not_on_edari/);
      assert.match(ownerReqErr(`'stock','off', null, ${REASON}`) || "", /owner_cutover_target_invalid/);
      assert.equal(sql("select count(*) from accounting_provider_switch_requests where owner_waiver is not null;"), "0");
    });
    test("الهجرة 46: طلب المالك يتخطى شرط المطابقة وحده؛ الحسم بالعامل والأقفال وقراءة الإداري الموثّقة باقية", () => {
      stockShadow("2 hours", [{ ago: "90 minutes", diffs: 254 }]);
      assert.match(tryStock(), /unexplained_diffs/, "الطلب العادي ما زال يشترط المطابقة");
      sql("update accounting_provider_edari_access set read_verified = false;");
      let id = ownerReq(`'stock','edari', now() + interval '1 hour', ${REASON}`);
      assert.match(resolve(id), /edari_read_unverified/, "قراءة الإداري غير الموثّقة ترفض حتى بطلب المالك");
      sql("update accounting_provider_edari_access set read_verified = true;");
      id = ownerReq(`'stock','edari', now() + interval '1 hour', ${REASON}`);
      assert.match(asOwnerErr(`select accounting_provider_resolve_switch(${id});`) || "", /not_a_worker/, "المالك لا يحسم");
      assert.match(resolve(id), /cutover_not_reached/, "لا مطابقة مطلوبة: ينتظر الموعد فقط");
      assert.equal(mode("stock"), "ameen/edari", "لا تغيير قبل الموعد");
      ripen(id);
      sql("insert into accounting_write_leases (domain, holder, token, fence, acquired_at, renewed_at, expires_at) values ('stock', 'ameen', 'token-lease-46', nextval('accounting_write_fence_seq'), now(), now(), now() + interval '5 minutes');");
      assert.match(resolve(id), /write_lease_active/, "لا تبديل أثناء قفل كتابة");
      sql("delete from accounting_write_leases where token = 'token-lease-46';");
      id = ownerReq(`'stock','edari', now() + interval '1 hour', ${REASON}`);
      ripen(id);
      const done = resolve(id);
      assert.match(done, /"status": "applied"/, done);
      assert.equal(mode("stock"), "edari/-");
      assert.equal(sql("select (cutover_at is not null and approved_by_email is not null)::text from accounting_provider_modes where domain = 'stock';"), "true");
      assert.equal(sql(`select count(*) from accounting_provider_modes_audit where request_id = ${id} and domain = 'stock';`), "1", "سجل التدقيق");
      assert.match(sql(`select note from accounting_provider_switch_requests where id = ${id};`), /owner cutover without parity/);
      // الرجوع إلى الأمين بقرار المالك: بلا دليل تراجع، والطلب العادي ما زال يطلبه.
      const plain = resolve(request("'stock','ameen'"));
      assert.match(plain, /rollback_evidence_missing/, "الرجوع العادي يشترط دليل التراجع");
      const back = resolve(ownerReq(`'stock','ameen', null, ${REASON}`));
      assert.match(back, /"status": "applied"/, back);
      assert.equal(sql("select primary_provider || '|' || (cutover_at is null)::text from accounting_provider_modes where domain = 'stock';"), "ameen|true");
      // site بلا ظل أصلاً ينتقل بطلب المالك.
      const site = ownerReq(`'site','edari', now() + interval '1 hour', ${REASON}`);
      ripen(site);
      assert.match(resolve(site), /"status": "applied"/);
      assert.equal(mode("site"), "edari/-");
      sql("update accounting_provider_modes set primary_provider = 'ameen', cutover_at = null, approved_by_email = null, approved_at = null where domain = 'site';");
    });
    test("ملف لصق نقل المجالات الأربعة: طلبات بحساب المالك، يحسمها العامل؛ والملف نفسه يعيدها للأمين يدوياً", () => {
      const paste = ownerCutoverPaste.split(OWNER_EMAIL_IN_FILES).join("owner@test.invalid");
      assert.equal(paste.split("owner@test.invalid").length - 1, 1, "بريد المالك مرة واحدة في الملف");
      const FOUR = "('stock','receivables','supabase_sync','reports_profit')";
      const four = () => sql(`select string_agg(domain || '=' || primary_provider, ',' order by domain) from accounting_provider_modes where domain in ${FOUR};`);
      assert.equal(four(), "receivables=ameen,reports_profit=ameen,stock=ameen,supabase_sync=ameen");
      const other = request("'receivables','off'");
      assert.match(sqlError(paste) || "", /already pending/);
      asOwner(`select accounting_provider_cancel_switch(${other});`);
      sql(paste);
      const ids = sql(`select string_agg(id::text, ',' order by id) from accounting_provider_switch_requests where status = 'pending' and owner_waiver is not null and domain in ${FOUR};`).split(",");
      assert.equal(ids.length, 4);
      assert.equal(four(), "receivables=ameen,reports_profit=ameen,stock=ameen,supabase_sync=ameen", "اللصق لا يبدّل بنفسه");
      for (const id of ids) { ripen(id); assert.match(resolve(id), /"status": "applied"/); }
      assert.equal(four(), "receivables=edari,reports_profit=edari,stock=edari,supabase_sync=edari");
      assert.match(sqlError(paste) || "", /primary is edari \(expected ameen\)/, "لا نقل مكرر");
      const back = paste.replace("v_to constant text := 'edari';", "v_to constant text := 'ameen';");
      assert.notEqual(back, paste);
      sql(back);
      for (const id of sql("select string_agg(id::text, ',' order by id) from accounting_provider_switch_requests where status = 'pending' and owner_waiver is not null;").split(",")) {
        assert.match(resolve(id), /"status": "applied"/);
      }
      assert.equal(four(), "receivables=ameen,reports_profit=ameen,stock=ameen,supabase_sync=ameen");
    });
    test("الهجرة 46: التراجع يرفض مع طلب معلّق، ثم يعيد نص 38 حرفياً ويحذف العمود والدالة، ورفض الجلسة المشتركة", () => {
      const pending = ownerReq(`'stock','edari', now() + interval '1 hour', ${REASON}`);
      assert.match(sqlError(ownerCutoverRollback) || "", /owner cutover request is still pending/);
      asOwner(`select accounting_provider_cancel_switch(${pending});`);
      assert.match(sqlError(ownerCutover + "\n" + ownerCutoverRollback) || "", /already registered|already exists/);
      const requests = sql("select count(*) from accounting_provider_switch_requests;");
      sql(ownerCutoverRollback);
      assert.equal(v46(), "0");
      assert.equal(rsDef(), def38, "نص 38 حرفياً");
      assert.equal(sql("select count(*) from information_schema.columns where table_name = 'accounting_provider_switch_requests' and column_name = 'owner_waiver';"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_provider_request_owner_cutover';"), "0");
      assert.equal(sql("select count(*) from accounting_provider_switch_requests;"), requests, "لا يُحذف أي طلب");
      assert.match(sqlError(ownerCutoverRollback) || "", /migration 46 is not applied/);
      assert.match(sqlError(ownerCutoverRollback + "\n" + ownerCutover) || "", /not applied|rollback ran in this same session/);
      assert.equal(v46(), "0");
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
      sql("delete from accounting_shadow_compare_runs where domain = 'stock'; update accounting_provider_modes set shadow_provider = null, shadow_since = null where domain = 'stock';");
    });
    test("الهجرة 38: التراجع يعيد نص 32 حرفاً بحرف وشرط 7 أيام، ولا يمسّ الأوضاع ولا النتائج", () => {
      const def38 = rsDef();
      const runs = sql("select count(*) from accounting_shadow_compare_runs;");
      assert.match(sqlError(shadowDays + "\n" + shadowDaysRollback) || "", /function already exists|already registered/, "تطبيق ثانٍ يرفض قبل أن يصل التراجع");
      assert.equal(rsDef(), def38, "لا شيء تغيّر");
      assert.match(sqlError(shadowDaysRollback + "\n" + shadowDays) || "", /rollback ran in this same session/, "التراجع يُلتزم، والتطبيق بعده في الجلسة نفسها يرفض");
      assert.equal(v38(), "0");
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_provider_shadow_min_days';"), "0");
      assert.equal(rsDef(), def32, "نص 32 حرفياً");
      assert.equal(sql("select count(*) from accounting_shadow_compare_runs;"), runs);
      stockShadow("5 days", [{ ago: "5 minutes" }, { ago: "1 day" }, { ago: "2 days" }]);
      assert.match(tryStock(), /no_shadow_period/, "بعد التراجع: 5 أيام لا تكفي");
      assert.equal(readiness().stock.rule, "migration32_7days");
      assert.match(sqlError(shadowDaysRollback) || "", /migration 38 is not applied/);
      asOwner("select accounting_provider_cancel_switch(id) from accounting_provider_switch_requests where status = 'pending';");
      sql("delete from accounting_shadow_compare_runs where domain = 'stock'; update accounting_provider_modes set shadow_provider = null, shadow_since = null where domain = 'stock';");
      sql("update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");
    });
    // ---- الهجرة 39: فواتير الزبائن تتبع مجال invoices (تفعيل الفواتير قبل الذمم، قرار المالك 2026-12-10) ----
    const v39 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261210200000';");
    const pubSrc = () => sql("select prosrc from pg_proc where oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;");
    const pubAcl = () => sql("select coalesce(proacl::text, '') || '|' || prosecdef::text || '|' || coalesce(array_to_string(proconfig, ','), '') from pg_proc where oid = 'public.accounting_edari_publish_report(text,text,jsonb)'::regprocedure;");
    // مجال الفواتير يجرّ المُصدِرات معه (accounting_provider_modes_validate): تحديث واحد للخمسة كما في الإنتاج.
    const INV_GROUP = "('invoices','print_auto','print_manual','reprint','archive')";
    const invToEdari = () => sql(`update accounting_provider_modes set primary_provider = 'edari', cutover_at = now() - interval '1 minute', approved_by_email = 'owner@test.invalid', approved_at = now() where domain in ${INV_GROUP};`);
    const invToAmeen = () => sql(`update accounting_provider_modes set primary_provider = 'ameen', cutover_at = null, approved_by_email = null, approved_at = null where domain in ${INV_GROUP};`);
    const invPayload = () => ({ report_date: today(), summary: { payloadVersion: 2, provider: "edari", currency: "USD" }, items: [{ name: "زبون", customerGuid: "g1", invoices: [] }] });
    test("الهجرة 39: تشترط 37، وتغيّر سطر المجال وحده في الجسم الحي، والصلاحيات كما هي", () => {
      assert.equal(f37(), "0");
      assert.match(sqlError(invoicesDomain) || "", /migration 37 is not applied/);
      sql(reportPublish);
      const before = pubSrc();
      const acl = pubAcl();
      sql(invoicesDomain);
      assert.equal(v39(), "1");
      const after = pubSrc();
      assert.equal(after, before.replace("when 'customer_invoices' then 'receivables'", "when 'customer_invoices' then 'invoices'"), "سطر واحد فقط");
      assert.notEqual(after, before);
      assert.equal(pubAcl(), acl, "الصلاحيات وsecurity definer وsearch_path كما في 37");
      assert.match(sqlError(invoicesDomain) || "", /already registered/, "التطبيق الثاني يرفض");
      sql("delete from supabase_migrations.schema_migrations where version = '20261210200000';");
      assert.match(sqlError(invoicesDomain) || "", /expected exactly one/, "الجسم الحي ليس جسم 37 ⇒ رفض");
      sql("insert into supabase_migrations.schema_migrations (version, name, statements) values ('20261210200000', 'customer_invoices_follow_invoices_domain', array['x']);");
    });
    test("الهجرة 39: الفواتير تُنشر بمجال invoices والذمم على الأمين؛ الأرصدة والكشف يبقيان على الذمم", () => {
      sql("update accounting_provider_edari_access set read_verified = true, read_method = 'live server', read_evidence = 'test evidence';");
      sql("delete from inventory_reports;");
      toAmeen("receivables");
      assert.match(asWorkerErr(pub("invoices", "customer_invoices", invPayload())) || "", /domain_not_edari: invoices primary is ameen/);
      invToEdari();
      const r = JSON.parse(asWorker(pub("invoices", "customer_invoices", invPayload())));
      assert.deepEqual([r.published, r.domain, r.source], [true, "invoices", "ameen_customer_invoices"]);
      assert.equal(sql("select count(*) || '|' || max(summary ->> 'provider') from inventory_reports where source = 'ameen_customer_invoices';"), "1|edari");
      assert.match(asWorkerErr(pub("receivables", "customer_invoices", invPayload())) || "", /kind_domain_mismatch: customer_invoices belongs to invoices/);
      assert.match(asWorkerErr(pub("receivables", "balances", { report_date: today(), summary: { source: "ameen_customer_balances" }, items: [{ key: "x" }] })) || "", /domain_not_edari: receivables/);
      assert.match(asWorkerErr(pub("receivables", "customer_movements", { report_date: today(), summary: { periodDays: 92, fromDate: "2026-09-01" }, items: [] })) || "", /domain_not_edari: receivables/);
      assert.match(asOwnerErr(pub("invoices", "customer_invoices", invPayload())) || "", /not_a_worker/);
      assert.match(asAnonErr(pub("invoices", "customer_invoices", invPayload())) || "", /permission denied/);
    });
    test("الهجرة 39: التراجع يرفض والمجالان على مزوّدين مختلفين، ثم يعيد جسم 37 حرفياً", () => {
      const src39 = pubSrc();
      assert.match(sqlError(invoicesDomainRollback) || "", /invoices \(edari\) and receivables \(ameen\) are on different providers/);
      assert.equal(pubSrc(), src39);
      invToAmeen();
      const rows = sql("select count(*) from inventory_reports;");
      sql(invoicesDomainRollback);
      assert.equal(v39(), "0");
      assert.equal(pubSrc(), src39.replace("when 'customer_invoices' then 'invoices'", "when 'customer_invoices' then 'receivables'"));
      assert.equal(sql("select count(*) from inventory_reports;"), rows, "لا يُحذف صف منشور");
      assert.match(sqlError(invoicesDomainRollback) || "", /migration 39 is not applied/);
      assert.match(sqlError(invoicesDomain + "\n" + invoicesDomainRollback) || "", /apply file ran in this same session/);
      assert.equal(v39(), "1", "التطبيق باقٍ");
      assert.match(sqlError(invoicesDomainRollback + "\n" + invoicesDomain) || "", /rollback ran in this same session/);
      assert.equal(v39(), "0");
      sql(reportPublishRollback);
      sql("delete from inventory_reports; update accounting_provider_edari_access set read_verified = false, read_method = null, read_evidence = null;");
    });
    // ---- الهجرة 44: مطالبة وبدء أثر في استدعاء واحد (تقليل زمن الطباعة التلقائية) ----
    const v44 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261212201500';");
    const cbSql = (emitter, docId, token, o = {}) => claimSql(emitter, docId, token, o).replace("accounting_emitter_claim(", "accounting_emitter_claim_begin(");
    const guardSrc = () => sql("select prosrc from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure;");
    const ledgerRow = (docId) => sql(`select (confirmed_at is not null)::text || '|' || (effect_started_at is not null)::text || '|' || claim_token from accounting_emitter_ledger where doc_id = lower('${docId}');`);
    test("الهجرة 44: تشترط 37، وتضيف مساراً واحداً للحارس، والصلاحيات للعامل وحده (authenticated)، والتسجيل داخل المعاملة", () => {
      assert.match(sqlError(claimBegin) || "", /migration 37 is not applied/);
      sql(reportPublish);
      const before = guardSrc();
      sql(claimBegin);
      assert.equal(v44(), "1");
      assert.equal(guardSrc(), before.replace("      '/rpc/accounting_emitter_claim',\n", "      '/rpc/accounting_emitter_claim',\n      '/rpc/accounting_emitter_claim_begin',\n"), "سطر واحد فقط");
      assert.match(sqlError(claimBegin) || "", /already registered/);
      assert.equal(sql("select (select prosecdef from pg_proc where proname = 'accounting_emitter_claim_begin')::text || '|' || has_function_privilege('anon', 'public.accounting_emitter_claim_begin(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)', 'execute')::text || '|' || has_function_privilege('authenticated', 'public.accounting_emitter_claim_begin(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)', 'execute')::text || '|' || has_function_privilege('service_role', 'public.accounting_emitter_claim_begin(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)', 'execute')::text;"), "true|false|true|false");
      assert.ok(claimBegin.indexOf("insert into supabase_migrations.schema_migrations") < claimBegin.indexOf("commit;"), "تسجيل الإصدار داخل المعاملة");
      assert.match(asOwnerErr(cbSql("print_auto", "CB-OWN", "token-cb-owner-1")) || "", /not_a_worker/, "غير العامل مرفوض");
      assert.match(asAnonErr(cbSql("print_auto", "CB-ANON", "token-cb-anon-01")) || "", /permission denied/);
    });
    test("الهجرة 44: النتيجة = claim ثم begin_effect نفسيهما: مطالبة وبدء معاً، وعلى المطالبة الثانية لا emit ولا بدء", () => {
      const a = JSON.parse(asWorker(cbSql("print_auto", "CB-1", "token-cb-0001-aa")));
      assert.deepEqual([a.emit, a.reason, a.claim.emit, a.claim.reason, a.begin.go, a.begin.reason], [true, "claimed", true, "claimed", true, "effect_started"]);
      assert.equal(ledgerRow("CB-1"), "false|true|token-cb-0001-aa", "المطالبة وبدء الأثر في المعاملة نفسها");
      const again = JSON.parse(asWorker(cbSql("print_auto", "CB-1", "token-cb-0001-bb")));
      assert.deepEqual([again.emit, again.reason, again.begin], [false, "in_progress", null], "لا emit=true مرتين");
      const same = JSON.parse(asWorker(cbSql("print_auto", "CB-1", "token-cb-0001-aa")));
      assert.deepEqual([same.emit, same.reason], [false, "already_claimed"], "ولا لصاحب الرمز نفسه");
      assert.equal(finishRaw("print_auto", "CB-1", "token-cb-0001-aa", true), "confirmed", "finish كما كان: يؤكد بعد البدء");
      assert.equal(JSON.parse(asWorker(cbSql("print_auto", "CB-1", "token-cb-0001-cc"))).reason, "already_emitted");
      // المنقول والتاريخي وما قبل التحويل وإيقاف المُصدِر: الرفض نفسه، ولا سطر دفتر.
      const mig = JSON.parse(asWorker(cbSql("print_auto", "CB-MIG", "token-cb-mig-0001", { migrated: true })));
      assert.deepEqual([mig.emit, mig.reason], [false, "suppress_migrated"]);
      assert.equal(sql("select count(*) from accounting_emitter_ledger where doc_id = 'cb-mig';"), "0");
      assert.match(asWorkerErr(cbSql("print_auto", "CB-BAD", "short")) || "", /token_required/);
      // مطالبة قديمة غير مؤكدة تبقى in_doubt ولا تُستعاد تلقائياً.
      const old = JSON.parse(asWorker(cbSql("print_auto", "CB-OLD", "token-cb-old-0001")));
      assert.equal(old.emit, true);
      ageClaim("cb-old");
      const stale = JSON.parse(asWorker(cbSql("print_auto", "CB-OLD", "token-cb-old-0002")));
      assert.deepEqual([stale.emit, stale.reason], [false, "in_doubt"]);
      // الدالتان الأصليتان تعملان كما هما بجانبها.
      assert.equal(JSON.parse(claim("print_auto", "CB-ORIG", "token-cb-orig-001")).emit, true);
      assert.equal(JSON.parse(beginEffect("print_auto", "CB-ORIG", "token-cb-orig-001")).go, true);
    });
    test("الهجرة 44: مجال أُطفئ أو مزوّد تغيّر ⇒ لا بدء ولا أثر، وتُحرَّر المطالبة كما تفعل begin_effect اليوم", () => {
      sql("update accounting_provider_modes set primary_provider = 'off' where domain = 'print_auto';");
      const off = JSON.parse(asWorker(cbSql("print_auto", "CB-OFF", "token-cb-off-0001")));
      assert.deepEqual([off.emit, off.reason], [false, "emitter_off"]);
      assert.equal(sql("select count(*) from accounting_emitter_ledger where doc_id = 'cb-off';"), "0");
      sql("update accounting_provider_modes set primary_provider = 'ameen' where domain = 'print_auto';");
      const ok = JSON.parse(asWorker(cbSql("print_auto", "CB-OFF", "token-cb-off-0002")));
      assert.equal(ok.emit, true, "بعد الإعادة يُمنح مرة واحدة");
    });
    test("الهجرة 44: مطالبتان متزامنتان لنفس المستند ⇒ emit واحد فقط", () => {
      const claimFile = path.join(work, "cb-race.sql");
      writeFileSync(claimFile, `\\o /dev/null\n${WORKER}\n\\o\nselect (accounting_emitter_claim_begin('print_auto','ameen','invoice','CB-RACE','sale:wholesale:cb-race','2026-12-01',null,false,'token-cb-race-' || pg_backend_pid()))->>'emit';`);
      const procs = [1, 2, 3, 4].map(() => spawnSync("psql", psqlArgs(claimFile), { encoding: "utf8", env: { ...process.env, PATH: `${pgBin}:${process.env.PATH}` } }));
      const emits = procs.map((x) => x.stdout.trim());
      assert.equal(emits.filter((x) => x === "true").length, 1, `emits: ${emits}`);
      assert.equal(sql("select count(*) from accounting_emitter_ledger where doc_id = 'cb-race';"), "1");
    });
    test("الهجرة 44: التراجع يعيد قائمة الحارس حرفياً ويحذف الدالة ولا يمسّ الدفتر؛ ورفض الجلسة المشتركة", () => {
      const ledgerCount = sql("select count(*) from accounting_emitter_ledger;");
      const withPath = guardSrc();
      assert.match(sqlError(claimBegin + "\n" + claimBeginRollback) || "", /apply file ran in this same session|already registered/);
      sql(claimBeginRollback);
      assert.equal(v44(), "0");
      assert.equal(guardSrc(), withPath.replace("      '/rpc/accounting_emitter_claim_begin',\n", ""));
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_emitter_claim_begin';"), "0");
      assert.equal(sql("select count(*) from accounting_emitter_ledger;"), ledgerCount, "الدفتر كما هو");
      assert.match(sqlError(claimBeginRollback) || "", /migration 44 is not applied/);
      assert.match(sqlError(claimBeginRollback + "\n" + claimBegin) || "", /rollback ran in this same session|not applied/);
      sql(reportPublishRollback);
    });
    // الهجرة 45 (قرار المالك 2026-12-13): استثناء وحيد من «service_role بلا أي صلاحية» — قراءة مؤشر المزامنة فقط.
    const v45 = () => sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213100000';");
    test("الهجرة 45: service_role يقرأ accounting_provider_status وحده، بلا كتابة ولا أي جدول أو دالة أخرى؛ والتراجع يعيد الحال", () => {
      const anonBefore = relLeak("anon");
      const authBefore = sql("select string_agg(relname || ':' || has_table_privilege('authenticated', oid, 'select')::text, ',' order by relname) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname like 'accounting\\_%';");
      const srBefore = relLeak("service_role");
      assert.ok(!srBefore.split(",").includes("accounting_provider_status"), "قبل 45: لا قراءة");
      assert.match(sqlError(providerStatusReadRollback) || "", /migration 45 is not applied/);
      sql(providerStatusRead);
      assert.equal(v45(), "1");
      assert.deepEqual(relLeak("service_role").split(",").filter(Boolean).sort(), [...srBefore.split(",").filter(Boolean), "accounting_provider_status"].sort(), "جدول واحد فقط يُضاف");
      assert.equal(sql("select has_table_privilege('service_role', 'public.accounting_provider_status', 'insert,update,delete,truncate,references,trigger')::text;"), "false", "قراءة فقط");
      assert.equal(sql("set role service_role; select count(*) from public.accounting_provider_status where domain = 'invoices';"), sql("select count(*) from public.accounting_provider_status where domain = 'invoices';"));
      assert.equal(relLeak("anon"), anonBefore, "anon كما هو");
      assert.equal(sql("select string_agg(relname || ':' || has_table_privilege('authenticated', oid, 'select')::text, ',' order by relname) from pg_class where relnamespace = 'public'::regnamespace and relkind = 'r' and relname like 'accounting\\_%';"), authBefore, "authenticated كما هو");
      assert.match(sqlError(providerStatusRead) || "", /already registered/);
      assert.ok(providerStatusRead.indexOf("insert into supabase_migrations.schema_migrations") < providerStatusRead.indexOf("commit;"), "تسجيل الإصدار داخل المعاملة");
      assert.match(sqlError(providerStatusRead + "\n" + providerStatusReadRollback) || "", /apply file ran in this same session|already registered/);
      sql(providerStatusReadRollback);
      assert.equal(v45(), "0");
      assert.equal(relLeak("service_role"), srBefore, "بعد التراجع: كما كان");
      assert.match(sqlError(providerStatusReadRollback + "\n" + providerStatusRead) || "", /rollback ran in this same session|not applied/);
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-accounting-provider-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-accounting-provider-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-accounting-provider-sql: OK");
