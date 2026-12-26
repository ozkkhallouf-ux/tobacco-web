#!/usr/bin/env node
// فحص الهجرة المقترحة 64 (إنهاء تقارير وإنذارات الأمين) و68 (آخر أرقام اليوم مع وقتها) على Postgres مؤقت معزول: initdb في مجلد مؤقت، مقبس محلي،
// بلا شبكة وبلا بيانات إنتاج (كل الأسماء والمبالغ وهمية).
// tg_notify_daily_movement جسمه حرفياً كالإنتاج (من proposed/19، والبصمة نفسها مثبّتة في 64) لأن 64 ترقعه نصياً. بقية
// الدوال تُستبدل كاملة، فتكفي لها أجسام مصغّرة وتُستبدل بصماتها في نص الهجرة ببصمات هذه الأجسام.
import { readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const MIG = "supabase/proposed/64-retire-ameen-reports.sql";
const RB = "supabase/proposed/64-retire-ameen-reports-rollback.sql";
const MIG68 = "supabase/proposed/68-evening-last-synced.sql";
const RB68 = "supabase/proposed/68-evening-last-synced-rollback.sql";
const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${String(e && e.message).split("\n").slice(0, 12).join("\n     ")}`); }
};

const MOVEMENT_PIN = "287872ff20674cf03adb840ec48e9722";
const movementSrc = [...readFileSync("supabase/proposed/19-daily-movement-once-per-date.sql", "utf8").matchAll(/(\$\w*\$)([\s\S]*?)\1/g)]
  .map((m) => m[2]).find((b) => createHash("md5").update(b, "utf8").digest("hex") === MOVEMENT_PIN);

test("64: مقترح غير مطبَّق، والعودة موجودة، وبلا حذف جداول أو تعديل بيانات محاسبية", () => {
  const raw = readFileSync(MIG, "utf8");
  assert.match(raw, /\*\*مقترح، غير مطبَّق\*\*/);
  assert.ok(existsSync(RB));
  const code = raw.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /drop\s+table|truncate\s+(table\s+)?(public|private)\.|delete\s+from/i);
  const updated = [...code.matchAll(/^\s*update\s+([a-z_.]+)/gim)].map((m) => m[1]);
  const allowed = new Set(["private.sync_outage_config", "private.sync_outage_incidents", "private.price_sync_incidents",
    "private.project_task_monitors", "private.project_task_incidents", "public.collection_followups", "cron.job_run_details"]);
  for (const t of updated) assert.ok(allowed.has(t), `تحديث غير متوقع: ${t}`);
  assert.ok(!readdirSync("supabase/migrations").some((f) => /retire_ameen_reports/.test(f)));
});
test("نسخة tg_notify_daily_movement في الاختبار = بصمة الإنتاج المثبّتة", () => assert.ok(movementSrc));

const pgRoot = "/usr/lib/postgresql";
const pgBin = [...(existsSync(pgRoot) ? readdirSync(pgRoot).sort().reverse().map((v) => path.join(pgRoot, v, "bin")) : []),
  ...(process.env.PATH || "").split(path.delimiter)].find((d) => d && ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));

const JOBS = {
  "send-morning-report": ["0 5 * * *", "select public.send_morning_report();"],
  "send-evening-report": ["0 20 * * *", "select public.send_evening_report();"],
  "send-evening-cash-report": ["2 20 * * *", "select public.send_evening_cash_report();"],
  "ozk-collection-followups": ["15 6 * * *", "select public.send_collection_followups();"],
  "dispatch-telegram-outbox": ["* * * * *", "select 1"],
  "dispatch-due-reminders": ["* * * * *", "select 1"],
  "retry-khalil-audit-notify-failures": ["*/5 * * * *", "select private.retry_khalil_audit_notify_failures();"],
  "sync-outage-tick": ["*/5 * * * *", "select private.sync_outage_tick()"],
  "price-sync-monitor": ["* * * * *", "select private.price_sync_monitor_tick();"],
  "accounting-sync-watchdog": ["* * * * *", "select public.accounting_sync_watchdog(10);"],
  "edari-price-sync-watch": ["*/5 * * * *", "select private.edari_price_sync_watch();"]
};
const q = (v) => `'${String(v).replace(/'/g, "''")}'`;

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema private; create schema cron; create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, name text, statements text[]);
create table cron.job (jobid bigserial primary key, jobname text unique, schedule text, command text, active boolean default true);
create table cron.job_run_details (runid bigint primary key, jobid bigint, status text, return_message text, start_time timestamptz);
create function cron.unschedule(n text) returns boolean language sql as $$ delete from cron.job where jobname = n returning true $$;
create function cron.schedule(n text, s text, c text) returns bigint language sql as $$ insert into cron.job(jobname, schedule, command) values (n, s, c) returning jobid $$;
insert into cron.job(jobname, schedule, command) values ${Object.entries(JOBS).map(([n, [s, c]]) => `(${q(n)}, ${q(s)}, ${q(c)})`).join(", ")};
insert into cron.job_run_details select 1, jobid, 'connecting', null, null from cron.job where jobname = 'dispatch-due-reminders';
insert into cron.job_run_details select 5000, jobid, 'succeeded', null, now() from cron.job where jobname = 'dispatch-due-reminders';

create table public.accounting_provider_modes (domain text primary key, primary_provider text);
create table public.accounting_provider_status (domain text, provider text, connection text, last_sync_at timestamptz, primary key (domain, provider));
create table public.accounting_sync_alert_state (domain text, provider text, enabled boolean, failure_alerted_at timestamptz, stale_alerted_at timestamptz);
insert into public.accounting_provider_modes select d, 'edari' from unnest(array['stock','receivables','supabase_sync','reports_profit','invoices','prices_write']) d;
insert into public.accounting_provider_status select d, 'edari', 'ok', now() from unnest(array['stock','receivables','supabase_sync','reports_profit','invoices']) d;
insert into public.accounting_sync_alert_state values ('invoices', 'edari', true, null, null);

create table public.telegram_outbox (id bigserial primary key, event_type text, message text, dedupe_key text, reply_markup jsonb, created_at timestamptz default now());
create function public.notify_telegram(p_event_type text, p_message text, p_dedupe_key text default null, p_dedupe_minutes integer default 0, p_reply_markup jsonb default null)
  returns void language plpgsql security definer set search_path = public as $$
begin
  if p_dedupe_key is not null and exists (select 1 from telegram_outbox where dedupe_key = p_dedupe_key) then return; end if;
  insert into telegram_outbox(event_type, message, dedupe_key, reply_markup) values (p_event_type, left(p_message, 3900), p_dedupe_key, p_reply_markup);
end $$;
create table public.inventory_reports (id bigserial primary key, source text, summary jsonb, items jsonb, created_at timestamptz default now());
create function public.tg_notify_inventory_report() returns trigger language plpgsql as $$ begin perform public.notify_telegram('inventory_report', 'الأمين'); return null; end $$;
create trigger trg_notify_inventory_report after insert on public.inventory_reports for each row when (new.source = 'ameen_sql_agent') execute function public.tg_notify_inventory_report();
create table public.daily_movement_reports (id bigserial primary key, report_date date, payload jsonb, created_at timestamptz default clock_timestamp());
create table private.daily_report_notifications (report_kind text, report_date date, outbox_id bigint, primary key (report_kind, report_date));
create table public.customer_requests (id bigserial, customer text, request_type text, status text, created_at timestamptz default now());
create table public.whatsapp_orders (id bigserial, created_at timestamptz default now());
create table public.price_change_log (item_name text, old_price numeric, new_price numeric, changed_at timestamptz default now());
create table public.approved_price_items (item_name text, stock_qty numeric);
create table public.bot_config (key text, value text);
create table public.collection_followups (id uuid primary key default gen_random_uuid(), customer_key text unique, customer_name text, balance numeric,
  last_payment_date date, last_contacted_at timestamptz, last_contacted_by text, status text, updated_at timestamptz default now());
create table private.project_task_monitors (task_key text primary key, task_label text, impact_note text, enabled boolean default true,
  provider_domain text check (provider_domain is null or provider_domain in ('stock','receivables','supabase_sync','reports_profit','invoices')));
insert into private.project_task_monitors(task_key, task_label, provider_domain) values ('ameen-main','مزامنة أمين الرئيسية','stock'), ('invoice-series','x',null), ('item-details','x',null),
  ('khalil-audit','x',null), ('expense-entries','x',null), ('customer-balances','x','receivables');
insert into private.project_task_monitors(task_key, task_label, enabled) values ('price-sync','x',false);
create table private.project_task_incidents (id bigserial, task_key text, started_at timestamptz, ended_at timestamptz, detail text);
insert into private.project_task_incidents(task_key, started_at) values ('expense-entries', now() - interval '6 days'), ('customer-balances', now());
create table private.sync_outage_config (device text primary key, enabled boolean, label text);
insert into private.sync_outage_config values ('OZK2026', true, 'مزامنة الأمين على OZK2026');
create table private.sync_outage_incidents (id bigserial, device text, started_at timestamptz, last_seen_at timestamptz, ended_at timestamptz);
insert into private.sync_outage_incidents(device, started_at) values ('OZK2026', now());
create table private.price_sync_incidents (id bigserial, last_seen_at timestamptz, closed_at timestamptz);
insert into private.price_sync_incidents default values;
create function public.ozk_fmt_customer_usd(v numeric) returns text language sql immutable set search_path = '' as $$ select case when v is null then null else to_char(trunc(round(v, 6)), 'FM999,999,999,999,990') end $$;
create function private.daily_open_faults_section(p_now timestamptz, p_max int) returns text language sql as $$ select '🛠 لا أعطال' $$;
create function public.send_morning_report() returns void language plpgsql security definer set search_path = public as $$ begin perform notify_telegram('morning_report', 'صباح'); end $$;
create function public.send_evening_report() returns void language plpgsql security definer set search_path = public as $$ begin perform 1; end $$;
create function public.send_evening_cash_report() returns void language plpgsql security definer set search_path = public as $$ begin perform 2; end $$;
create function public.refresh_collection_followups() returns void language plpgsql security definer set search_path = public as $$ begin perform 3; end $$;
create function public.send_collection_followups() returns void language plpgsql security definer set search_path = public as $$ begin perform 4; end $$;
create function private.sync_outage_absorb_stock_stale(p_message text, p_key text) returns boolean language plpgsql security definer set search_path = private, public, pg_temp as $$ begin return true; end $$;
revoke all on function public.send_morning_report(), public.send_evening_report(), public.send_evening_cash_report(), public.refresh_collection_followups(),
  public.send_collection_followups() from public;
grant execute on function public.send_morning_report(), public.send_evening_report(), public.send_evening_cash_report() to service_role;
create function public.tg_notify_daily_movement() returns trigger language plpgsql security definer set search_path = public as $mv$${movementSrc}$mv$;
create trigger trg_notify_daily_movement after insert on public.daily_movement_reports for each row execute function public.tg_notify_daily_movement();
`;
const FNS = ["public.send_morning_report()", "public.send_evening_report()", "public.send_evening_cash_report()", "public.refresh_collection_followups()",
  "public.send_collection_followups()", "private.sync_outage_absorb_stock_stale(text,text)", "public.tg_notify_daily_movement()"];

function dbTests() {
  const work = mkdtempSync("/tmp/retire-ameen-sql-");
  const data = path.join(work, "data"), sock = path.join(work, "sock"), port = String(55000 + Math.floor(Math.random() * 5000));
  const run = (b, args) => spawnSync(path.join(pgBin, b), args, { encoding: "utf8" });
  let started = false;
  const psql = (sql, { fail = false } = {}) => {
    const f = path.join(work, "q.sql"); writeFileSync(f, sql);
    const r = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-X", "-q", "-At", "-f", f]);
    if (fail) { assert.notEqual(r.status, 0, "كان يجب أن يُرفض"); return r.stderr; }
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  try {
    const init = run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
    assert.equal(init.status, 0, init.stderr);
    mkdirSync(sock);
    const st = run("pg_ctl", ["-D", data, "-o", `-k ${sock} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
    assert.equal(st.status, 0, st.stderr); started = true;
    psql(STUB);

    const md5 = (fn) => psql(`select md5(prosrc) from pg_proc where oid = '${fn}'::regprocedure`);
    const mig0 = readFileSync(MIG, "utf8");
    let mig = mig0;
    for (const fn of FNS) {
      const m = mig0.match(new RegExp(`\\('${fn.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")}', '([0-9a-f]{32})'\\)`));
      assert.ok(m, `بصمة ${fn} غير مثبّتة`);
      if (fn.includes("daily_movement")) { assert.equal(m[1], MOVEMENT_PIN); assert.equal(md5(fn), MOVEMENT_PIN); } else mig = mig.replace(m[1], md5(fn));
    }
    const state = () => psql(`select string_agg(p.oid::regprocedure::text || md5(pg_get_functiondef(p.oid)) || coalesce(p.proacl::text, ''), '|' order by p.oid::regprocedure::text) from pg_proc p where pronamespace in ('public'::regnamespace, 'private'::regnamespace);
      select string_agg(jobname || schedule || command, '|' order by jobname) from cron.job; select string_agg(m::text, '|' order by task_key) from private.project_task_monitors m;
      select string_agg(c::text, '|') from private.sync_outage_config c; select tgenabled from pg_trigger where tgname = 'trg_notify_inventory_report';
      select string_agg(customer_key || status || balance, '|' order by customer_key) from public.collection_followups;`);
    const out = (ev) => psql(`select string_agg(message, E'\\n##\\n' order by id) from public.telegram_outbox where event_type = '${ev}'`);
    const clear = () => psql("truncate public.telegram_outbox");
    const json = (o) => q(JSON.stringify(o)) + "::jsonb";
    const today = psql("select to_char(now() at time zone 'Asia/Damascus', 'YYYY-MM-DD')");
    const cust = (key, extra) => ({ key, name: key, accountClass: "customer", accountCurrency: "$", accountCurrencyIsBase: true, lastPaymentDate: null, lastPaymentAmount: 0, ...extra });
    const syp = (key, balance, native, extra = {}) => cust(key, { balance, accountCurrency: "ل.س.", accountCurrencyIsBase: false, balanceAccountCcy: native, ...extra });

    // متابعات موروثة من الأمين: اسم قديم لم يعد في الإداري، وزبون حالي.
    psql("insert into public.collection_followups(customer_key, customer_name, balance, status) values ('اسم أمين قديم', 'اسم أمين قديم', 28129.74, 'due'), ('زبون دولار', 'زبون دولار', 5, 'due'), ('زبون سوري', 'زبون سوري', 14.5, 'due')");
    const before = state();

    test("64: دالة تغيّرت بعد المراجعة ⇒ رفض بلا أي تغيير", () => {
      assert.match(psql(mig0, { fail: true }), /differs from the reviewed version/);
      assert.equal(state(), before);
    });
    test("64: مجال مطلوب ليس على الإداري ⇒ رفض", () => {
      psql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'stock'");
      assert.match(psql(mig, { fail: true }), /not on edari/);
      psql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'stock'");
    });
    test("64: إنذار الإداري البديل غير عامل ⇒ رفض", () => {
      psql("update cron.job set active = false where jobname = 'accounting-sync-watchdog'");
      assert.match(psql(mig, { fail: true }), /replacement alerts are not active/);
      psql("update cron.job set active = true where jobname = 'accounting-sync-watchdog'");
      assert.equal(state(), before);
    });
    test("64: تُطبَّق، وإعادة التطبيق مرفوضة", () => { psql(mig); psql(mig, { fail: true }); });

    test("المهام الأربع أُزيلت وحدها، والصباحي حُذف", () => {
      const gone = ["send-morning-report", "sync-outage-tick", "price-sync-monitor", "retry-khalil-audit-notify-failures"];
      assert.deepEqual(psql("select jobname from cron.job order by 1").split("\n").sort(), Object.keys(JOBS).filter((j) => !gone.includes(j)).sort());
      assert.equal(psql("select to_regprocedure('public.send_morning_report()') is null"), "t");
    });
    test("المراقب: مهام الأمين متوقفة وعطلها مغلق خارج نافذة 24 ساعة، وعطل الإداري باقٍ مفتوحاً", () => {
      assert.equal(psql("select string_agg(task_key, ',' order by task_key) from private.project_task_monitors where not enabled"), "expense-entries,khalil-audit,price-sync");
      assert.equal(psql("select count(*) from private.project_task_incidents where task_key = 'expense-entries' and ended_at < now() - interval '24 hours'"), "1");
      assert.equal(psql("select count(*) from private.project_task_incidents where task_key = 'customer-balances' and ended_at is null"), "1");
      assert.equal(psql("select count(*) from private.project_task_monitors where enabled and provider_domain is null"), "0");
    });
    test("سطر cron اليتيم أُغلق والتشغيل الناجح لم يُمس", () => assert.equal(psql("select string_agg(status, ',' order by runid) from cron.job_run_details"), "failed,succeeded"));
    test("وصول تقرير المخزون لا يرسل «تقرير الجرد»", () => {
      psql("insert into public.inventory_reports(source, summary, items) values ('ameen_sql_agent', '{}', '[]')");
      assert.equal(psql("select count(*) from public.telegram_outbox"), "0");
    });

    // ── الذمم ──
    const balances = [
      cust("زبون دولار", { balance: 1250.5, lastPaymentDate: "2026-01-02T00:00:00", lastPaymentAmount: 300 }),
      cust("دين صغير حقيقي", { balance: 0.25 }), cust("فرق تقريب", { balance: 0.004 }), cust("صفر", { balance: 0 }), cust("دائن", { balance: -40 }),
      cust("مورد", { balance: 900, accountClass: "supplier", isSupplier: true }), cust("دفع اليوم", { balance: 70, lastPaymentDate: today, lastPaymentAmount: 5 }),
      syp("ليرة مدين", 721.585, 10062499.757, { lastPaymentDate: "2026-01-03T00:00:00", lastPaymentAmount: 820.189 }),
      syp("ليرة دائن ومعادله موجب", 57.536, -1639047.527), syp("ليرة مدين ومعادله سالب", -1.236, 304444.428), syp("ليرة صفر", 3, 0.3),
      syp("زبون سوري", 14.473, 8112778.328, { customerGuid: "2C7F511B-1cf7-4245-9b9c-973a0cb8c79d" }),
      syp("بسطة", 1212.299, 18769996.415, { customerGuid: "63102e1d-7063-4dcf-abad-37e4f94eb37f" })
    ];
    const insBal = (items, provider = "edari") => psql(`insert into public.inventory_reports(source, summary, items) values ('ameen_customer_balances', ${json({ provider })}, ${json(items)})`);
    insBal(balances);
    psql("select public.send_collection_followups()");
    const coll = out("collection_followup");
    test("التحصيل: المدين الحقيقي وحده، ولو كان سنتات", () => {
      const names = [...coll.matchAll(/الزبون: (.*)/g)].map((m) => m[1]).sort();
      assert.deepEqual(names, ["زبون دولار", "دين صغير حقيقي", "ليرة مدين", "ليرة مدين ومعادله سالب", "بسطة"].sort());
    });
    test("التحصيل: الرصيد بعملة الحساب بلا ضرب بسعر صرف، وآخر دفعة وقيمتها", () => {
      assert.match(coll, /الزبون: ليرة مدين\nالرصيد: 10,062,500 ل\.س\nآخر دفعة: 03-01-2026 — تعادل 820 \$/);
      assert.match(coll, /الزبون: زبون دولار\nالرصيد: 1,250 \$\nآخر دفعة: 02-01-2026 — 300 \$/);
      assert.match(coll, /الزبون: دين صغير حقيقي\nالرصيد: 0\.25 \$\nآخر دفعة: غير مسجلة/);
    });
    test("التحصيل: اسم الأمين القديم أُغلق ولا يُرسل", () => {
      assert.doesNotMatch(coll, /اسم أمين قديم/);
      assert.equal(psql("select status from public.collection_followups where customer_key = 'اسم أمين قديم'"), "resolved");
    });
    test("التحصيل: حساب نقدي عام (بالمعرّف) لا يُرسل، ومتابعته القديمة تُغلق", () => {
      assert.doesNotMatch(coll, /زبون سوري/);
      assert.match(coll, /الزبون: بسطة\nالرصيد: 18,769,996 ل\.س/);
      assert.equal(psql("select status from public.collection_followups where customer_key = 'زبون سوري'"), "resolved");
    });
    test("التحصيل: تقرير أمين أحدث زمنياً لا يُقرأ", () => {
      insBal([cust("من الأمين", { balance: 99999 })], "ameen"); clear();
      psql("select public.send_collection_followups()");
      assert.doesNotMatch(out("collection_followup"), /من الأمين/);
    });
    test("التحصيل: زر «تم التواصل» باقٍ", () => assert.match(psql("select reply_markup from public.telegram_outbox limit 1"), /collect\|done\|/));

    // ── الصناديق ──
    const box = (o) => ({ opening: 0, closing: 0, externalIncoming: 0, externalOutgoing: 0, transferIn: 0, transferOut: 0, amountCurrency: "USD", ...o });
    const movement = {
      provider: "edari", date: today,
      sales: [{ unit: "كرتونة", units: 34.28, billType: "sale:wholesale" }, { unit: "كرتونة", units: 3.72, billType: "sale:retail" }, { unit: "طرد", units: 2, billType: "sale:retail" }, { unit: "كرتونة", units: 9, billType: "return:retail" }],
      payments: [{ customer: "زبون دولار", amount: 7135, currency: "USD", amountOriginal: 7135, notes: "دفعة" }, { customer: "زبون سوري", amount: 4.73, currency: "SYP", amountOriginal: 70000 }],
      cashboxes: [
        box({ name: "صندوق دولار", currency: "USD", opening: 39077, closing: 42527, externalIncoming: 103450, externalOutgoing: 100000 }),
        box({ name: "صندوق سوري", currency: "SYP", opening: 757.71, closing: 2015.53, externalIncoming: 1377.82, transferOut: 120, native: { opening: 0.24, closing: 18730500.24, incoming: 20519500, outgoing: 1789000, currency: "SYP" } }),
        box({ name: "صندوق سوري بلا ليرة", currency: "SYP", opening: 5, closing: 6 })]
    };
    clear();
    psql(`insert into public.daily_movement_reports(report_date, payload) values ('${today}', ${json(movement)})`);
    test("الدفعة الفورية: من الإداري، والليرة بالليرة ومعادلها", () => {
      const m = out("ameen_payment");
      assert.match(m, /دفعات جديدة من الإداري/); assert.doesNotMatch(m, /الأمين/);
      assert.match(m, /زبون سوري — 70,000 ل\.س \(4\.73 \$\)/); assert.match(m, /زبون دولار — 7,135\.00 \$/);
    });
    psql("select public.send_evening_cash_report()");
    const cash = out("evening_cash_report");
    test("الصناديق: صندوق الليرة بأرقامه بالليرة لا بمعادل الدولار", () => {
      assert.match(cash, /صندوق سوري\n• بداية اليوم: 0 ل\.س\n• الوارد \(مع المناقلات\): 20,519,500 ل\.س\n• الصادر \(مع المناقلات\): 1,789,000 ل\.س\n• نهاية الصندوق: 18,730,500 ل\.س/);
      assert.doesNotMatch(cash, /2,015|SYP|757/);
    });
    test("الصناديق: الدولار كما كان، وصندوق ليرة بلا أرقام ⇒ «غير متاح» لا صفر", () => {
      assert.match(cash, /صندوق دولار\n• بداية اليوم: 39,077\.00 \$\n• الوارد من العمل: 103,450\.00 \$\n• الصادر للعمل: 100,000\.00 \$\n• نهاية الصندوق: 42,527\.00 \$/);
      assert.match(cash, /صندوق سوري بلا ليرة\n• ⚠️ رصيد الليرة غير متاح من الإداري/);
      assert.match(cash, /المصدر: الإداري — آخر مزامنة \d\d:\d\d/);
    });

    // ── المسائي ──
    psql(`insert into public.inventory_reports(source, summary, items) values
      ('ameen_daily_profit', ${json({ provider: "edari", report_date: today, net_sales: 13685.4857, sales_bill_count: 20, returns: 0, expenses: 200, expense_entry_count: 1 })}, '[]'),
      ('ameen_customer_movements', ${json({ provider: "edari", lineKinds: "v1" })}, ${json([
        { name: "مورد أول", movements: [{ date: today, lineKind: "purchase", credit: 9950, debit: 0, billGuid: "b1" }, { date: today, lineKind: "purchase", credit: 50, debit: 0, billGuid: "b2" }, { date: "2026-01-01", lineKind: "purchase", credit: 777, debit: 0, billGuid: "b0" }] },
        { name: "مورد ثان", movements: [{ date: today, lineKind: "purchase_return", credit: 0, debit: 120.5, billGuid: "b3" }, { date: today, lineKind: "payment_out", credit: 0, debit: 33, billGuid: "b4" }] }])});
      insert into public.approved_price_items values ('a', 0), ('b', 10), ('c', 500);
      insert into public.price_change_log select 'مادة ' || g, 1, 2 from generate_series(1, 23) g;`);
    clear();
    psql("select public.send_evening_report()");
    const eve = out("evening_report");
    test("المسائي: المبيعات والكمية والمصاريف والدفعات من الإداري", () => {
      assert.match(eve, /الصافي: 13,685\.49 \$ — 20 فاتورة/); assert.match(eve, /📦 الكمية: 38 كرتونة \+ 2 طرد/);
      assert.match(eve, /المصاريف اليوم: 1 حركة — الإجمالي 200\.00 \$/); assert.match(eve, /الدفعات المستلمة اليوم: 2 دفعة — الإجمالي 7,139 \$/);
      assert.match(eve, /1 نافد ⛔ — 1 تحت الحد/); assert.doesNotMatch(eve, /الأمين/);
    });
    test("المسائي: مشتريات اليوم فقط، والمرتجعات منفصلة", () => {
      assert.match(out("evening_report_purchases"), /مورد أول — 10,000\.00 \$ \(2 فواتير\)\n\nالإجمالي: 10,000\.00 \$ — 2 فاتورة/);
      assert.match(out("evening_report_purchase_returns"), /مورد ثان — 120\.50 \$/);
    });
    test("المسائي: 23 تغيير سعر ⇒ رسالتان بلا فقد", () => {
      const p = out("evening_report_prices"); assert.equal(p.split("\n##\n").length, 2); assert.equal((p.match(/•/g) || []).length, 23);
    });

    // ── توقف الإداري ──
    test("الإداري متوقف: لا رقم ولا صفر في أي تقرير، ووقت آخر مزامنة", () => {
      psql("update public.accounting_provider_status set last_sync_at = now() - interval '2 hours'"); clear();
      psql("select public.send_evening_report(); select public.send_evening_cash_report(); select public.send_collection_followups();");
      const all = psql("select string_agg(message, E'\\n') from public.telegram_outbox where event_type <> 'evening_report_prices'");
      assert.doesNotMatch(all, /13,685|10,000|42,527|دفعة — الإجمالي|حركة — الإجمالي|نافد|الزبون:/);
      assert.equal(psql("select count(*) from public.telegram_outbox where message like '%غير متاح%'"), "4");
      assert.match(all, /بيانات الإداري غير محدّثة \(آخر مزامنة ناجحة \d{4}-\d\d-\d\d \d\d:\d\d بتوقيت دمشق\)/);
    });
    test("حالة error تُعدّ توقفاً ولو كان الوقت حديثاً", () => {
      psql("update public.accounting_provider_status set last_sync_at = now(), connection = 'error'"); clear();
      psql("select public.send_evening_cash_report()"); assert.match(out("evening_cash_report"), /غير متاح/);
      psql("update public.accounting_provider_status set connection = 'ok'");
    });
    test("تقادم المخزون: يُدمج فقط بوجود إنذار إداري مفتوح", () => {
      const a = (k) => psql(`select private.sync_outage_absorb_stock_stale('x', ${q(k)})`);
      assert.equal(a("stock-priority:stale:1"), "f");
      psql("update public.accounting_sync_alert_state set stale_alerted_at = now()");
      assert.equal(a("stock-priority:stale:1"), "t"); assert.equal(a("stock-priority:low:1"), "f");
    });

    // ── الهجرة 68: آخر أرقام اليوم مع وقتها ──
    const before68 = state();
    const sendAll = () => { clear(); psql("select public.send_evening_report(); select public.send_evening_cash_report();"); };
    const ALL = "select string_agg(message, E'\\n' order by id) from public.telegram_outbox";
    // «غير حديثة» بتبديل edari_is_fresh لا بطرح ساعتين، كي لا يعبر الاختبار منتصف ليل دمشق.
    const freshDef = psql("select pg_get_functiondef('private.edari_is_fresh(text)'::regprocedure)");
    const syncAt = (expr) => psql(`update public.accounting_provider_status set last_sync_at = ${expr}`);
    const DAY = "((now() at time zone 'Asia/Damascus')::date::timestamp at time zone 'Asia/Damascus')";
    test("68: تُطبَّق على نسخة 64، وإعادة التطبيق مرفوضة", () => { psql(readFileSync(MIG68, "utf8")); psql(readFileSync(MIG68, "utf8"), { fail: true }); });
    test("68: المزامنة حديثة ⇒ التقرير كما كان بلا سطر وقت", () => {
      syncAt("now()"); sendAll();
      assert.equal(out("evening_report"), eve); assert.doesNotMatch(psql(ALL), /⏱/);
    });
    test("68: توقف اليوم ⇒ أرقام اليوم مع سطر الوقت في كل رسالة محاسبية", () => {
      psql("create or replace function private.edari_is_fresh(p_domain text) returns boolean language sql stable security definer set search_path = '' as $$ select false $$");
      syncAt(`${DAY} + interval '1 second'`); sendAll();
      const line = /⏱ أرقام الإداري حتى الساعة 00:00 \(آخر مزامنة ناجحة\)، وما سُجّل بعدها غير ظاهر\./;
      for (const ev of ["evening_report", "evening_report_payments", "evening_report_purchases", "evening_report_purchase_returns", "evening_cash_report"]) assert.match(out(ev), line, ev);
      assert.match(out("evening_report"), /الصافي: 13,685\.49 \$/); assert.match(out("evening_report"), /📦 المخزون: 1 نافد/);
      assert.match(out("evening_cash_report"), /نهاية الصندوق: 42,527\.00 \$/); assert.doesNotMatch(psql(ALL), /غير متاح: |المخزون الآن/);
      assert.doesNotMatch(out("evening_report_prices"), /⏱/);
    });
    test("68: مجال واحد من يوم سابق ⇒ «غير متاح» له وحده", () => {
      psql(`update public.accounting_provider_status set last_sync_at = ${DAY} - interval '1 second' where domain = 'reports_profit'`); sendAll();
      assert.match(out("evening_report"), /مبيعات اليوم: ⚠️ غير متاح/); assert.doesNotMatch(out("evening_report"), /13,685/);
      assert.match(out("evening_report"), /2 دفعة — الإجمالي 7,139/);
    });
    test("68: آخر مزامنة من يوم سابق أو اتصال بخطأ ⇒ لا رقم", () => {
      const none = () => { sendAll(); assert.doesNotMatch(psql(ALL), /13,685|10,000|42,527|دفعة — الإجمالي|نافد|⏱/); assert.match(out("evening_cash_report"), /غير متاح/); };
      syncAt(`${DAY} - interval '1 second'`); none();
      syncAt(`${DAY} + interval '1 second'`); psql("update public.accounting_provider_status set connection = 'error'"); none();
      psql("update public.accounting_provider_status set connection = 'ok'"); syncAt("now()"); psql(freshDef);
    });
    test("68: الأدوات غير متاحة لأدوار العميل", () => assert.equal(psql("select has_function_privilege('authenticated', 'private.edari_day_usable(text)', 'execute') or has_function_privilege('anon', 'private.edari_asof_note(text[])', 'execute')"), "f"));
    test("68: العودة ترجع نسخة 64 حرفياً", () => { psql(readFileSync(RB68, "utf8")); assert.equal(state(), before68); psql(readFileSync(RB68, "utf8"), { fail: true }); });

    test("العودة: التعريفات والصلاحيات والمهام والمراقب والحالات مطابقة لما قبل", () => {
      psql("delete from public.collection_followups where customer_key not in ('اسم أمين قديم', 'زبون دولار', 'زبون سوري')");
      psql(readFileSync(RB, "utf8"));
      assert.equal(state(), before);
      assert.equal(psql("select to_regclass('private.ameen_retirement_snapshot') is null"), "t");
      psql(readFileSync(RB, "utf8"), { fail: true });
    });
    test("بعد العودة: إعادة التطبيق تنجح", () => psql(mig));
  } catch (e) {
    failed += 1; results.push(`  ❌ إعداد Postgres: ${String(e && e.message).split("\n").slice(0, 6).join(" | ")}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

const root = typeof process.getuid === "function" && process.getuid() === 0;
if (!pgBin || root) {
  results.push(`  ${process.env.CI ? "❌" : "⚠️"} ${pgBin ? "initdb يرفض العمل كـroot" : "Postgres غير موجود"} — تُخطّيت فحوص التنفيذ`);
  if (process.env.CI) failed += 1;
} else dbTests();

console.log("check-retire-ameen-reports-sql:\n" + results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ كل فحوص الهجرتين 64 و68 نجحت");
