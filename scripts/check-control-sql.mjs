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
  ["56", "supabase/proposed/56-control-profitability.sql", "supabase/proposed/56-control-profitability-rollback.sql"],
  ["57", "supabase/proposed/57-control-integration.sql", "supabase/proposed/57-control-integration-rollback.sql"],
  ["58", "supabase/proposed/58-control-sales-analytics.sql", "supabase/proposed/58-control-sales-analytics-rollback.sql"],
  ["62", "supabase/proposed/62-control-audit-alert-text.sql", "supabase/proposed/62-control-audit-alert-text-rollback.sql"]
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
-- نسخة حرفية من جسم الإنتاج (md5 93f7a802725268fefb077cfb63659ff6، لقطة 2026-12-17) — الهجرة 52 تثبّت هذه البصمة.
create function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $guard$
declare
  v_claims jsonb;
  v_path text;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_claims := null;
  end;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_resolve_switch',
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_shadow_record_run',
      '/rpc/accounting_provider_record_rollback_check',
      '/rpc/accounting_provider_acquire_write_lease',
      '/rpc/accounting_provider_release_write_lease',
      '/rpc/accounting_write_batch_begin',
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_emitter_claim',
      '/rpc/accounting_emitter_begin_effect',
      '/rpc/accounting_emitter_finish',
      '/rpc/accounting_reprint_authorize',
      '/rpc/accounting_edari_price_feed',
      '/rpc/edari_price_sync_pending',
      '/rpc/edari_price_sync_report',
      '/rpc/edari_price_sync_heartbeat',
      '/rpc/accounting_edari_publish_report']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $guard$;
create table public.fake_telegram (id serial primary key, event_type text, message text, dedupe_key text);
-- توقيع الإنتاج نفسه (خمسة معاملات، الأخير p_reply_markup jsonb افتراضي null).
create function public.notify_telegram(p_event_type text, p_message text, p_dedupe_key text default null, p_dedupe_minutes integer default 60, p_reply_markup jsonb default null)
  returns void language sql security definer as $$ insert into public.fake_telegram (event_type, message, dedupe_key) values (p_event_type, p_message, p_dedupe_key) $$;
create table public.customer_credit_limits (customer_guid text primary key, credit_limit numeric);
create table public.price_change_log (id bigint generated always as identity primary key, item_key text, item_name text, old_price numeric, new_price numeric, changed_at timestamptz not null default now());
create table public.inventory_reports (id uuid primary key default gen_random_uuid(), report_date date not null, source text not null, summary jsonb not null default '{}'::jsonb, items jsonb not null default '[]'::jsonb, created_at timestamptz not null default now());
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
      // العودة تعيد جسم حارس الإنتاج حرفياً (البصمة المثبّتة في 52).
      assert.equal(psql("select md5(prosrc) from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure"), "93f7a802725268fefb077cfb63659ff6");
    });
    test("52: حارس عامل تغيّر جسمه بعد المراجعة ⇒ الهجرة ترفض (بصمة md5)", () => {
      psql("create table public.zz_guard_src as select prosrc as src from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure");
      psql("create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $g$ begin return; end; $g$");
      assert.match(psqlFile(MIGRATIONS[0][1], { expectError: true }), /md5 pin/);
      assert.equal(psql("select count(*) from supabase_migrations.schema_migrations where version = '20261217120000'"), "0");
      psql("do $r$ begin execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', (select src from public.zz_guard_src)); end $r$; drop table public.zz_guard_src;");
      assert.equal(psql("select md5(prosrc) from pg_proc where oid = 'public.accounting_worker_request_guard()'::regprocedure"), "93f7a802725268fefb077cfb63659ff6");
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
  55: "control_cash_forecast", 56: "control_profitability", 57: "control_integration", 58: "control_sales_analytics",
  62: "control_audit_alert_text"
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
    test("53: الأثر بلا عدّ مزدوج: تحت الكلفة وتحت المعتمد على السطر نفسه ⇒ الأسوأ فقط؛ المحتمل = الزيادة فوق المؤكد", () => {
      const ov = (n, extra) => fd(n, { docKey: "invoice:880", lineId: "1", partyId: "880", partyName: "زبون تداخل وهمي", itemId: "88", ...extra });
      ingest([ov(81, { type: "below_cost", impactUsd: -30 }), ov(82, { type: "below_approved", impactUsd: -50 }),
        ov(83, { lineId: "2", type: "below_approved", impactUsd: -4 }),
        ov(84, { docKey: "invoice:881", type: "below_cost", impactUsd: -30 }), ov(85, { docKey: "invoice:881", type: "below_approved", classification: "possible", impactUsd: -50 })],
        "2026-12-17T09:25:00Z");
      const s = JSON.parse(asOwner(`select public.control_sales_summary(${lit({ party: "تداخل" })})`));
      assert.equal(s.total, 5, "كل المخالفات تبقى للمراجعة");
      assert.equal(s.confirmedImpactUsd, -84, "−50 (السطر 1) −4 (السطر 2) −30 (الفاتورة الثانية)");
      assert.equal(s.possibleImpactUsd, -20, "−50 محتمل فوق −30 مؤكد = −20 إضافية فقط");
      assert.equal(s.dims.party.find((x) => x.key === "880").confirmedImpactUsd, -84);
      assert.equal(s.dims.item.find((x) => x.key === "88").possibleImpactUsd, -20);
    });
    test("53: فاتورة غير مرحّلة ⇒ المخالفة تبقى للمراجعة لكن أثرها خارج المؤكد/المحتمل وفي unpostedImpactUsd (Codex P1)", () => {
      const dr = (n, extra) => fd(n, { docKey: "invoice:990", lineId: "1", partyId: "990", partyName: "زبون مسودة وهمي", itemId: "99", posted: false, ...extra });
      ingest([dr(91, { type: "zero_price", impactUsd: -10000 }), dr(92, { type: "below_cost", impactUsd: -30 }),
        dr(93, { lineId: "2", type: "below_approved", classification: "possible", impactUsd: -7 })], "2026-12-17T09:30:00Z");
      const s = JSON.parse(asOwner(`select public.control_sales_summary(${lit({ party: "مسودة" })})`));
      assert.equal(s.total, 3);
      assert.equal(s.confirmedImpactUsd, 0);
      assert.equal(s.possibleImpactUsd, 0);
      assert.equal(s.dims.party.find((x) => x.key === "990").confirmedImpactUsd, 0);
      assert.equal(s.unpostedFindings, 3);
      assert.equal(s.unpostedImpactUsd, -10007);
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
      assert.equal(pull.receipts, undefined, "بلا beforeDay: الأقساط وحدها (شكل control_promises_data)");
      const moved = pull.installments.find((i) => i.rescheduledFrom);
      assert.ok(moved && pull.installments.some((i) => i.id === moved.rescheduledFrom && i.state === "rescheduled"), "البديل يحمل أصله ليرث سنداته");
      const todayDay = psql("select current_date::text");
      asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: "2026-12-17T09:30:00Z", receipts: [receipt("rcH", { date: todayDay })] })})`);
      const hist = JSON.parse(asWorker(`select public.control_ingest_batch('promises_pull', ${lit({ beforeDay: "2099-01-01" })})`));
      assert.equal(hist.installments.length, 3);
      assert.ok(Array.isArray(hist.receipts) && hist.receipts.length > 0);
      assert.ok(hist.receipts.every((r) => r.partyId === "501"), "سندات زبائن التعهدات فقط");
      assert.match(hist.receiptsSince, /^\d{4}-\d{2}-\d{2}$/);
      const cut = JSON.parse(asWorker(`select public.control_ingest_batch('promises_pull', ${lit({ beforeDay: "2000-01-01" })})`));
      assert.deepEqual(cut.receipts, [], "beforeDay يقصّ ما بعده");
      asWorker(`select public.control_ingest_batch('promises_pull', ${lit({ beforeDay: "x" })})`, { expectError: true });
      asService(`select public.control_ingest_promises_pull('{}'::jsonb)`, { expectError: true });
      asStaff(`select public.control_ingest_batch('promises_pull', '{}'::jsonb)`, { expectError: true });
    });
  },

  55({ psql, asOwner, asStaff, asAnon, asWorker, asService }) {
    const today = psql("select public.control_damascus_day(now())");
    const plus = (n) => psql(`select (public.control_damascus_day(now()) + ${n})::text`);
    test("55: العامل يكتب أرصدة الصناديق وسجلها اليومي؛ اللقطة الأقدم لا تكتب فوق الأحدث", () => {
      const boxes = (bal, at) => lit({ observedAt: at, boxes: [{ code: "132", name: "صندوق وهمي", currency: "USD", balance: bal }, { code: "135", name: "صندوق ليرة وهمي", currency: "SYP", balance: 9000000 }] });
      const nowIso = psql("select to_char(now() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"')");
      asWorker(`select public.control_ingest_batch('cash_boxes', ${boxes(1200, nowIso)})`);
      asWorker(`select public.control_ingest_batch('cash_boxes', ${boxes(50, "2026-01-01T00:00:00Z")})`);
      assert.equal(psql("select balance from public.control_cash_boxes where code = '132'"), "1200");
      assert.equal(psql(`select count(*) from public.control_cash_box_history where day = '${today}'`), "2");
      psql("delete from public.control_cash_box_history", { expectError: true });
      asWorker(`select public.control_ingest_batch('cash_boxes', ${lit({ observedAt: nowIso, boxes: [{ code: "x", currency: "EUR", balance: 1 }] })})`, { expectError: true });
    });
    test("55: بنود المالك تُضاف وتُلغى مرة واحدة ولا تُعدّل؛ غير المالك مرفوض", () => {
      const id = asOwner(`select public.control_cash_item_add(${lit({ kind: "fixed_expense", label: "إيجار وهمي", currency: "USD", amount: 300, date: plus(5), recurrence: "monthly", status: "confirmed" })})`);
      asOwner(`select public.control_cash_item_add(${lit({ kind: "planned_purchase", label: "شراء وهمي", currency: "USD", amount: 0, date: plus(5) })})`, { expectError: true });
      asOwner(`select public.control_cash_item_add(${lit({ kind: "bogus", currency: "USD", amount: 5, date: plus(5) })})`, { expectError: true });
      asOwner(`select public.control_cash_item_add(${lit({ kind: "planned_purchase", currency: "EUR", amount: 5, date: plus(5) })})`, { expectError: true });
      psql(`update public.control_cash_items set amount = 1 where id = ${id}`, { expectError: true });
      assert.equal(asOwner(`select public.control_cash_item_cancel(${id}, 'ألغي')`), "t");
      assert.equal(asOwner(`select public.control_cash_item_cancel(${id}, 'مرة ثانية')`), "f");
      psql(`update public.control_cash_items set cancelled_at = null where id = ${id}`, { expectError: true });
      psql("delete from public.control_cash_items", { expectError: true });
      asOwner(`select public.control_cash_item_add(${lit({ kind: "supplier_due", label: "مورد وهمي", partyId: "903", currency: "USD", amount: 400, date: plus(3), status: "confirmed" })})`);
      assert.match(asStaff(`select public.control_cash_item_add(${lit({ kind: "commitment", currency: "USD", amount: 5, date: plus(5) })})`, { expectError: true }), /owner_only/);
      asAnon("select public.control_cash_data()", { expectError: true });
      assert.equal(asStaff("select count(*) from public.control_cash_items"), "0");
    });
    test("55: حد الأمان لكل عملة، والقيمة السالبة أو العملة الغريبة مرفوضة", () => {
      assert.equal(asOwner("select public.control_cash_settings_set('USD', 500)"), "t");
      asOwner("select public.control_cash_settings_set('USD', -1)", { expectError: true });
      asOwner("select public.control_cash_settings_set('EUR', 1)", { expectError: true });
      asStaff("select public.control_cash_settings_set('USD', 0)", { expectError: true });
      assert.equal(psql("select safety from public.control_cash_settings where currency = 'USD'"), "500");
    });
    test("55: مدخلات التوقع: ذمم الزبائن بعملة حسابها، الموردون المدينون علينا، والتحصيل في النافذة (المرحّل النشط فقط)", () => {
      asWorker(`select public.control_ingest_batch('parties', ${lit({ observedAt: "2026-12-17T09:00:00Z", parties: [
        { partyId: "901", code: "82901", name: "زبون نقد وهمي", kind: "customer", accountCurrency: "USD", balanceUsd: 700, balanceNative: 700 },
        { partyId: "902", code: "83902", name: "زبون ليرة وهمي", kind: "customer", accountCurrency: "SYP", balanceUsd: 64, balanceNative: 1000000 },
        { partyId: "903", code: "31903", name: "مورد وهمي", kind: "supplier", accountCurrency: "USD", balanceUsd: -900, balanceNative: -900 }
      ] })})`);
      const rc = (k, extra) => ({ receiptKey: k, voucherKey: `voucher:u1:${k}`, voucherNo: k, partyId: "901", partyName: "زبون نقد وهمي", date: plus(-3), currency: "USD", amount: 100, amountUsd: 100, posted: true, ...extra });
      asWorker(`select public.control_ingest_batch('receipts', ${lit({ observedAt: "2026-12-17T09:00:00Z", receipts: [rc("cr1"), rc("cr2"), rc("cr3", { posted: false }), rc("cr4", { date: plus(-200) })] })})`);
      const pull = JSON.parse(asWorker(`select public.control_ingest_batch('cash_pull', ${lit({ windowDays: 60 })})`));
      const c901 = pull.collections.find((c) => c.partyId === "901");
      assert.equal(Number(c901.collected), 200);
      assert.equal(Number(c901.receipts), 2);
      assert.equal(Number(pull.receivables.find((r) => r.partyId === "902").balance), 1000000);
      assert.equal(pull.receivables.find((r) => r.partyId === "902").currency, "SYP");
      assert.equal(pull.suppliers.length, 1);
      assert.equal(Number(pull.safety.USD), 500);
      assert.ok(pull.items.some((i) => i.cancelled === true));
      const d = JSON.parse(asOwner("select public.control_cash_data()"));
      assert.ok(Array.isArray(d.history) && d.history.length >= 2);
      assert.equal(d.boxes.length, 2);
      assert.match(asStaff("select public.control_cash_data()", { expectError: true }), /owner_only/);
      asStaff(`select public.control_ingest_batch('cash_pull', '{}'::jsonb)`, { expectError: true });
    });
    test("55: لقطة التوقع: أول لقطة لليوم تبقى ولا تُعدّل، ولا نقاط في الماضي، والمالك لا يحفظ بتاريخ آخر", () => {
      const rows = [{ currency: "USD", day: plus(1), base: 900, conservative: 800, optimistic: 1000 }, { currency: "USD", day: today, base: 1 }];
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('cash_snapshot', ${lit({ madeOn: today, rows })})`)).inserted, 1);
      assert.equal(asOwner(`select public.control_cash_snapshot_save('${today}', ${lit([{ currency: "USD", day: plus(1), base: 5 }])})`), "0");
      assert.equal(psql(`select base from public.control_cash_forecast_points where made_on = '${today}' and day = '${plus(1)}'`), "900");
      asOwner(`select public.control_cash_snapshot_save('${plus(-1)}', '[]'::jsonb)`, { expectError: true });
      psql("update public.control_cash_forecast_points set base = 0", { expectError: true });
      psql("delete from public.control_cash_forecast_points", { expectError: true });
    });
    test("55: تنبيهات السيولة بمفتاح ثابت بلا تكرار وبمجال cash؛ مفتاح غريب مرفوض", () => {
      const alert = { dedupeKey: `cash:USD:shortage:${plus(4)}`, severity: "critical", title: "عجز وهمي", body: "وهمي", ref: { currency: "USD" } };
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('cash_alerts', ${lit({ alerts: [alert] })})`)).alertsQueued, 1);
      assert.equal(JSON.parse(asWorker(`select public.control_ingest_batch('cash_alerts', ${lit({ alerts: [alert] })})`)).alertsQueued, 0);
      assert.equal(psql(`select domain from public.control_alert_outbox where dedupe_key = '${alert.dedupeKey}'`), "cash");
      asWorker(`select public.control_ingest_batch('cash_alerts', ${lit({ alerts: [{ ...alert, dedupeKey: "cash:EUR:x" }] })})`, { expectError: true });
      asService(`select public.control_ingest_cash_alerts(${lit({ alerts: [] })})`, { expectError: true });
    });
  },

  56({ psql, asOwner, asStaff, asAnon, asWorker, asService }) {
    const fact = (n, extra = {}) => ({ factKey: hex(5000 + n), day: "2026-12-15", partyId: "501", partyName: "زبون وهمي", itemId: String(n), itemName: `مادة وهمية ${n}`,
      groupId: "1", groupName: "مجموعة وهمية", channel: "wholesale", kind: "sale", posted: true, lines: 1, qty: 10, bonusQty: 0, grossUsd: 50, discountUsd: 0, cogsUsd: 40,
      costedLines: 1, missingCostLines: 0, missingFxLines: 0, ...extra });
    const ingest = (facts, at) => JSON.parse(asWorker(`select public.control_ingest_batch('profit_facts', ${lit({ observedAt: at, facts })})`));
    test("56: العامل يكتب الحقائق بمفتاح ثابت؛ إعادة الإرسال تحدّث لا تكرر، واللقطة الأقدم لا تكتب فوق الأحدث", () => {
      assert.deepEqual(ingest([fact(1), fact(2)], "2026-12-17T09:00:00Z"), { inserted: 2, updated: 0 });
      assert.deepEqual(ingest([fact(1, { qty: 12, grossUsd: 60 })], "2026-12-17T09:10:00Z"), { inserted: 0, updated: 1 });
      ingest([fact(1, { qty: 1 })], "2026-12-17T08:00:00Z");
      assert.equal(psql(`select qty from public.control_profit_facts where fact_key = '${hex(5001)}'`), "12");
      asWorker(`select public.control_ingest_batch('profit_facts', ${lit({ observedAt: "2026-12-17T09:00:00Z", facts: [fact(3, { factKey: "x" })] })})`, { expectError: true });
      asWorker(`select public.control_ingest_batch('profit_facts', ${lit({ observedAt: "2026-12-17T09:00:00Z", facts: [fact(3, { kind: "purchase" })] })})`, { expectError: true });
    });
    test("56: نطاق المرور: الناقص لا يغيّر شيئاً، والكامل يعلّم غير المرئي stale بلا حذف", () => {
      const part = JSON.parse(asWorker(`select public.control_ingest_batch('profit_scope', ${lit({ observedAt: "2026-12-17T09:10:00Z", fromDay: "2026-11-17", complete: false })})`));
      assert.equal(part.stale, 0);
      const full = JSON.parse(asWorker(`select public.control_ingest_batch('profit_scope', ${lit({ observedAt: "2026-12-17T09:10:00Z", fromDay: "2026-11-17", complete: true })})`));
      assert.equal(full.stale, 1);
      assert.equal(psql("select count(*) from public.control_profit_facts"), "2");
      psql("delete from public.control_profit_facts", { expectError: true });
      ingest([fact(2)], "2026-12-17T09:20:00Z");
      assert.equal(psql(`select status from public.control_profit_facts where fact_key = '${hex(5002)}'`), "active");
    });
    test("56: بيانات المالك: الحقائق النشطة في الفترة + أحدث تقرير ربح يومي لكل يوم (قراءة فقط)؛ غير المالك مرفوض", () => {
      psql(`insert into public.inventory_reports (report_date, source, summary, created_at) values
        ('2026-12-15', 'ameen_daily_profit', '{"source":"edari","sales_gross":1}', '2026-12-15T10:00:00Z'),
        ('2026-12-15', 'ameen_daily_profit', '{"source":"edari","sales_gross":2}', '2026-12-15T12:00:00Z'),
        ('2026-12-15', 'ameen_customer_balances', '{"x":1}', '2026-12-15T12:00:00Z')`);
      const before = psql("select md5(string_agg(summary::text, ',' order by created_at)) from public.inventory_reports");
      const d = JSON.parse(asOwner("select public.control_profit_data('2026-12-01', '2026-12-31')"));
      assert.equal(d.facts.length, 2);
      assert.equal(d.total, 2);
      assert.equal(d.truncated, false);
      assert.equal(d.reports.length, 1);
      assert.equal(d.reports[0].sales_gross, 2);
      assert.equal(d.reports[0].report_date, "2026-12-15");
      assert.ok(d.receivables.some((r) => r.partyId === "901" && Number(r.balanceUsd) === 700), "ذمم الدولار من 54");
      assert.ok(!d.receivables.some((r) => r.partyId === "902"), "حساب الليرة خارج الربط");
      assert.equal(psql("select md5(string_agg(summary::text, ',' order by created_at)) from public.inventory_reports"), before);
      asOwner("select public.control_profit_data('2026-12-31', '2026-12-01')", { expectError: true });
      asOwner("select public.control_profit_data('2025-01-01', '2026-12-31')", { expectError: true });
      assert.match(asStaff("select public.control_profit_data(null, null)", { expectError: true }), /owner_only/);
      asAnon("select public.control_profit_data(null, null)", { expectError: true });
      assert.equal(asStaff("select count(*) from public.control_profit_facts"), "0");
      asService(`select public.control_ingest_profit_facts(${lit({ observedAt: "2026-12-17T09:00:00Z", facts: [] })})`, { expectError: true });
    });
  },
  57({ psql, psqlFile, asOwner, asStaff, asAnon, asWorker }) {
    test("57: الطابور الموحّد للمالك وحده، مرتب بالخطورة، بلا تغيير حالة ولا إرسال", () => {
      const before = psql("select md5(string_agg(id || status || coalesce(processed_at::text, ''), ',' order by id)) from public.control_alert_outbox");
      const all = JSON.parse(asOwner("select public.control_alerts_feed('all', 500)"));
      assert.equal(all.alertsEnabled, false);
      assert.ok(all.rows.length >= 2, "تنبيهات 52 موجودة");
      const ranks = { info: 0, low: 1, medium: 2, high: 3, critical: 4 };
      for (let i = 1; i < all.rows.length; i += 1) assert.ok(ranks[all.rows[i - 1].severity] >= ranks[all.rows[i].severity], "ترتيب الخطورة");
      assert.equal(new Set(all.rows.map((r) => r.dedupe_key)).size, all.rows.length, "لا تكرار");
      const total = all.counts.reduce((s, c) => s + Number(c.count), 0);
      assert.equal(String(total), psql("select count(*) from public.control_alert_outbox"));
      const one = JSON.parse(asOwner("select public.control_alerts_feed('pending', 1)"));
      assert.ok(one.rows.length <= 1);
      asOwner("select public.control_alerts_feed('bogus', 10)", { expectError: true });
      assert.equal(psql("select md5(string_agg(id || status || coalesce(processed_at::text, ''), ',' order by id)) from public.control_alert_outbox"), before);
      assert.match(asStaff("select public.control_alerts_feed('all', 10)", { expectError: true }), /owner_only/);
      asAnon("select public.control_alerts_feed('all', 10)", { expectError: true });
      assert.match(asWorker("select public.control_alerts_feed('all', 10)", { expectError: true }), /owner_only/);
    });
    test("57: ربط الوثيقة: أحداث سجل الرقابة + مخالفات البيع للوثيقة نفسها فقط", () => {
      const d = JSON.parse(asOwner("select public.control_doc_links('invoice:10')"));
      assert.equal(d.docKey, "invoice:10");
      assert.equal(d.salesAvailable, true);
      assert.ok(d.audit.length >= 1 && d.audit.every((e) => e.event_type));
      const anyFinding = psql("select doc_key from public.control_sales_findings order by finding_key limit 1");
      if (anyFinding) {
        const s = JSON.parse(asOwner(`select public.control_doc_links('${anyFinding.replace(/'/g, "''")}')`));
        assert.equal(String(s.sales.length), psql(`select count(*) from public.control_sales_findings where doc_key = '${anyFinding.replace(/'/g, "''")}'`));
        assert.ok(s.sales.every((f) => f.effective_class), "التصنيف الفعلي بعد الاستثناءات");
      }
      const none = JSON.parse(asOwner("select public.control_doc_links('invoice:does-not-exist')"));
      assert.deepEqual([none.audit.length, none.sales.length], [0, 0]);
      asOwner("select public.control_doc_links('x')", { expectError: true });
      assert.match(asStaff("select public.control_doc_links('invoice:10')", { expectError: true }), /owner_only/);
      asAnon("select public.control_doc_links('invoice:10')", { expectError: true });
    });
    test("57: العودة عن 52 مرفوضة ما دامت 57 مطبّقة", () => {
      psqlFile("supabase/proposed/52-control-audit-trail-rollback.sql", { expectError: true });
    });
  },

  58({ psql, psqlFile, asOwner, asStaff, asAnon, asWorker, asService }) {
    const SYNC_OWNER = { sub: "00000000-0000-0000-0000-000000000003", role: "authenticated", app_metadata: { role: "owner" } };
    const asSyncOwner = (sql, o = {}) => psql(sql, { claims: SYNC_OWNER, role: "authenticated", ...o });
    const ing = (kind, batch, o = {}) => asWorker(`select public.control_ingest_batch('${kind}', ${lit(batch)})`, o);
    const item = (k, extra = {}) => ({ itemKey: k, edariItemId: k.replace(/\D/g, ""), itemCode: `00${k.slice(-2)}`, itemName: `مادة وهمية ${k}`, groupId: "7", groupName: "مجموعة وهمية",
      unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok", ...extra });
    const fct = (n, day, extra = {}) => ({ factKey: hex(9000 + n), day, itemKey: "edari-item:11", channel: "wholesale", kind: "sale", posted: true, lines: 1, docs: 1,
      qty: 100, bonusQty: 0, zeroPriceQty: 0, zeroPriceLines: 0, unit2InputLines: 0, negativeLines: 0, ...extra });
    let pass = null;
    test("58: القارئ الوحيد = المالك المدرج بمعرّفه؛ حساب بدور owner غير مدرج (مزامنة Windows) مرفوض", () => {
      psql("insert into public.control_sales_readers (user_id, note) values ('00000000-0000-0000-0000-000000000001', 'test owner')");
      assert.match(asSyncOwner("select public.control_sales_analytics_meta()", { expectError: true }), /owner_only/);
      assert.match(asStaff("select public.control_sales_analytics_meta()", { expectError: true }), /owner_only/);
      asAnon("select public.control_sales_analytics_meta()", { expectError: true });
      assert.match(asWorker("select public.control_sales_analytics_meta()", { expectError: true }), /owner_only/);
      asService("select public.control_sales_analytics_meta()", { expectError: true });
      const meta = JSON.parse(asOwner("select public.control_sales_analytics_meta()"));
      assert.equal(meta.lastPass, null);
      assert.equal(meta.stock, null);
    });
    test("58: العامل وحده يفتح مروراً ويكتب؛ الموظف والمالك والمجهول وservice_role لا يكتبون", () => {
      pass = JSON.parse(ing("sales_pass", { phase: "start", observedAt: "2026-12-19T10:00:00Z", snapshotAt: "2026-12-19T09:59:00Z", fromDay: "2026-01-01", toDay: "2026-12-19" })).passId;
      assert.ok(pass > 0);
      asStaff(`select public.control_ingest_batch('sales_pass', ${lit({ phase: "start", observedAt: "2026-12-19T10:00:00Z", snapshotAt: "2026-12-19T10:00:00Z", fromDay: "2026-01-01", toDay: "2026-01-02" })})`, { expectError: true });
      asOwner(`select public.control_ingest_sales_pass(${lit({ phase: "start" })})`, { expectError: true });
      asService(`select public.control_ingest_sales_day('{}'::jsonb)`, { expectError: true });
      asOwner("insert into public.control_sales_facts (fact_key) values ('x')", { expectError: true });
      const out = JSON.parse(ing("sales_items", { observedAt: "2026-12-19T10:00:00Z", items: [item("edari-item:11"), item("edari-item:12", { groupId: null, groupName: null })] }));
      assert.deepEqual(out, { items: 2, unitChanges: 2 });
    });
    test("58: أيام المرور مرحلية لا تُعرض؛ الإنهاء يطبّقها ذرّياً، وإعادة الإرسال لا تضاعف، وما اختفى يصير stale (لا حذف)", () => {
      const day = (b, o) => ing("sales_day", { observedAt: "2026-12-19T10:00:00Z", passId: pass, ...b }, o);
      const d1 = [fct(1, "2026-03-10"), fct(2, "2026-03-10", { kind: "sale_return", qty: 4 }), fct(3, "2026-03-10", { posted: false, qty: 7 })];
      assert.equal(JSON.parse(day({ day: "2026-03-10", digest: hex(1), facts: d1 })).facts, 3);
      day({ day: "2026-03-10", digest: hex(1), facts: d1 });
      day({ day: "2026-03-12", digest: hex(0), facts: [] });
      // قبل الإنهاء: لا شيء معروض ولا مقروء للمالك.
      assert.equal(psql("select count(*) from public.control_sales_facts"), "0");
      assert.equal(JSON.parse(asOwner("select public.control_sales_analytics_facts('2026-03-10', '2026-03-12', 'total')")).coveredDays, 0);
      // يوم خارج النطاق، حقيقة ليوم آخر، مفتاح غير سداسي أو مكرر، مادة مجهولة، قناة خاطئة: مرفوضة فوراً.
      day({ day: "2027-01-01", digest: hex(0), facts: [] }, { expectError: true });
      day({ day: "2026-03-13", digest: hex(0), facts: [fct(5, "2026-03-14")] }, { expectError: true });
      day({ day: "2026-03-13", digest: hex(0), facts: [{ ...fct(6, "2026-03-13"), factKey: "bad" }] }, { expectError: true });
      day({ day: "2026-03-13", digest: hex(0), facts: [fct(6, "2026-03-13"), fct(6, "2026-03-13")] }, { expectError: true });
      day({ day: "2026-03-13", digest: hex(0), facts: [fct(6, "2026-03-13", { itemKey: "edari-item:99" })] }, { expectError: true });
      day({ day: "2026-03-13", digest: hex(0), facts: [fct(6, "2026-03-13", { channel: "online" })] }, { expectError: true });
      // عدد الأيام المرحلية يجب أن يطابق ما أرسله العامل.
      ing("sales_pass", { phase: "finish", passId: pass, complete: true, daysChanged: 3 }, { expectError: true });
      const fin = JSON.parse(ing("sales_pass", { phase: "finish", passId: pass, complete: true, factCount: 3, daysChanged: 2, problems: 0, warnings: [] }));
      assert.deepEqual([fin.daysApplied, fin.facts, fin.stale], [2, 3, 0]);
      assert.equal(psql("select count(*) || ':' || sum(qty) from public.control_sales_facts where day = '2026-03-10' and status = 'active'"), "3:111");
      // مرور ثانٍ: الفاتورة عُدّلت (100 ← 60) والمرتجع نُقل تاريخه إلى 11/03. أثناء المرور يبقى المعروض القديم كما هو.
      pass = JSON.parse(ing("sales_pass", { phase: "start", observedAt: "2026-12-19T10:05:00Z", snapshotAt: "2026-12-19T10:04:00Z", fromDay: "2026-01-01", toDay: "2026-12-19" })).passId;
      ing("sales_day", { observedAt: "2026-12-19T10:05:00Z", passId: pass, day: "2026-03-10", digest: hex(2), facts: [fct(1, "2026-03-10", { qty: 60 }), d1[2]] });
      assert.equal(psql("select sum(qty) from public.control_sales_facts where status = 'active' and posted"), "104", "لا خليط أثناء المرور");
      ing("sales_day", { observedAt: "2026-12-19T10:05:00Z", passId: pass, day: "2026-03-11", digest: hex(3), facts: [fct(4, "2026-03-11", { kind: "sale_return", qty: 4 })] });
      assert.equal(psql("select sum(qty) from public.control_sales_facts where kind = 'sale_return' and status = 'active'"), "4", "المرتجع لا يظهر مرتين أثناء المرور");
      const fin2 = JSON.parse(ing("sales_pass", { phase: "finish", passId: pass, complete: true, factCount: 3, daysChanged: 2, coverage: { months: [{ month: "2026-03", saleHeads: 2 }] }, problems: 0, warnings: [] }));
      assert.equal(fin2.stale, 1);
      assert.equal(psql("select sum(qty) from public.control_sales_facts where kind = 'sale_return' and status = 'active'"), "4");
      assert.equal(psql("select string_agg(day::text, ',' order by day) from public.control_sales_facts where kind = 'sale_return' and status = 'active'"), "2026-03-11");
      assert.equal(psql("select count(*) from public.control_sales_facts"), "4");
      // مرور فشل في منتصفه: أيامه المرحلية تُهمل عند بدء المرور التالي، والمعروض لم يتغيّر.
      const broken = JSON.parse(ing("sales_pass", { phase: "start", observedAt: "2026-12-19T10:10:00Z", snapshotAt: "2026-12-19T10:09:00Z", fromDay: "2026-01-01", toDay: "2026-12-19" })).passId;
      ing("sales_day", { observedAt: "2026-12-19T10:10:00Z", passId: broken, day: "2026-03-12", digest: hex(5), facts: [fct(7, "2026-03-12", { qty: 999 })] });
      pass = JSON.parse(ing("sales_pass", { phase: "start", observedAt: "2026-12-19T10:15:00Z", snapshotAt: "2026-12-19T10:14:00Z", fromDay: "2026-01-01", toDay: "2026-12-19" })).passId;
      assert.equal(psql("select count(*) from public.control_sales_day_stage"), "0");
      assert.equal(psql("select count(*) from public.control_sales_facts where qty = 999"), "0");
      ing("sales_day", { observedAt: "2026-12-19T10:15:00Z", passId: broken, day: "2026-03-12", digest: hex(5), facts: [] }, { expectError: true });
      ing("sales_pass", { phase: "finish", passId: broken, complete: true, daysChanged: 0 }, { expectError: true });
      // الدالة الداخلية لا تُستدعى مباشرة ولا عبر control_ingest_batch.
      asWorker(`select public.control_sales_apply_day(1, '2026-03-12', '${hex(0)}', '[]'::jsonb, now())`, { expectError: true });
      ing("sales_apply_day", {}, { expectError: true });
    });
    test("58: الحقائق والأيام لا تُحذف ولا تُفرَّغ حتى من مالك القاعدة", () => {
      assert.match(psql("delete from public.control_sales_facts", { expectError: true }), /immutable/);
      assert.match(psql("truncate public.control_sales_days cascade", { expectError: true }), /immutable/);
      assert.match(psql("update public.control_sales_item_units set unit2_factor = 1", { expectError: true }), /immutable/);
    });
    test("58: إنهاء المرور يوثّق التغطية؛ بعده لا يقبل أياماً، ولا يُنهى مرور ناقص", () => {
      ing("sales_pass", { phase: "finish", passId: pass, complete: false }, { expectError: true });
      ing("sales_pass", { phase: "finish", passId: pass, complete: true, factCount: 3, daysChanged: 0, coverage: { months: [{ month: "2026-03", saleHeads: 2 }] }, problems: 0, warnings: [] });
      ing("sales_day", { observedAt: "2026-12-19T10:16:00Z", passId: pass, day: "2026-03-15", digest: hex(0), facts: [] }, { expectError: true });
      ing("sales_pass", { phase: "finish", passId: pass, complete: true }, { expectError: true });
      const pull = JSON.parse(ing("sales_days_pull", { fromDay: "2026-03-01", toDay: "2026-03-31" }));
      assert.deepEqual(pull.days.map((d) => d.day), ["2026-03-10", "2026-03-11", "2026-03-12"]);
    });
    test("58: تغيّر المعامل يُسجَّل تاريخياً (إضافة فقط) ويظهر للمالك", () => {
      const out = JSON.parse(ing("sales_items", { observedAt: "2026-12-19T11:00:00Z", items: [item("edari-item:11", { unit2Factor: 40 }), item("edari-item:12", { groupId: null, groupName: null })] }));
      assert.deepEqual(out, { items: 2, unitChanges: 1 });
      const meta = JSON.parse(asOwner("select public.control_sales_analytics_meta()"));
      assert.equal(meta.unitHistory.length, 2);
      assert.deepEqual(meta.unitHistory.map((u) => Number(u.unit2Factor)), [50, 40]);
      assert.equal(meta.lastPass.passId, pass);
      assert.equal(meta.runningPass, null);
      assert.equal(meta.coveredDays.count, 3);
    });
    test("58: مجاميع المالك: المرحّل وحده، غير المرحّل منفصل، الأيام الناقصة معلنة، وبلا أي حقل زبون أو مبلغ", () => {
      const r = JSON.parse(asOwner("select public.control_sales_analytics_facts('2026-03-10', '2026-03-13', 'total')"));
      assert.equal(r.days, 4);
      assert.equal(r.coveredDays, 3);
      assert.deepEqual(r.missingDays, ["2026-03-13"]);
      assert.equal(Number(r.unposted.qty), 7);
      const sale = r.rows.find((x) => x[3] === "sale");
      assert.equal(Number(sale[4]), 60);
      assert.equal(Number(r.rows.find((x) => x[3] === "sale_return")[4]), 4);
      assert.doesNotMatch(JSON.stringify(r), /party|customer|usd|price|cost/i);
      const m = JSON.parse(asOwner("select public.control_sales_analytics_facts('2026-01-01', '2026-12-31', 'month')"));
      assert.ok(m.rows.every((x) => x[0] === "2026-03"));
      asOwner("select public.control_sales_analytics_facts('2026-01-01', '2026-12-31', 'day')", { expectError: true });
      asOwner("select public.control_sales_analytics_facts('2026-12-31', '2026-01-01', 'total')", { expectError: true });
      asOwner("select public.control_sales_analytics_facts('2024-01-01', '2026-12-31', 'total')", { expectError: true });
      assert.match(asSyncOwner("select public.control_sales_analytics_facts('2026-03-10', '2026-03-13', 'total')", { expectError: true }), /owner_only/);
    });
    test("58: الجداول عبر API: القارئ يرى، والموظف وحساب owner غير المدرج يرون صفراً، وanon/service_role مرفوضان", () => {
      assert.equal(asOwner("select count(*) from public.control_sales_facts"), "4");
      assert.equal(asStaff("select count(*) from public.control_sales_facts"), "0");
      assert.equal(asSyncOwner("select count(*) from public.control_sales_facts"), "0");
      assert.equal(asOwner("select count(*) from public.control_sales_readers"), "0");
      asAnon("select count(*) from public.control_sales_facts", { expectError: true });
      asService("select count(*) from public.control_sales_facts", { expectError: true });
    });
    test("58: المخزون من أحدث تقرير إداري فقط (مفتاح وكمية)، لا تقرير الأمين المجمّد ولا حقول أخرى", () => {
      psql(`insert into public.inventory_reports (report_date, source, summary, items, created_at) values
        ('2026-12-19', 'ameen_sql_agent', '{"provider":"edari"}', '[{"itemGuid":"edari-item:11","stockQty":250,"name":"س","stockQtyUnit2":5}]', '2026-12-19T09:00:00Z'),
        ('2026-12-19', 'ameen_sql_agent', '{}', '[{"itemGuid":"edari-item:11","stockQty":999}]', '2026-12-19T09:30:00Z')`);
      const meta = JSON.parse(asOwner("select public.control_sales_analytics_meta()"));
      assert.equal(meta.stock.provider, "edari");
      assert.deepEqual(meta.stock.items, [{ k: "edari-item:11", q: 250 }]);
    });
    test("58: الحارس — المالك القارئ يجب أن يوجد بدور owner إن وُجد auth.users", () => {
      psqlFile("supabase/proposed/58-control-sales-analytics-rollback.sql");
      psql("create table auth.users (id uuid primary key, raw_app_meta_data jsonb)");
      assert.match(psqlFile("supabase/proposed/58-control-sales-analytics.sql", { expectError: true }), /owner reader/);
      psql(`insert into auth.users values ('3e5f16bb-1cc5-4acd-ade0-7189e54d7dde', '{"role":"owner"}')`);
      psqlFile("supabase/proposed/58-control-sales-analytics.sql");
      psql("drop table auth.users");
    });
    test("58: العودة عن 52 مرفوضة ما دامت 58 مطبّقة", () => {
      psqlFile("supabase/proposed/52-control-audit-trail-rollback.sql", { expectError: true });
    });
  },
  62({ psql, psqlFile, asWorker }) {
    const ingest = (events) => JSON.parse(asWorker(`select public.control_ingest_batch('audit_events', ${lit({ events })})`));
    const outboxField = (n, f) => psql(`select ${f} from public.control_alert_outbox where dedupe_key = 'audit:${hex(n)}'`);
    test("62: عنوان التنبيه وجسمه من نص المحرك العربي (alert)", () => {
      const out = ingest([ev(6201, { alert: { title: "مناقلة إدخال 7363: تغيير كمية", body: "✏️ كينغ دوم كوين أبيض: الكمية: 50 ← 100 (دوما الاحتياطي / مركز)" } })]);
      assert.equal(out.alertsQueued, 1);
      assert.equal(outboxField(6201, "title"), "مناقلة إدخال 7363: تغيير كمية");
      assert.match(outboxField(6201, "body"), /الكمية: 50 ← 100/);
    });
    test("62: عامل أقدم بلا alert ⇒ عنوان عربي عام، لا رمز النوع الإنجليزي", () => {
      ingest([ev(6202, { eventType: "line_removed" })]);
      assert.equal(outboxField(6202, "title"), "فاتورة 6202: حذف مادة");
      assert.equal(outboxField(6202, "body"), "زبون وهمي");
    });
    test("62: alert تالف (ليس نصاً) لا يكسر الإدخال ويعود للعنوان العام", () => {
      const out = ingest([ev(6203, { alert: { title: 5, body: { x: 1 } } })]);
      assert.equal(out.inserted, 1);
      assert.equal(outboxField(6203, "title"), "فاتورة 6203: تغيير سعر");
    });
    test("62: العودة تعيد جسم 52 حرفياً، والحارس يرفض جسماً غير جسم 52", () => {
      psqlFile("supabase/proposed/62-control-audit-alert-text-rollback.sql");
      assert.equal(psql("select md5(prosrc) from pg_proc where oid = 'public.control_ingest_audit_events(jsonb)'::regprocedure"), "951dec1c5cb9434128ec9d412357cfa8");
      psql("create table public.zz62 as select prosrc as src from pg_proc where oid = 'public.control_ingest_audit_events(jsonb)'::regprocedure");
      psql("create or replace function public.control_ingest_audit_events(p_batch jsonb) returns jsonb language plpgsql security definer set search_path = '' as $g$ begin return '{}'::jsonb; end; $g$");
      assert.match(psqlFile("supabase/proposed/62-control-audit-alert-text.sql", { expectError: true }), /differs from migration 52/);
      psql("do $r$ begin execute format('create or replace function public.control_ingest_audit_events(p_batch jsonb) returns jsonb language plpgsql security definer set search_path = '''' as %L', (select src from public.zz62)); end $r$; drop table public.zz62;");
      psqlFile("supabase/proposed/62-control-audit-alert-text.sql");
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

