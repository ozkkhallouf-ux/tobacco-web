#!/usr/bin/env node
// فحص هجرات منظومة الرقابة المقترحة (52+) على Postgres مؤقت معزول: initdb في مجلد مؤقت، مقبس محلي،
// بلا شبكة وبلا بيانات إنتاج. بيئة Supabase مصغّرة (أدوار anon/authenticated/service_role بامتيازات Supabase
// الافتراضية، auth.uid()/auth.jwt() من request.jwt.claims، is_owner، عامل المحاسبة وحارسه، notify_telegram
// يكتب في جدول وهمي) ثم: تطبيق الهجرات بالترتيب، فحوص الأمان والسلوك لكل مشروع، ثم العودة بالترتيب العكسي.
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${String(e && e.message).split("\n").slice(0, 6).join("\n     ")}`); }
};

const MIGRATIONS = [
  ["52", "supabase/proposed/52-control-audit-trail.sql", "supabase/proposed/52-control-audit-trail-rollback.sql"],
  ["53", "supabase/proposed/53-control-sales-compliance.sql", "supabase/proposed/53-control-sales-compliance-rollback.sql"],
  ["54", "supabase/proposed/54-control-payment-promises.sql", "supabase/proposed/54-control-payment-promises-rollback.sql"],
  ["55", "supabase/proposed/55-control-cash-forecast.sql", "supabase/proposed/55-control-cash-forecast-rollback.sql"],
  ["56", "supabase/proposed/56-control-profitability.sql", "supabase/proposed/56-control-profitability-rollback.sql"]
].filter(([, f]) => existsSync(f));

test("الهجرات المقترحة: لا تطبيق على الإنتاج ولا حذف لجداول قائمة ولا تعديل أوضاع المزوّد", () => {
  for (const [no, file, rb] of MIGRATIONS) {
    assert.ok(existsSync(rb), `${no}: ملف العودة مفقود`);
    const code = readFileSync(file, "utf8").replace(/^\s*--.*$/gm, "");
    assert.doesNotMatch(code, /^\s*(drop|truncate)\s+(table|schema)\s/im, `${no}: لا drop/truncate في التطبيق`);
    assert.doesNotMatch(code, /accounting_provider_modes\s+set|update\s+public\.accounting_provider_modes/i, `${no}: لا تعديل أوضاع`);
    assert.doesNotMatch(code, /update\s+public\.(approved_price_items|customer_credit_limits|item_costs|inventory_reports)\b/i, `${no}: لا تعديل لبيانات قائمة`);
    assert.doesNotMatch(code, /cron\.schedule/i, `${no}: لا جدولة (التفعيل بقرار المالك)`);
    assert.match(readFileSync(file, "utf8"), /\*\*مقترح، غير مطبَّق\*\*/, `${no}: يجب أن يعلن أنه مقترح`);
    assert.ok(!existsSync(`supabase/migrations/${no}`), `${no}: لا نسخة في migrations`);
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

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema auth; create schema supabase_migrations; create schema private;
create table supabase_migrations.schema_migrations (version text primary key, name text, statements text[]);
create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
create function auth.uid() returns uuid language sql stable as $$ select nullif(auth.jwt() ->> 'sub', '')::uuid $$;
grant usage on schema public, auth to anon, authenticated, service_role;
grant execute on all functions in schema auth to anon, authenticated, service_role;
alter default privileges in schema public grant all on tables to anon, authenticated, service_role;
alter default privileges in schema public grant all on sequences to anon, authenticated, service_role;
alter default privileges in schema public grant all on functions to anon, authenticated, service_role;
create function public.is_owner() returns boolean language sql stable security invoker set search_path = public, pg_temp
  as $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) = 'owner' $$;
create function public.is_staff() returns boolean language sql stable as $$ select auth.uid() is not null $$;
create table public.accounting_provider_workers (user_id uuid primary key);
create function public.accounting_provider_assert_worker() returns text language plpgsql stable security definer set search_path = '' as $$
begin
  if auth.uid() is null or lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker'
     or not exists (select 1 from public.accounting_provider_workers w where w.user_id = auth.uid()) then
    raise exception 'not_a_worker' using errcode = '42501';
  end if;
  return lower(coalesce(auth.jwt() ->> 'email', ''));
end; $$;
create function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $$
declare
  v_claims jsonb;
  v_path text;
begin
  v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_edari_price_feed',
      '/rpc/edari_price_sync_pending',
      '/rpc/accounting_edari_publish_report']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501';
end; $$;
create table public.fake_telegram (id serial primary key, event_type text, message text, dedupe_key text);
create function public.notify_telegram(p_event_type text, p_message text, p_dedupe_key text default null, p_dedupe_minutes int default 60)
  returns void language sql security definer as $$ insert into public.fake_telegram (event_type, message, dedupe_key) values (p_event_type, p_message, p_dedupe_key) $$;
create table public.customer_credit_limits (customer_guid text primary key, credit_limit numeric);
create table public.price_change_log (id bigint generated always as identity primary key, item_key text, item_name text, old_price numeric, new_price numeric, changed_at timestamptz not null default now());
insert into public.accounting_provider_workers values ('00000000-0000-0000-0000-00000000aaaa');
`;

const OWNER = { sub: "00000000-0000-0000-0000-000000000001", role: "authenticated", app_metadata: { role: "owner" } };
const STAFF = { sub: "00000000-0000-0000-0000-000000000002", role: "authenticated", app_metadata: { role: "staff" } };
const WORKER = { sub: "00000000-0000-0000-0000-00000000aaaa", role: "authenticated", app_metadata: { role: "accounting_worker" } };
const FAKE_WORKER = { sub: "00000000-0000-0000-0000-00000000bbbb", role: "authenticated", app_metadata: { role: "accounting_worker" } };

function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "control-sql-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const run = (b, args, opts = {}) => spawnSync(bin(b), args, { encoding: "utf8", ...opts });
  let started = false;
  try {
    const init = run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
    assert.equal(init.status, 0, init.stderr);
    writeFileSync(path.join(work, "sock.keep"), "");
    spawnSync("mkdir", ["-p", sock]);
    const st = run("pg_ctl", ["-D", data, "-o", `-k ${sock} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
    assert.equal(st.status, 0, st.stderr + readLog());
    started = true;
    const psql = (sql, { claims = null, role = null, expectError = false } = {}) => {
      const pre = [
        claims ? `set request.jwt.claims = '${JSON.stringify(claims).replace(/'/g, "''")}';` : "",
        role ? `set role ${role};` : ""
      ].join("\n");
      const r = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-X", "-q", "-At", "-c", `${pre}\n${sql}`]);
      if (expectError) {
        assert.notEqual(r.status, 0, `كان يُتوقع خطأ:\n${sql.slice(0, 200)}`);
        return r.stderr;
      }
      assert.equal(r.status, 0, `${r.stderr}\n${sql.slice(0, 300)}`);
      return r.stdout.trim();
    };
    const psqlFile = (file, opts = {}) => {
      const r = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-X", "-q", "-f", file]);
      if (opts.expectError) { assert.notEqual(r.status, 0, `${file} كان يجب أن يُرفض`); return r.stderr; }
      assert.equal(r.status, 0, `${file}: ${r.stderr}`);
      return r.stdout;
    };
    const asOwner = (sql, o = {}) => psql(sql, { claims: OWNER, role: "authenticated", ...o });
    const asStaff = (sql, o = {}) => psql(sql, { claims: STAFF, role: "authenticated", ...o });
    const asAnon = (sql, o = {}) => psql(sql, { claims: { role: "anon" }, role: "anon", ...o });
    const asWorker = (sql, o = {}) => psql(sql, { claims: WORKER, role: "authenticated", ...o });
    const asService = (sql, o = {}) => psql(sql, { claims: { role: "service_role" }, role: "service_role", ...o });
    const ctx = { psql, psqlFile, asOwner, asStaff, asAnon, asWorker, asService, FAKE_WORKER };

    psql(STUB);
    for (const [no, file] of MIGRATIONS) {
      test(`${no}: تُطبَّق على قاعدة نظيفة وتسجّل نسختها`, () => { psqlFile(file); });
      test(`${no}: إعادة التطبيق مرفوضة (حارس)`, () => { psqlFile(file, { expectError: true }); });
    }
    for (const [no] of MIGRATIONS) {
      const suite = SUITES[no];
      if (suite) suite(ctx);
    }
    for (const [no, , rb] of [...MIGRATIONS].reverse()) {
      test(`${no}: العودة تعمل وتزيل كل كائناتها`, () => {
        psqlFile(rb);
        const left = psql(`select count(*) from supabase_migrations.schema_migrations where name = '${MIG_NAMES[no]}'`);
        assert.equal(left, "0");
      });
    }
    test("بعد العودة الكاملة: لا كائن control_ ولا مسار control في حارس العامل", () => {
      assert.equal(psql("select count(*) from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relname like 'control\\_%'"), "0");
      assert.equal(psql("select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname like 'control\\_%'"), "0");
      assert.equal(psql("select position('/rpc/control_' in prosrc) from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure"), "0");
    });
    test("إعادة التطبيق بعد العودة تعمل (دورة كاملة ثانية)", () => {
      for (const [, file] of MIGRATIONS) psqlFile(file);
      for (const [, , rb] of [...MIGRATIONS].reverse()) psqlFile(rb);
    });
  } catch (e) {
    failed += 1;
    results.push(`  ❌ بيئة Postgres: ${e && e.message}\n${readLog()}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
  function readLog() {
    try { return readFileSync(path.join(work, "log"), "utf8").slice(-1500); } catch { return ""; }
  }
}

const MIG_NAMES = {
  52: "control_audit_trail", 53: "control_sales_compliance", 54: "control_payment_promises",
  55: "control_cash_forecast", 56: "control_profitability"
};

const hex = (n) => n.toString(16).padStart(64, "0");
const ev = (n, extra = {}) => ({
  eventKey: hex(n), docKind: "invoice", docKey: `invoice:${n}`, docNumber: String(n), docDate: "2026-12-16", partyId: "501", partyName: "زبون وهمي",
  eventType: "price_change", tags: ["price_change"], severity: "high", fromVersion: 1, toVersion: 2, fromHash: hex(1), toHash: hex(2),
  changes: { changed: [], added: [], removed: [], rowChanged: [{ id: "1", changes: [{ field: "price", old: 5.5, new: 5 }] }] },
  amountUsd: 250, impactUsd: -25, detectedAt: "2026-12-17T08:00:00Z", occurredAt: null, occurredEvidence: "not_available_in_source",
  windowFrom: "2026-12-17T07:55:00Z", windowTo: "2026-12-17T08:00:00Z", actor: null, actorEvidence: "not_available_in_source", ...extra
});
const lit = (v) => `'${JSON.stringify(v).replace(/'/g, "''")}'::jsonb`;

const SUITES = {
  52({ psql, asOwner, asStaff, asAnon, asWorker, asService, FAKE_WORKER }) {
    test("52: العامل وحده يدخل الأحداث؛ موظف/مجهول/عامل غير مسجّل مرفوضون", () => {
      const batch = lit({ events: [ev(10), ev(11, { severity: "critical", eventType: "deleted", tags: ["deleted"] })] });
      const out = JSON.parse(asWorker(`select public.control_ingest_batch('audit_events', ${batch})`));
      assert.equal(out.inserted, 2);
      assert.match(asStaff(`select public.control_ingest_batch('audit_events', ${batch})`, { expectError: true }), /not_a_worker/);
      assert.match(asAnon(`select public.control_ingest_batch('audit_events', ${batch})`, { expectError: true }), /permission denied|not_a_worker/);
      assert.match(psql(`select public.control_ingest_batch('audit_events', ${batch})`, { claims: FAKE_WORKER, role: "authenticated", expectError: true }), /not_a_worker/);
    });
    test("52: منع التكرار — إعادة إرسال الدفعة نفسها لا تضيف شيئاً ولا تنبيهاً", () => {
      const out = JSON.parse(asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events: [ev(10), ev(11)] })})`));
      assert.equal(out.inserted, 0);
      assert.equal(out.duplicates, 2);
      assert.equal(psql("select count(*) from public.control_alert_outbox"), "2");
    });
    test("52: لا ادعاء — موظف أو وقت حدوث بلا دليل مرفوضان في القاعدة", () => {
      asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events: [ev(12, { actor: "user7" })] })})`, { expectError: true });
      asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events: [ev(13, { occurredAt: "2026-12-17T07:00:00Z" })] })})`, { expectError: true });
    });
    test("52: السجل غير قابل للتعديل ولا للحذف ولا للتفريغ حتى من service_role والمالك", () => {
      assert.match(psql("update public.control_audit_events set severity = 'low'", { expectError: true }), /immutable/);
      assert.match(psql("delete from public.control_audit_events", { expectError: true }), /immutable/);
      assert.match(psql("truncate public.control_audit_events cascade", { expectError: true }), /immutable/);
      asService("update public.control_audit_events set severity = 'low'", { expectError: true });
      asOwner("delete from public.control_audit_events", { expectError: true });
      asOwner("insert into public.control_audit_reviews (event_id, status, reviewer) values (1, 'approved', gen_random_uuid())", { expectError: true });
    });
    test("52: القراءة للمالك وحده (RLS والدوال)", () => {
      assert.equal(asOwner("select count(*) from public.control_audit_events"), "2");
      assert.equal(asStaff("select count(*) from public.control_audit_events"), "0");
      asAnon("select count(*) from public.control_audit_events", { expectError: true });
      assert.match(asStaff("select public.control_audit_list('{}'::jsonb, 10, 0)", { expectError: true }), /owner_only/);
      asAnon("select public.control_audit_list('{}'::jsonb, 10, 0)", { expectError: true });
      // الدوال الداخلية غير متاحة حتى بامتيازات Supabase الافتراضية
      asAnon(`select public.control_ingest_audit_events(${lit({ events: [] })})`, { expectError: true });
      asStaff(`select public.control_enqueue_alert('x1x', 'audit', 'high', 't', 'b', null)`, { expectError: true });
    });
    test("52: البحث والتصفية والمراجعة append-only بلا تعديل الحدث", () => {
      const all = JSON.parse(asOwner("select public.control_audit_list('{}'::jsonb, 10, 0)"));
      assert.equal(all.total, 2);
      const crit = JSON.parse(asOwner(`select public.control_audit_list(${lit({ severities: ["critical"] })}, 10, 0)`));
      assert.equal(crit.total, 1);
      const party = JSON.parse(asOwner(`select public.control_audit_list(${lit({ party: "وهمي" })}, 10, 0)`));
      assert.equal(party.total, 2);
      const id = crit.rows[0].id;
      asOwner(`select public.control_audit_review(${id}, 'escalated', 'ملاحظة إدارية وهمية')`);
      asOwner(`select public.control_audit_review(${id}, 'approved', 'اعتماد')`);
      const after = JSON.parse(asOwner(`select public.control_audit_list(${lit({ reviewStatus: "approved" })}, 10, 0)`));
      assert.equal(after.total, 1);
      const detail = JSON.parse(asOwner(`select public.control_audit_detail(${id})`));
      assert.equal(detail.reviews.length, 2);
      assert.equal(detail.event.severity, "critical", "الحدث الأصلي لم يتغير");
      asOwner(`select public.control_audit_review(${id}, 'deleted', '')`, { expectError: true });
    });
    test("52: النسخ التاريخية — تكرار متطابق يُتجاوز، وتعارض البصمة لا يكتب فوق التاريخ وينبّه", () => {
      const v = (version, h) => ({ docKey: "invoice:10", version, hash: hex(h), doc: { kind: "invoice" }, observedAt: "2026-12-17T08:00:00Z" });
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('doc_versions', ${lit({ versions: [v(1, 1), v(2, 2)] })})`)).inserted, 2);
      const again = JSON.parse(asWorker(`select public.control_ingest_batch('doc_versions', ${lit({ versions: [v(1, 1), v(2, 9)] })})`));
      assert.deepEqual([again.inserted, again.duplicates, again.conflicts], [0, 1, 1]);
      assert.equal(psql(`select doc_hash from public.control_doc_versions where doc_key = 'invoice:10' and version = 2`), hex(2));
      assert.equal(psql("select count(*) from public.control_alert_outbox where dedupe_key like 'versions-conflict:%'"), "1");
    });
    test("52: التنبيهات مطفأة افتراضياً — التفريغ لا يرسل شيئاً لتيليغرام", () => {
      const r = JSON.parse(asOwner("select public.control_alerts_flush()"));
      assert.equal(r.reason, "alerts_disabled");
      assert.equal(psql("select count(*) from public.fake_telegram"), "0");
      assert.equal(psql("select count(*) from public.control_alert_outbox where status = 'pending'"), "3");
    });
    test("52: بعد تفعيل المالك فقط — رسالة موجزة واحدة، ولا تُعاد الإرسال", () => {
      asStaff("select public.control_settings_set(true, null, null)", { expectError: true });
      asOwner("select public.control_settings_set(true, null, null)");
      const r = JSON.parse(asOwner("select public.control_alerts_flush()"));
      assert.equal(r.sent, 3);
      assert.equal(psql("select count(*) from public.fake_telegram"), "1");
      assert.match(psql("select message from public.fake_telegram"), /رقابة OZK/);
      assert.equal(JSON.parse(asOwner("select public.control_alerts_flush()")).sent, 0);
      asOwner("select public.control_settings_set(false, null, null)");
    });
    test("52: نوع إدخال مجهول أو دفعة تالفة مرفوضة", () => {
      assert.match(asWorker(`select public.control_ingest_batch('drop_tables', ${lit({})})`, { expectError: true }), /unknown_kind/);
      asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events: "x" })})`, { expectError: true });
      asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events: [ev(14, { severity: "fatal" })] })})`, { expectError: true });
    });
    test("52: حارس طلبات العامل يسمح بمسار الرقابة وحده الجديد", () => {
      const ok = psql(`set request.jwt.claims = '${JSON.stringify(WORKER)}'; set request.method = 'POST'; set request.path = '/rpc/control_ingest_batch'; select public.accounting_worker_request_guard();`);
      assert.equal(ok, "");
      psql(`set request.jwt.claims = '${JSON.stringify(WORKER)}'; set request.method = 'POST'; set request.path = '/rpc/control_audit_list'; select public.accounting_worker_request_guard();`, { expectError: true });
    });
  },

  53({ psql, asOwner, asStaff, asAnon, asWorker, asService }) {
    const fd = (n, extra = {}) => ({
      findingKey: hex(1000 + n), type: "below_approved", typeLabel: "أقل من السعر المعتمد", classification: "confirmed", severity: "high",
      docKey: `invoice:${n}`, lineId: "1", docNumber: String(n), date: "2026-12-15", channel: "wholesale", partyId: "501", partyName: "زبون وهمي",
      itemId: "11", itemName: "مادة وهمية", groupId: "1", groupName: "مجموعة وهمية", currency: "USD", qty: 5,
      actualUnitUsd: 10.5, expectedUnitUsd: 11, deviationPct: -4.55, impactUsd: -2.5, reason: "اختبار", recurring: false, recurringCount: 1, posted: true, ...extra
    });
    const ingest = (findings, at = "2026-12-17T09:00:00Z") => JSON.parse(asWorker(`select public.control_ingest_batch('sales_findings', ${lit({ observedAt: at, findings })})`));
    test("53: العامل وحده يدخل المخالفات؛ missing_cost لا تُخزَّن؛ المؤكد العالي ينبّه مرة واحدة", () => {
      const before = Number(psql("select count(*) from public.control_alert_outbox where domain = 'sales'"));
      const out = ingest([fd(1), fd(2, { classification: "possible" }), fd(3, { type: "missing_cost", classification: "insufficient_data", severity: "info" })]);
      assert.equal(out.inserted, 2);
      assert.equal(out.alertsQueued, 1);
      assert.equal(Number(psql("select count(*) from public.control_alert_outbox where domain = 'sales'")) - before, 1);
      assert.match(asStaff(`select public.control_ingest_batch('sales_findings', ${lit({ observedAt: "2026-12-17T09:00:00Z", findings: [fd(4)] })})`, { expectError: true }), /not_a_worker/);
    });
    test("53: إعادة الإرسال تحدّث القيم ولا تكرر الصف ولا التنبيه", () => {
      const out = ingest([fd(1, { impactUsd: -3 }), fd(2, { classification: "possible" })], "2026-12-17T09:05:00Z");
      assert.equal(out.inserted, 0);
      assert.equal(out.updated, 2);
      assert.equal(psql("select impact_usd from public.control_sales_findings where finding_key = '" + hex(1001) + "'"), "-3");
      assert.equal(psql("select count(*) from public.control_alert_outbox where domain = 'sales'"), "1");
    });
    test("53: نهاية تقييم كامل تجعل غير المرئي cleared (بلا حذف)؛ تقييم ناقص لا يلمس شيئاً", () => {
      ingest([fd(1)], "2026-12-17T09:10:00Z");
      const partial = JSON.parse(asWorker(`select public.control_ingest_batch('sales_scope', ${lit({ observedAt: "2026-12-17T09:10:00Z", fromDay: "2026-11-17", complete: false })})`));
      assert.equal(partial.cleared, 0);
      const full = JSON.parse(asWorker(`select public.control_ingest_batch('sales_scope', ${lit({ observedAt: "2026-12-17T09:10:00Z", fromDay: "2026-11-17", complete: true })})`));
      assert.equal(full.cleared, 1);
      assert.equal(psql("select count(*) from public.control_sales_findings"), "2");
      assert.equal(psql("select status from public.control_sales_findings where finding_key = '" + hex(1002) + "'"), "cleared");
      // ظهورها مجدداً يعيدها نشطة
      ingest([fd(2, { classification: "possible" })], "2026-12-17T09:15:00Z");
      assert.equal(psql("select status from public.control_sales_findings where finding_key = '" + hex(1002) + "'"), "active");
    });
    test("53: لا حذف ولا تفريغ للمخالفات؛ المراجعات append-only", () => {
      psql("delete from public.control_sales_findings", { expectError: true });
      psql("truncate public.control_sales_findings cascade", { expectError: true });
      asOwner("update public.control_sales_findings set impact_usd = 0", { expectError: true });
      asOwner(`select public.control_sales_review('${hex(1001)}', 'reviewed', 'ملاحظة')`);
      psql("update public.control_sales_reviews set note = 'x'", { expectError: true });
      psql("delete from public.control_sales_reviews", { expectError: true });
    });
    test("53: الاستثناء المعتمد يغيّر التصنيف عند القراءة ويخرج من الأثر؛ الإلغاء يعيده؛ لا حذف للاستثناء", () => {
      const s0 = JSON.parse(asOwner("select public.control_sales_summary('{}'::jsonb)"));
      assert.equal(s0.confirmedImpactUsd, -2.5);
      assert.equal(s0.possibleImpactUsd, -2.5);
      asOwner(`select public.control_sales_exception_add(${lit({ label: "عرض وهمي", itemId: "11", validFrom: "2026-12-01" })})`, { expectError: false });
      // استثناء بلا نطاق مرفوض، ونوع مجهول مرفوض
      asOwner(`select public.control_sales_exception_add(${lit({ label: "بلا نطاق" })})`, { expectError: true });
      asOwner(`select public.control_sales_exception_add(${lit({ label: "نوع", itemId: "11", types: ["drop"] })})`, { expectError: true });
      const id = asOwner("select max(id) from public.control_sales_exceptions");
      const list = JSON.parse(asOwner(`select public.control_sales_list(${lit({ classification: "approved_exception" })}, 50, 0)`));
      assert.equal(list.total, 2);
      assert.equal(String(list.rows[0].exception_id), id);
      const s1 = JSON.parse(asOwner("select public.control_sales_summary('{}'::jsonb)"));
      assert.equal(s1.confirmedImpactUsd, 0);
      assert.equal(s1.dims.class.find((x) => x.key === "approved_exception").count, 2);
      assert.equal(asOwner(`select public.control_sales_exception_revoke(${id})`), "t");
      assert.equal(asOwner(`select public.control_sales_exception_revoke(${id})`), "f");
      psql(`update public.control_sales_exceptions set item_id = '99' where id = ${id}`, { expectError: true });
      psql(`delete from public.control_sales_exceptions where id = ${id}`, { expectError: true });
      const s2 = JSON.parse(asOwner("select public.control_sales_summary('{}'::jsonb)"));
      assert.equal(s2.confirmedImpactUsd, -2.5);
    });
    test("53: الاستثناء محصور بنطاقه وصلاحيته (زبون آخر أو تاريخ خارج النافذة لا يُستثنى)", () => {
      asOwner(`select public.control_sales_exception_add(${lit({ label: "زبون آخر", partyId: "999" })})`);
      asOwner(`select public.control_sales_exception_add(${lit({ label: "منتهٍ", itemId: "11", validFrom: "2026-01-01", validTo: "2026-01-31" })})`);
      const list = JSON.parse(asOwner(`select public.control_sales_list(${lit({ classification: "approved_exception" })}, 50, 0)`));
      assert.equal(list.total, 0);
    });
    test("53: القراءة والدوال للمالك وحده؛ الموظف والمجهول مرفوضان", () => {
      assert.match(asStaff("select public.control_sales_list('{}'::jsonb, 10, 0)", { expectError: true }), /owner_only/);
      asAnon("select public.control_sales_summary('{}'::jsonb)", { expectError: true });
      asStaff(`select public.control_sales_exception_add(${lit({ label: "x", itemId: "1" })})`, { expectError: true });
      assert.equal(asStaff("select count(*) from public.control_sales_findings"), "0");
      asAnon(`select public.control_ingest_sales_findings(${lit({ observedAt: "2026-12-17T09:00:00Z", findings: [] })})`, { expectError: true });
      asService("delete from public.control_sales_findings", { expectError: true });
    });
    test("53: التصفية بالزبون والنوع والتكرار، والملخص يجمع بالأبعاد", () => {
      ingest([fd(5, { partyId: "777", partyName: "زبون وهمي آخر", type: "zero_price", recurring: true, recurringCount: 3, impactUsd: -55 })], "2026-12-17T09:20:00Z");
      assert.equal(JSON.parse(asOwner(`select public.control_sales_list(${lit({ party: "آخر" })}, 10, 0)`)).total, 1);
      assert.equal(JSON.parse(asOwner(`select public.control_sales_list(${lit({ type: "zero_price" })}, 10, 0)`)).total, 1);
      assert.equal(JSON.parse(asOwner(`select public.control_sales_list(${lit({ recurringOnly: "true" })}, 10, 0)`)).total, 1);
      const s = JSON.parse(asOwner("select public.control_sales_summary('{}'::jsonb)"));
      assert.equal(s.recurring, 1);
      assert.ok(s.dims.party.find((x) => x.key === "777" && x.label === "زبون وهمي آخر"));
      assert.ok(s.dims.month.length >= 1 && s.dims.item.length >= 1 && s.dims.group.length >= 1);
      assert.equal(s.actorAvailable, false);
    });
  },

  54({ psql, asOwner, asStaff, asAnon, asWorker, asService }) {
    const AT = "2026-12-17T09:00:00Z";
    const party = (id, extra = {}) => ({ partyId: id, code: `82${id}`, name: `زبون وهمي ${id}`, kind: "customer", accountCurrency: "USD", balanceUsd: 500, balanceNative: 500, ...extra });
    const receipt = (key, extra = {}) => ({ receiptKey: key, voucherKey: `voucher:u1:${key}`, voucherNo: key, partyId: "501", partyName: "زبون وهمي 501", date: "2026-12-16", currency: "USD", amount: 100, amountUsd: 100, posted: true, ...extra });
    test("54: العامل يدخل لقطة الحسابات وسندات القبض؛ غيره مرفوض", () => {
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('parties', ${lit({ observedAt: AT, parties: [party("501"), party("502", { accountCurrency: "SYP" })] })})`)).upserted, 2);
      const r = JSON.parse(asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: AT, receipts: [receipt("rc1"), receipt("rc2", { amount: 50 })] })})`));
      assert.equal(r.inserted, 2);
      asStaff(`select public.control_ingest_batch('receipts', ${lit({ observedAt: AT, receipts: [receipt("rc3")] })})`, { expectError: true });
      // لقطة أقدم لا تكتب فوق أحدث
      asWorker(`select public.control_ingest_batch('parties', ${lit({ observedAt: "2026-12-16T09:00:00Z", parties: [party("501", { name: "اسم قديم" })] })})`);
      assert.equal(psql("select name from public.control_parties where party_id = '501'"), "زبون وهمي 501");
    });
    test("54: سند اختفى من مرور كامل ⇒ gone بلا حذف؛ المرور الناقص لا يمسّ شيئاً", () => {
      asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: "2026-12-17T09:05:00Z", receipts: [receipt("rc1")] })})`);
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('receipts_scope', ${lit({ observedAt: "2026-12-17T09:05:00Z", fromDay: "2026-11-17", complete: false })})`)).gone, 0);
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('receipts_scope', ${lit({ observedAt: "2026-12-17T09:05:00Z", fromDay: "2026-11-17", complete: true })})`)).gone, 1);
      assert.equal(psql("select status from public.control_receipts where receipt_key = 'rc2'"), "gone");
      psql("delete from public.control_receipts", { expectError: true });
      asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: "2026-12-17T09:10:00Z", receipts: [receipt("rc2", { amount: 50 })] })})`);
      assert.equal(psql("select status from public.control_receipts where receipt_key = 'rc2'"), "active");
    });
    test("54: المالك ينشئ تعهداً بأقساط؛ الموظف والمجهول مرفوضان؛ زبون مجهول بلا اسم مرفوض", () => {
      const id = asOwner(`select public.control_promise_create(${lit({ partyId: "501", currency: "USD", responsible: "مسؤول وهمي", note: "اختبار", installments: [{ dueDate: "2026-12-20", amount: 300 }, { dueDate: "2026-12-30", amount: 200 }] })})`);
      assert.ok(Number(id) > 0);
      assert.equal(psql(`select count(*) from public.control_promise_installments where promise_id = ${id}`), "2");
      assert.equal(psql(`select party_name from public.control_promises where id = ${id}`), "زبون وهمي 501");
      assert.match(asStaff(`select public.control_promise_create(${lit({ partyId: "501", currency: "USD", installments: [{ dueDate: "2026-12-20", amount: 1 }] })})`, { expectError: true }), /owner_only/);
      asAnon(`select public.control_promise_create(${lit({ partyId: "501", currency: "USD", installments: [{ dueDate: "2026-12-20", amount: 1 }] })})`, { expectError: true });
      asOwner(`select public.control_promise_create(${lit({ partyId: "999", currency: "USD", installments: [{ dueDate: "2026-12-20", amount: 1 }] })})`, { expectError: true });
      asOwner(`select public.control_promise_create(${lit({ partyId: "501", currency: "EUR", installments: [{ dueDate: "2026-12-20", amount: 1 }] })})`, { expectError: true });
      asOwner(`select public.control_promise_create(${lit({ partyId: "501", currency: "USD", installments: [{ dueDate: "2026-12-20", amount: 0 }] })})`, { expectError: true });
    });
    test("54: إعادة الجدولة تحفظ الموعد السابق وتنشئ قسطاً جديداً؛ لا تعديل مباشر للموعد أو المبلغ؛ الإلغاء مرة واحدة", () => {
      const inst = psql("select min(id) from public.control_promise_installments");
      const neu = asOwner(`select public.control_promise_reschedule(${inst}, '2026-12-25', null, 'طلب الزبون')`);
      assert.equal(psql(`select state || '|' || due_date || '|' || rescheduled_to from public.control_promise_installments where id = ${inst}`), `rescheduled|2026-12-20|${neu}`);
      assert.equal(psql(`select due_date || '|' || amount || '|' || rescheduled_from from public.control_promise_installments where id = ${neu}`), `2026-12-25|300|${inst}`);
      asOwner(`select public.control_promise_reschedule(${inst}, '2026-12-26')`, { expectError: true });
      psql(`update public.control_promise_installments set due_date = '2027-01-01' where id = ${neu}`, { expectError: true });
      psql(`update public.control_promise_installments set amount = 1 where id = ${neu}`, { expectError: true });
      psql(`delete from public.control_promise_installments where id = ${neu}`, { expectError: true });
      const other = psql("select max(id) from public.control_promise_installments where state = 'active' and id <> " + neu);
      assert.equal(asOwner(`select public.control_promise_cancel(${other}, 'ألغي')`), "t");
      assert.equal(asOwner(`select public.control_promise_cancel(${other}, 'مرة ثانية')`), "f");
      psql(`update public.control_promise_installments set state = 'active' where id = ${other}`, { expectError: true });
      const kinds = psql("select string_agg(kind, ',' order by id) from public.control_promise_events");
      assert.equal(kinds, "created,rescheduled,cancelled");
      psql("update public.control_promise_events set note = 'x'", { expectError: true });
      psql("delete from public.control_promises", { expectError: true });
    });
    test("54: سجل الاتصال، وبيانات المحرك للمالك (الأقساط + سندات الزبائن المعنيين فقط)", () => {
      const pid = psql("select min(id) from public.control_promises");
      asOwner(`select public.control_promise_note(${pid}, 'no_answer', 'لم يرد')`);
      asOwner(`select public.control_promise_note(${pid}, 'bogus', 'x')`, { expectError: true });
      asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: "2026-12-17T09:20:00Z", receipts: [receipt("rc9", { partyId: "777", date: "2026-12-17" })] })})`);
      const d = JSON.parse(asOwner("select public.control_promises_data()"));
      assert.equal(d.installments.length, 3);
      assert.ok(d.receipts.every((r) => r.partyId === "501"), "سندات زبائن بلا تعهد لا تُعاد");
      assert.equal(d.installments.find((i) => i.state === "active").accountCurrency, "USD");
      assert.ok(d.events.some((e) => e.outcome === "no_answer"));
      assert.match(asStaff("select public.control_promises_data()", { expectError: true }), /owner_only/);
      assert.equal(asStaff("select count(*) from public.control_promises"), "0");
      const parties = JSON.parse(asOwner("select public.control_parties_list('501', 10)"));
      assert.equal(parties.length, 1);
    });
    test("54: العامل يسحب الأقساط ويدفع تذكيرات بمفتاح ثابت بلا تكرار؛ مفتاح غير صالح مرفوض", () => {
      const pull = JSON.parse(asWorker(`select public.control_ingest_batch('promises_pull', '{}'::jsonb)`));
      assert.equal(pull.installments.length, 3);
      const id = pull.installments.find((i) => i.state === "active").id;
      const alert = { dedupeKey: `promise:${id}:overdue`, severity: "high", title: "تعهد متأخر", body: "وهمي", ref: { installmentId: id } };
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('promise_alerts', ${lit({ alerts: [alert] })})`)).alertsQueued, 1);
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('promise_alerts', ${lit({ alerts: [alert] })})`)).alertsQueued, 0);
      asWorker(`select public.control_ingest_batch('promise_alerts', ${lit({ alerts: [{ ...alert, dedupeKey: "x" }] })})`, { expectError: true });
      asService(`select public.control_ingest_promises_pull('{}'::jsonb)`, { expectError: true });
      asStaff(`select public.control_ingest_batch('promises_pull', '{}'::jsonb)`, { expectError: true });
    });
  }
};

if (!pgBin) {
  if (process.env.CI) { results.push("  ❌ Postgres غير موجود على CI"); failed += 1; }
  else results.push("  ⚠️ Postgres غير موجود محلياً — تُخطّيت فحوص التنفيذ");
} else if (typeof process.getuid === "function" && process.getuid() === 0) {
  if (process.env.CI) { results.push("  ❌ initdb لا يعمل كـroot على CI"); failed += 1; }
  else results.push("  ⚠️ initdb يرفض العمل كـroot — شغّل الفحص بمستخدم عادي لتنفيذ فحوص Postgres");
} else {
  runDbTests();
}


console.log("check-control-sql:");
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ كل فحوص هجرات منظومة الرقابة نجحت");

