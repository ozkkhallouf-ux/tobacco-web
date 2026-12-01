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
  assert.equal(created.length, 19);
});
test("حسم التبديل لا يقبل قرار «مسموح» من المستدعي", () => {
  assert.doesNotMatch(migration, /p_allowed/);
  assert.match(migration, /function public\.accounting_provider_resolve_switch\(p_request_id bigint\)/);
});
test("ملف التراجع يحفظ السجلات قبل الحذف ويشترط توقف المستهلكين", () => {
  const snap = rollback.indexOf("accounting_provider_archive.snapshots (table_name");
  const firstDrop = rollback.search(/^drop /m);
  assert.ok(snap > 0 && firstDrop > snap, "الحفظ يجب أن يسبق أول حذف");
  assert.ok(rollback.indexOf("in access exclusive mode") > 0 && rollback.indexOf("in access exclusive mode") < rollback.indexOf("refusing rollback"), "القفل الحصري قبل أول فحص");
  for (const guard of ["workers still registered", "write lease is held", "unresolved write batch", "unconfirmed emitter claims", "pending switch request", "activity within the last 15 minutes", "stopped from edari"]) {
    assert.ok(rollback.includes(guard), `شرط ناقص: ${guard}`);
  }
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
  const finish = (emitter, docId, token, ok, provider = "ameen") => asWorker(`select accounting_emitter_finish('${emitter}', '${provider}', 'invoice', '${docId}', '${token}', ${ok});`);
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
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-sw-0001');"), "t");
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
      sql("update accounting_emitter_ledger set claimed_at = now() - interval '2 hours' where doc_id = 'doc-rt';");
      assert.match(claim("print_auto", "DOC-RT", "token-rt-0001", { stale: 60 }), /"emit": false, "reason": "in_doubt"/);
      assert.match(asWorkerErr("select accounting_emitter_claim('print_auto','ameen','invoice','DOC-RT','k','2026-12-01',null,false,null);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_emitter_finish('print_auto','ameen','invoice','DOC-RT',null,true);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_emitter_claim('print_auto',null,'invoice','DOC-RT','k','2026-12-01',null,false,'token-rt-0002');") || "", /invalid_provider/);
      assert.equal(finish("print_auto", "DOC-RT", "token-rt-0001", true), "confirmed", "العامل الذي أتمّ الأثر يؤكده");
    });
    test("طُبع ثم مات العامل قبل التأكيد ⇒ in_doubt بلا إعادة تلقائية، والمصالحة بدليل تحسم", () => {
      assert.match(claim("print_auto", "DOC-S", "token-s-0001"), /"emit": true/);
      sql("update accounting_emitter_ledger set claimed_at = now() - interval '2 hours' where doc_id = 'doc-s';");
      assert.match(claim("print_auto", "DOC-S", "token-s-0002", { stale: 60 }), /in_doubt/);
      assert.match(claim("print_auto", "DOC-S", "token-s-0003", { stale: 86400 }), /in_progress/);
      assert.equal(asOwner("select count(*) from accounting_emitter_ledger where doc_id = 'doc-s' and claim_token = 'token-s-0001';"), "1", "لا استعادة صامتة");
      assert.match(asStaffErr("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','سجل الطابعة يثبت الطباعة');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','قصير');") || "", /check constraint/);
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-S','emitted','سجل الطابعة 14:02 يثبت الطباعة');"), "emitted");
      assert.match(claim("print_auto", "DOC-S", "token-s-0004"), /already_emitted/);
      assert.match(claim("print_auto", "DOC-T", "token-t-0001"), /"emit": true/);
      assert.equal(asOwner("select accounting_emitter_reconcile('print_auto','ameen','invoice','DOC-T','not_emitted','طابور الطابعة فارغ ولا ورقة');"), "not_emitted");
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
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-ameen-1');"), "t");
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('stock','ameen','token-ameen-3');") || "", /not_a_write_domain/);
    });
    test("دفعة كتابة: تُفتح بالسياج الحي فقط، ولا يُحرَّر القفل قبل إغلاقها", () => {
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-b1-0001');"));
      assert.match(asWorkerErr(`select accounting_write_batch_begin('prices_write','token-b1-0001', ${l.fence + 1}, 'batch-x', 3);`) || "", /lease_lost/);
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-b1-0001', ${l.fence}, 'batch-1', 3);`);
      assert.match(asWorkerErr("select accounting_provider_release_write_lease('prices_write','token-b1-0001');") || "", /batch_unfinished/);
      assert.equal(asWorker(`select accounting_write_batch_finish(${b}, 'token-b1-0001', 'verified');`), "verified");
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-b1-0001');"), "t");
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
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-old-0001');"), "f");
      // انتهت المهلة أثناء الكتابة (بلا كسر): التحقق لا يُعدّ موثوقاً ⇒ in_doubt.
      const b2 = asWorker(`select accounting_write_batch_begin('prices_write','token-new-0001', ${n2.fence}, 'batch-new', 2);`);
      sql("update accounting_write_leases set expires_at = now() - interval '1 second' where domain = 'prices_write';");
      assert.equal(asWorker(`select accounting_write_batch_finish(${b2}, 'token-new-0001', 'verified');`), "verified:lease_lost");
      assert.equal(asOwner(`select status from accounting_write_batches where id = ${b2};`), "in_doubt");
      asOwner(`select accounting_write_batch_reconcile(${b2}, 'applied', 'قراءة لاحقة مطابقة للدفعة');`);
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-new-0001');"), "t");
    });

    test("NULL في الرمز أو السياج مرفوض صراحةً في كل دوال القفل والدفعات", () => {
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('prices_write','ameen',null);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_provider_acquire_write_lease('prices_write',null,'token-nl-0001');") || "", /invalid_holder/);
      const l = JSON.parse(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-nl-0001');"));
      assert.match(asWorkerErr("select accounting_write_batch_begin('prices_write',null, " + l.fence + ", 'b', 1);") || "", /token_required/);
      assert.match(asWorkerErr("select accounting_write_batch_begin('prices_write','token-nl-0001', null, 'b', 1);") || "", /fence_required/);
      const b = asWorker(`select accounting_write_batch_begin('prices_write','token-nl-0001', ${l.fence}, 'b-nl', 1);`);
      assert.match(asWorkerErr(`select accounting_write_batch_finish(${b}, null, 'verified');`) || "", /token_required/);
      assert.match(asWorkerErr("select accounting_provider_release_write_lease('prices_write', null);") || "", /token_required/);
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
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-mm-0001');"), "t");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-mm-0002');"), /write_batch_unreconciled/);
      assert.match(resolve(request("'prices_write','off'")), /write_batch_unresolved/);
      assert.equal(asOwner(`select accounting_write_batch_reconcile(${b}, 'applied', 'صُحّحت الأسعار يدوياً وطابقت');`), "reconciled_applied");
      assert.match(asWorker("select accounting_provider_acquire_write_lease('prices_write','ameen','token-mm-0002');"), /"granted": true/);
      assert.equal(asWorker("select accounting_provider_release_write_lease('prices_write','token-mm-0002');"), "t");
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
    test("الانتقال إلى الإداري: 7 أيام ظل نظيفة من نتائج المقارن المخزّنة، لا من المستدعي", () => {
      assert.match(resolve(request("'invoices','ameen','edari'")), /applied/);
      const cut = "now() + interval '1 minute'";
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /no_shadow_period/);
      sql("update accounting_provider_modes set shadow_since = now() - interval '8 days' where domain = 'invoices';");
      sql("insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, total_diffs, run_at) select 'invoices','ameen','edari', 0, now() - k * interval '1 day' from generate_series(0, 5) k;");
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /shadow_not_clean_enough/);
      sql("insert into accounting_shadow_compare_runs (domain, primary_provider, shadow_provider, total_diffs, run_at) values ('invoices','ameen','edari', 2, now() - interval '6 days');");
      assert.match(resolve(request(`'invoices','edari',null, ${cut}`)), /unexplained_diffs/);
      sql("update accounting_shadow_compare_runs set total_diffs = 0 where total_diffs > 0;");
      // مستند أمين صدر قبل التبديل بالمفتاح المحاسبي نفسه الذي سيحمله في الإداري.
      assert.match(claim("print_auto", "AMEEN-GUID-900", "token-x-0900", { key: "sale:wholesale:900:2026-12-02", date: "2026-12-02" }), /"emit": true/);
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
      assert.match(claim("print_auto", "E-900", "token-y-0006", { provider: "edari", created: after, date: "2026-12-02", key: "sale:wholesale:900:2026-12-02" }), /already_emitted_other_provider/);
      assert.match(claim("print_auto", "E-14", "token-y-0007", { provider: "edari", created: after, date: day }), /"emit": true/);
      finish("print_auto", "E-14", "token-y-0007", true, "edari");
      assert.ok(cutIso.endsWith("Z"));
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
    test("إيقاف الإداري طارئاً: بحسم عادي بلا دليل عودة ولا انتظار الجاري، أو بقرار المالك وحده", () => {
      // تيليغرام ينتقل إلى الإداري (يتبع فترة الفواتير)، ثم يُوقف بحسم عادي ومطالبة جارية قائمة.
      const t = request("'telegram','edari',null, now() + interval '1 minute'");
      assert.match(resolve(t), /cutover_not_reached/);
      ripen(t);
      assert.match(resolve(t), /applied/);
      const tCut = asOwner("select cutover_at from accounting_provider_modes where domain='telegram';");
      const after = asOwner("select to_char((cutover_at + interval '1 hour') at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from accounting_provider_modes where domain='telegram';");
      const day = asOwner("select ((cutover_at + interval '1 hour') at time zone 'Asia/Damascus')::date from accounting_provider_modes where domain='telegram';");
      assert.match(claim("telegram", "E-T1", "token-tg-0001", { provider: "edari", created: after, date: day }), /"emit": true/);
      assert.match(resolve(request("'telegram','off'")), /"status": "applied"/);
      assert.equal(asOwner("select primary_provider || '/' || off_from_provider || '/' || (cutover_at = '" + tCut + "')::text from accounting_provider_modes where domain='telegram';"), "off/edari/true");
      assert.equal(finish("telegram", "E-T1", "token-tg-0001", true, "edari"), "confirmed", "الجاري يُغلق بعد الإطفاء");
      assert.match(claim("telegram", "E-T2", "token-tg-0002", { provider: "edari", created: after, date: day }), /emitter_off/);
      // المالك وحده يطفئ الفواتير ومُصدِراتها من الإداري، ويُلغي الطلب المعلّق عليها.
      const pend = request("'invoices','edari','ameen'");
      assert.match(asWorkerErr("select accounting_provider_emergency_off('invoices','الإداري يعطي أرقاماً خاطئة الآن');") || "", /not_allowed/);
      assert.match(asOwnerErr("select accounting_provider_emergency_off('invoices','قصير');") || "", /reason_required/);
      assert.match(asOwner("select accounting_provider_emergency_off('site','الإداري يعطي أرقاماً خاطئة الآن');"), /not_on_edari/);
      assert.match(asOwner("select accounting_provider_emergency_off('invoices','الإداري يعطي أرقاماً خاطئة الآن');"), /"status": "off"/);
      assert.equal(asOwner("select string_agg(domain || '=' || primary_provider || '/' || coalesce(off_from_provider, '-'), ',' order by domain) from accounting_provider_modes where domain in ('invoices','print_auto','print_manual','reprint','archive');"),
        "archive=off/edari,invoices=off/edari,print_auto=off/edari,print_manual=off/edari,reprint=off/edari");
      assert.equal(asOwner(`select status from accounting_provider_switch_requests where id = ${pend};`), "cancelled");
      assert.equal(asOwner("select count(*) from accounting_provider_modes_audit where note like 'emergency_off:%';"), "5");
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
      asWorker("select accounting_provider_record_rollback_check('invoices', 11, 0, now() + interval '1 second', now());");
      asWorker("select accounting_provider_report_status('invoices','edari','ok', now(), null);");
      assert.match(resolve(request("'invoices','ameen'")), /"status": "applied"/);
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
      assert.equal(tables.length, 13);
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
      sql("insert into accounting_emitter_ledger (emitter, provider, doc_type, doc_id, doc_key, doc_date, claim_token) values ('archive','ameen','invoice','rb-1','rb-1','2026-12-01','token-rb-0002');");
      assert.match(sqlError(rollback) || "", /unconfirmed emitter claims/);
      sql("update accounting_emitter_ledger set confirmed_at = now() where doc_id = 'rb-1';");
      assert.match(sqlError(rollback) || "", /activity within the last 15 minutes/);
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace and relkind = 'r';"), "13");
    });
    // كل السجلات «قديمة» (المستهلكون متوقفون منذ ساعة).
    const ageAll = () => sql(`update accounting_provider_status set updated_at = now() - interval '1 hour';
           update accounting_emitter_ledger set claimed_at = now() - interval '1 hour', confirmed_at = now() - interval '1 hour';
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
      assert.equal(sql("select count(*) from pg_class where relname like 'accounting\\_%' and relnamespace = 'public'::regnamespace and relkind = 'r';"), "13");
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
      assert.equal(sql("select count(*) from accounting_provider_archive.snapshots;"), "13");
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
      assert.equal(sql("select count(*) from accounting_provider_archive.snapshots;"), "13", "السجلات المحفوظة تبقى بعد إعادة التطبيق");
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
