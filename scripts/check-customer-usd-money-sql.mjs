#!/usr/bin/env node
// فحص الهجرة المقترحة 59 (مبالغ الزبائن بالدولار بلا كسور في تقارير تيليغرام المجدولة) على Postgres مؤقت معزول:
// initdb في مجلد مؤقت، مقبس محلي، بلا شبكة وبلا بيانات إنتاج (كل الأسماء والمبالغ وهمية).
//
// - tg_notify_credit_risk: جسمه نسخة حرفية من الإنتاج (scripts/fixtures/tg-notify-credit-risk-prosrc-a49cedfb.txt،
//   md5 = البصمة المثبّتة في 59)، فتُختبر الرقع على النص الحقيقي نفسه.
// - send_morning_report/send_evening_report: أجسام مصغّرة تحمل المراسي نفسها في سياقها (حلقة المدينين وحلقة الدفعات)،
//   وتُستبدل بصمتاهما في نص الهجرة ببصمتي هذه الأجسام. مطابقة المراسي على الإنتاج تُفحص بـSELECT للقراءة فقط
//   (docs/ai/topics/customer-usd-whole.md).
// يتحقق: الدوال المساعدة على المتجهات الذهبية نفسها لمحرك JS، التطبيق والرسائل الناتجة، عدم مسّ الليرة والموردين،
// حارس البصمة وحارس عدد المراسي (رفض بلا أي تغيير)، والعودة إلى الأجسام الأصلية بايتاً ببايت.
import { readFileSync, mkdirSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createHash } from "node:crypto";

const require = createRequire(import.meta.url);
const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${String(e && e.message).split("\n").slice(0, 8).join("\n     ")}`); }
};

const MIG = "supabase/proposed/59-customer-usd-whole-telegram.sql";
const RB = "supabase/proposed/59-customer-usd-whole-telegram-rollback.sql";
const CREDIT_SRC = readFileSync("scripts/fixtures/tg-notify-credit-risk-prosrc-a49cedfb.txt", "utf8");
const MORNING_PIN = "f82cfebba3ef6627b87c1770943ee224";
const EVENING_PIN = "55e0ea2829ae695fe1f5f545235f90ca";
const CREDIT_PIN = "a49cedfbe21473267c78370b2ec6fb87";
const money = require("../tools/ameen-autoprint/customer-usd-money.js").load();

// المتجهات الذهبية المشتركة مع محرك JS (scripts/check-customer-usd-money.mjs).
const VECTORS = [
  ["0", "0"], ["0.98", "0"], ["-0.5", "0"], ["-0.999", "0"], ["1", "1"], ["1.999", "1"], ["-1.999", "-1"],
  ["1234.99", "1,234"], ["-1234.99", "-1,234"], ["7300.998", "7,300"], ["204817.99", "204,817"],
  ["99.99999999997", "100"], ["1000000", "1,000,000"], ["-12345678.5", "-12,345,678"]
];

test("59: مقترح غير مطبَّق، بلا جدولة ولا كتابة بيانات ولا drop table، والعودة موجودة", () => {
  assert.ok(existsSync(RB));
  const raw = readFileSync(MIG, "utf8");
  assert.match(raw, /\*\*مقترح، غير مطبَّق\*\*/);
  const code = raw.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /cron\.schedule|cron\.unschedule/i);
  assert.doesNotMatch(code, /^\s*(drop|truncate)\s+(table|schema)\s/im);
  assert.doesNotMatch(code, /\b(update|delete\s+from)\s+public\./i);
  assert.ok(!readdirSync("supabase/migrations").some((f) => /customer_usd_whole/.test(f)), "لا نسخة في migrations");
});

test("59: الرقع في الهجرة والعودة متطابقة حرفياً (نفس الجدول)", () => {
  const rows = (f) => readFileSync(f, "utf8").match(/insert into ozk59_patches values[\s\S]*?\);\n/)[0];
  assert.equal(rows(MIG), rows(RB));
});

test("المحرك JS يعطي المتجهات الذهبية نفسها (مرجع دالة SQL)", () => {
  for (const [v, want] of VECTORS) assert.equal(money.format(Number(v)), want, v);
});

test("نسخة tg_notify_credit_risk في الاختبار = بصمة الإنتاج المثبّتة", () => {
  // البصمة داخل Node (لا md5sum: غير موجود على Windows).
  assert.equal(createHash("md5").update(CREDIT_SRC, "utf8").digest("hex"), CREDIT_PIN);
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

// أجسام مصغّرة لتقريرَي الصباح والمساء: نفس المراسي حرفياً وفي السياق نفسه (القسم الأول + حلقة التفاصيل).
const MORNING_SRC = `
declare
  bal_report record;
  total_debt numeric := 0;
  debtor_count int := 0;
  msg text := '';
  today text := '2026-12-19';
  r record;
  chunk_no int := 0;
  chunk_lines text := '';
  line_no int := 0;
begin
  select summary, items, created_at into bal_report
  from public.inventory_reports
  where source = 'ameen_customer_balances'
  order by created_at desc limit 1;

  select coalesce(sum(bal) filter (where bal > 0), 0), count(*) filter (where bal > 0)
  into total_debt, debtor_count
  from (select coalesce(nullif(e->>'balance','')::numeric, 0) as bal from jsonb_array_elements(bal_report.items) e) t;

  msg := '💳 الديون: ' || debtor_count || ' زبون مدين — الإجمالي ' || to_char(total_debt, 'FM999,999,990.00') || ' $';
  perform public.notify_telegram('morning_report', msg, 'morning:' || today, 720);

  if bal_report.items is not null and jsonb_typeof(bal_report.items) = 'array' then
    for r in
      select
        row_number() over (order by bal desc) as rn,
        name, bal, last_pay_date, last_pay_amt
      from (
        select
          e->>'name' as name,
          coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
          e->'recentPayments'->0->>'date' as last_pay_date,
          nullif(e->'recentPayments'->0->>'amount','')::numeric as last_pay_amt
        from jsonb_array_elements(bal_report.items) e
        where coalesce(nullif(e->>'balance','')::numeric, 0) > 0
      ) x
      order by bal desc
    loop
      chunk_lines := chunk_lines || r.rn || '. ' || coalesce(r.name, 'غير معروف')
          || ' — الرصيد: ' || to_char(r.bal, 'FM999,999,990.00') || ' $'
          || ' — آخر دفعة: ' || coalesce(to_char(r.last_pay_amt, 'FM999,999,990.00'), '—') || chr(10);
    end loop;
    perform public.notify_telegram('morning_debtors', chunk_lines, 'morning-debtors:' || today, 720);
  end if;
end;
`;

const EVENING_SRC = `
declare
  bal_report record;
  cnt int := 0;
  total_amt numeric := 0;
  msg text := '';
  today text := '2026-12-19';
  r record;
  chunk_lines text := '';
begin
  select summary, items into bal_report
  from public.inventory_reports
  where source = 'ameen_customer_balances'
  order by created_at desc limit 1;

  select count(*), coalesce(sum(amt),0) into cnt, total_amt
  from (
    select nullif(p->>'amount','')::numeric as amt
    from jsonb_array_elements(bal_report.items) e,
         jsonb_array_elements(coalesce(e->'recentPayments', '[]'::jsonb)) p
    where coalesce((e->>'isSupplier')::boolean, false) = false
  ) t;
  msg := '💵 الدفعات: ' || cnt || ' دفعة — الإجمالي ' || to_char(total_amt, 'FM999,999,990.00') || ' $';
  perform public.notify_telegram('evening_report', msg, 'evening:' || today, 720);

  for r in
    select name, amt, notes
    from (
      select e->>'name' as name,
             nullif(p->>'amount','')::numeric as amt,
             nullif(p->>'notes', '') as notes
      from jsonb_array_elements(bal_report.items) e,
           jsonb_array_elements(coalesce(e->'recentPayments', '[]'::jsonb)) p
      where coalesce((e->>'isSupplier')::boolean, false) = false
    ) x
    order by amt desc nulls last
  loop
    chunk_lines := chunk_lines || '• ' || coalesce(r.name, 'غير محدد')
        || ' — ' || coalesce(to_char(r.amt, 'FM999,999,990.00'), '—') || ' $' || chr(10);
  end loop;
  perform public.notify_telegram('evening_payments', chunk_lines, 'evening-payments:' || today, 720);
end;
`;

const dollarQuote = (tag, s) => { assert.ok(!s.includes(`$${tag}$`)); return `$${tag}$${s}$${tag}$`; };

const STUB = `
create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
create schema supabase_migrations;
create table supabase_migrations.schema_migrations (version text primary key, name text, statements text[]);
grant usage on schema public to anon, authenticated, service_role;
create table public.inventory_reports (id bigserial primary key, source text, summary jsonb, items jsonb, created_at timestamptz default now());
grant select, insert on public.inventory_reports to authenticated;
grant usage on sequence public.inventory_reports_id_seq to authenticated;
create table public.tg_out (id bigserial primary key, event_type text, body text, dedupe_key text);
create function public.notify_telegram(p_event text, p_text text, p_key text, p_minutes int) returns void
  language sql security definer set search_path = public as $$ insert into public.tg_out (event_type, body, dedupe_key) values (p_event, p_text, p_key) $$;
revoke all on function public.notify_telegram(text, text, text, int) from public;
create function public.send_morning_report() returns void language plpgsql security definer set search_path = public as ${dollarQuote("m", MORNING_SRC)};
create function public.send_evening_report() returns void language plpgsql security definer set search_path = public as ${dollarQuote("v", EVENING_SRC)};
create function public.tg_notify_credit_risk() returns trigger language plpgsql security definer set search_path = public as ${dollarQuote("c", CREDIT_SRC)};
create trigger trg_credit_risk after insert on public.inventory_reports for each row execute function public.tg_notify_credit_risk();
`;

// تقرير أرصدة وهمي بالكامل: زبائن دولار (مدين/دائن/كسر دون الدولار)، زبون ليرة، مورد.
const ITEMS = [
  { name: "زبون تجريبي ألف", balance: 1234.99, creditLimit: 1000.5, accountClass: "customer", recentPayments: [{ date: "2026-12-19", amount: 250.75 }] },
  { name: "زبون تجريبي باء", balance: 905.4, creditLimit: 1000, accountClass: "customer", recentPayments: [{ date: "2026-12-19", amount: 0.98 }] },
  { name: "زبون تجريبي جيم", balance: 0.984, accountClass: "customer" },
  { name: "زبون تجريبي دال", balance: -12.75, accountClass: "customer", recentPayments: [{ date: "2026-12-19", amount: 99.5 }] },
  { name: "زبون ليرة تجريبي", balance: 2000.55, creditLimit: 1500.25, accountClass: "customer", accountCurrencyIsBase: false, recentPayments: [{ date: "2026-12-19", amount: 10.25 }] },
  { name: "مورد تجريبي", balance: 777.77, isSupplier: true, accountClass: "supplier", recentPayments: [{ date: "2026-12-19", amount: 55.55 }] }
];

function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "usd-whole-sql-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const run = (b, args, opts = {}) => spawnSync(bin(b), args, { encoding: "utf8", ...opts });
  const readLog = () => { try { return readFileSync(path.join(work, "log"), "utf8"); } catch { return ""; } };
  let started = false;
  try {
    const init = run("initdb", ["-D", data, "-U", "postgres", "-A", "trust", "--no-sync", "-E", "UTF8", "--locale=C"]);
    assert.equal(init.status, 0, init.stderr);
    mkdirSync(sock, { recursive: true });
    const st = run("pg_ctl", ["-D", data, "-o", `-k ${sock} -p ${port} -c listen_addresses='' -c fsync=off`, "-w", "-l", path.join(work, "log"), "start"]);
    assert.equal(st.status, 0, st.stderr + readLog());
    started = true;
    const psql = (sql, { role = null, expectError = false } = {}) => {
      const r = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-X", "-q", "-At", "-c", `${role ? `set role ${role};` : ""}\n${sql}`]);
      if (expectError) { assert.notEqual(r.status, 0, `كان يُتوقع خطأ:\n${sql.slice(0, 200)}`); return r.stderr; }
      assert.equal(r.status, 0, `${r.stderr}\n${sql.slice(0, 300)}`);
      return r.stdout.trim();
    };
    const psqlText = (text, { expectError = false } = {}) => {
      const f = path.join(work, `m-${Math.random().toString(36).slice(2)}.sql`);
      writeFileSync(f, text);
      const r = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-v", "ON_ERROR_STOP=1", "-X", "-q", "-f", f]);
      if (expectError) { assert.notEqual(r.status, 0, "كان يجب أن يُرفض"); return r.stderr; }
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    };
    const srcMd5 = (fn) => psql(`select md5(prosrc) from pg_proc where oid = '${fn}'::regprocedure`);

    psql(STUB);
    const pins = { morning: srcMd5("public.send_morning_report()"), evening: srcMd5("public.send_evening_report()") };
    const localize = (text) => text.split(MORNING_PIN).join(pins.morning).split(EVENING_PIN).join(pins.evening);
    const MIG_SQL = localize(readFileSync(MIG, "utf8"));
    const RB_SQL = localize(readFileSync(RB, "utf8"));
    const insertReport = (items, role = "authenticated") => psql(
      `insert into public.inventory_reports (source, summary, items) values ('ameen_customer_balances', '{}'::jsonb, '${JSON.stringify(items).replace(/'/g, "''")}'::jsonb)`, { role });
    const outbox = () => psql("select string_agg(body, E'\\n#\\n' order by id) from public.tg_out");
    const runAll = () => {
      psql("truncate public.tg_out; delete from public.inventory_reports;");
      insertReport(ITEMS);
      psql("select public.send_morning_report(); select public.send_evening_report();");
      return outbox();
    };

    test("قبل 59: البصمة الحية لـtg_notify_credit_risk = المثبّتة", () => assert.equal(srcMd5("public.tg_notify_credit_risk()"), CREDIT_PIN));
    const before = runAll();
    const originals = {
      morning: psql("select prosrc from pg_proc where oid = 'public.send_morning_report()'::regprocedure"),
      credit: psql("select prosrc from pg_proc where oid = 'public.tg_notify_credit_risk()'::regprocedure")
    };
    // خط الأساس الحي: to_char بصيغة «.##» يقرّب لأعلى (1234.99 ⇒ 1,235) — مُثبت على الإنتاج 2026-12-19؛ 59 يجعله حذفاً للكسر.
    test("قبل 59: خط الأساس (التنبيه يقرّب لأعلى، والتقارير بكسور)", () => {
      assert.match(before, /الرصيد: 1,235 \/ الحد: 1,001/);
      assert.match(before, /زبون مدين — الإجمالي 4,919\.69 \$/);
      assert.match(before, /دفعة — الإجمالي 361\.48 \$/);
    });

    test("59: مرساة غائبة ⇒ رفض كامل بلا أي تغيير", () => {
      const broken = MIG_SQL.replace("$o$select name, amt, notes$o$", "$o$select name, amt, notes, missing_anchor$o$");
      assert.match(psqlText(broken, { expectError: true }), /patch 7 .* found 0 time/);
      assert.equal(psql("select count(*) from supabase_migrations.schema_migrations where version = '20261219160000'"), "0");
      assert.equal(psql("select to_regprocedure('public.ozk_fmt_customer_usd(numeric)') is null"), "t");
      assert.equal(srcMd5("public.tg_notify_credit_risk()"), CREDIT_PIN);
    });

    test("59: جسم دالة تغيّر بعد المراجعة ⇒ رفض (بصمة md5) بلا تغيير", () => {
      const wrong = MIG_SQL.split(CREDIT_PIN).join("00000000000000000000000000000000");
      assert.match(psqlText(wrong, { expectError: true }), /changed since 2026-12-19/);
      assert.equal(psql("select to_regprocedure('public.ozk_fmt_customer_usd(numeric)') is null"), "t");
      assert.equal(srcMd5("public.send_morning_report()"), pins.morning);
    });

    test("59: تُطبَّق على النسخة المثبّتة وتسجّل نسختها", () => {
      psqlText(MIG_SQL);
      assert.equal(psql("select count(*) from supabase_migrations.schema_migrations where version = '20261219160000'"), "1");
    });
    test("59: إعادة التطبيق مرفوضة (حارس النسخة)", () => { psqlText(MIG_SQL, { expectError: true }); });

    test("ozk_fmt_customer_usd = المحرك JS على كل المتجهات الذهبية", () => {
      for (const [v, want] of VECTORS) assert.equal(psql(`select public.ozk_fmt_customer_usd(${v}::numeric)`), want, v);
      assert.equal(psql("select public.ozk_fmt_customer_usd(null) is null"), "t");
    });
    test("ozk_customer_usd_applies: زبون دولار فقط (لا ليرة، لا مورد)", () => {
      const cases = [
        [{ accountClass: "customer" }, "t"], [{}, "t"], [{ accountClass: "customer", accountCurrencyIsBase: false }, "f"],
        [{ accountClass: "supplier" }, "f"], [{ isSupplier: true }, "f"], [{ accountClass: "customer", accountCurrencyIsBase: true }, "t"]
      ];
      for (const [e, want] of cases) assert.equal(psql(`select public.ozk_customer_usd_applies('${JSON.stringify(e)}'::jsonb)`), want, JSON.stringify(e));
    });
    test("ozk_fmt_customer_usd_if: لا ينطبق ⇒ الصيغة القديمة حرفياً", () => {
      assert.equal(psql("select public.ozk_fmt_customer_usd_if(false, 2000.55, 'FM999,999,990.00')"), "2,000.55");
      assert.equal(psql("select public.ozk_fmt_customer_usd_if(true, 2000.55, 'FM999,999,990.00')"), "2,000");
    });
    test("الدوال المساعدة غير ممنوحة لـanon/authenticated", () => {
      for (const role of ["anon", "authenticated"]) {
        psql("select public.ozk_fmt_customer_usd(1)", { role, expectError: true });
      }
    });

    const after = runAll();
    test("بعد 59: تنبيه الحد بلا كسور، وتنبيه زبون الليرة كما كان", () => {
      assert.match(after, /الزبون: زبون تجريبي ألف\nالرصيد: 1,234 \/ الحد: 1,000\n/);
      assert.match(after, /الزبون: زبون تجريبي باء\nالرصيد: 905 \/ الحد: 1,000\n?/);
      assert.match(after, /الزبون: زبون ليرة تجريبي\nالرصيد: 2,001 \/ الحد: 1,500/);
    });
    test("بعد 59: التنبيه يعمل حين يُدرج التقرير دور authenticated (الدالة security definer)", () => {
      assert.ok((after.match(/تجاوز حد الائتمان/g) || []).length >= 2);
    });
    test("بعد 59: التقرير الصباحي — الإجمالي والرصيد وآخر دفعة بلا كسور للدولار، والليرة كما كانت", () => {
      assert.match(after, /زبون مدين — الإجمالي 4,919 \$/);
      assert.match(after, /زبون تجريبي ألف — الرصيد: 1,234 \$ — آخر دفعة: 250/);
      assert.match(after, /زبون تجريبي جيم — الرصيد: 0 \$ — آخر دفعة: —/);
      assert.match(after, /زبون ليرة تجريبي — الرصيد: 2,000\.55 \$ — آخر دفعة: 10\.25/);
      assert.doesNotMatch(after.split("#").filter((s) => /تجريبي ألف — الرصيد/.test(s)).join(""), /1,234\.99/);
    });
    test("بعد 59: التقرير المسائي — الإجمالي وكل دفعة زبون دولار بلا كسور، الليرة كما كانت، المورد مستثنى", () => {
      assert.match(after, /دفعة — الإجمالي 361 \$/);
      assert.match(after, /• زبون تجريبي ألف — 250 \$/);
      assert.match(after, /• زبون تجريبي باء — 0 \$/);
      assert.match(after, /• زبون ليرة تجريبي — 10\.25 \$/);
      const payments = psql("select body from public.tg_out where event_type = 'evening_payments'");
      assert.doesNotMatch(payments, /مورد تجريبي/);
    });
    test("بعد 59: مفاتيح منع التكرار وأنواع الأحداث لم تتغيّر", () => {
      const k = psql("select string_agg(event_type || '|' || dedupe_key, ',' order by id) from public.tg_out");
      assert.match(k, /credit_over\|creditover:زبون تجريبي ألف/);
      assert.match(k, /morning_report\|morning:2026-12-19/);
      assert.match(k, /evening_report\|evening:2026-12-19/);
    });

    test("العودة: الأجسام الثلاثة ترجع بايتاً ببايت وتُحذف الدوال المساعدة والتسجيل", () => {
      psqlText(RB_SQL);
      assert.equal(srcMd5("public.tg_notify_credit_risk()"), CREDIT_PIN);
      assert.equal(srcMd5("public.send_morning_report()"), pins.morning);
      assert.equal(srcMd5("public.send_evening_report()"), pins.evening);
      assert.equal(psql("select prosrc from pg_proc where oid = 'public.send_morning_report()'::regprocedure"), originals.morning);
      assert.equal(psql("select prosrc from pg_proc where oid = 'public.tg_notify_credit_risk()'::regprocedure"), originals.credit);
      assert.equal(psql("select count(*) from pg_proc where proname like 'ozk\\_%customer\\_usd%'"), "0");
      assert.equal(psql("select count(*) from supabase_migrations.schema_migrations where version = '20261219160000'"), "0");
    });
    test("بعد العودة: الرسائل مطابقة لخط الأساس حرفياً", () => { assert.equal(runAll(), before); });
    test("العودة بلا تطبيق مسبق مرفوضة (حارس)", () => { psqlText(RB_SQL, { expectError: true }); });
  } catch (e) {
    failed += 1;
    results.push(`  ❌ إعداد Postgres: ${String(e && e.message).split("\n").slice(0, 6).join(" | ")}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

if (!pgBin) {
  if (process.env.CI) { results.push("  ❌ Postgres غير موجود على CI"); failed += 1; }
  else results.push("  ⚠️ Postgres غير موجود محلياً — تُخطّيت فحوص التنفيذ");
} else if (typeof process.getuid === "function" && process.getuid() === 0) {
  if (process.env.CI) { results.push("  ❌ initdb لا يعمل كـroot على CI"); failed += 1; }
  else results.push("  ⚠️ initdb يرفض العمل كـroot — شغّل الفحص بمستخدم عادي لتنفيذ فحوص Postgres");
} else {
  runDbTests();
}

console.log("check-customer-usd-money-sql:");
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ كل فحوص الهجرة 59 (مبالغ الزبائن بالدولار بلا كسور) نجحت");
