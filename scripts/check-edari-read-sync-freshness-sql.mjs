#!/usr/bin/env node
// فحص الهجرة المقترحة 47 (حداثة مجالات القراءة المحوّلة إلى الإداري = آخر مزامنة ناجحة) على Postgres مؤقت معزول
// (initdb في مجلد مؤقت، مقبس محلي، بلا شبكة، بلا بيانات إنتاج). المراقب بديل مصغّر يحمل سطر القراءة نفسه الموجود في
// النسخة الحية، ويسجّل آخر وقت حسبه لكل مهمة، فنرى أثر السطر المضاف وحده.
import { readFileSync, mkdtempSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";

const results = [];
let failed = 0;
const test = (name, fn) => {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
};
const apply47 = readFileSync("supabase/proposed/47-edari-read-sync-freshness.sql", "utf8");
const rollback47 = readFileSync("supabase/proposed/47-edari-read-sync-freshness-rollback.sql", "utf8");
const ANCHOR = "select max(created_at) into last_at from public.inventory_reports where source=cfg.report_source;";

test("47 مقترحة: لا تكتب تقارير ولا حالات ولا أوضاع، ولا ترسل لتيليغرام", () => {
  assert.ok(!existsSync("supabase/migrations/20261213130000_edari_read_sync_freshness.sql"));
  const code = apply47.replace(/^\s*--.*$/gm, "");
  assert.doesNotMatch(code, /\b(delete\s+from|update|insert\s+into)\s+public\.(inventory_reports|accounting_provider_status|accounting_provider_modes|daily_movement_reports)\b/i);
  assert.doesNotMatch(code, /notify_telegram|telegram_outbox/);
  assert.doesNotMatch(code, /^\s*drop\s/im, "ملف التطبيق لا يحذف شيئاً");
  assert.ok(code.includes(ANCHOR), "سطر الربط هو سطر النسخة الحية حرفياً");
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
  runDbTests();
}

function runDbTests() {
  const work = mkdtempSync(path.join(existsSync("/tmp") ? "/tmp" : tmpdir(), "readsync-"));
  const data = path.join(work, "data");
  const sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const bin = (b) => path.join(pgBin, b);
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  const run = (b, args) => spawnSync(bin(b), args, { encoding: "utf8", env });
  let started = false;
  let n = 0;
  const sql = (text) => {
    const file = path.join(work, `q${++n}.sql`);
    writeFileSync(file, text);
    const out = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", file]);
    if (out.status !== 0) throw new Error(`psql: ${out.stderr.trim()}`);
    return out.stdout.trim();
  };
  const sqlError = (text) => { try { sql(text); } catch (e) { return e.message; } return null; };
  const jwt = (sub, role) => `\\o /dev/null\nset role authenticated; select set_config('request.jwt.claims', '{"sub":"${sub}","app_metadata":{"role":"${role}"}}', false);\n\\o\n`;
  const STAFF = jwt("00000000-0000-0000-0000-00000000000b", "staff");
  const PLAIN = jwt("00000000-0000-0000-0000-00000000000d", "inventory_counter");
  const monitorDef = () => sql("select pg_get_functiondef('private.monitor_project_tasks()'::regprocedure);");
  const runMonitor = () => { sql("select private.monitor_project_tasks();"); };
  const seen = (task) => sql(`select coalesce(to_char(last_at at time zone 'UTC', 'HH24:MI'), 'null') from private.seen where task_key = '${task}';`);
  try {
    spawnSync("mkdir", ["-p", sock]);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, `initdb: ${r.stderr}`);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, `pg_ctl start: ${r.stderr}`);
    started = true;
    sql(`
      create role anon nologin; create role authenticated nologin; create role service_role nologin;
      grant usage on schema public to anon, authenticated, service_role;
      alter default privileges in schema public grant execute on functions to anon, authenticated, service_role;
      create schema supabase_migrations;
      create table supabase_migrations.schema_migrations (version text primary key, statements text[], name text);
      create schema auth; grant usage on schema auth to anon, authenticated;
      create function auth.jwt() returns jsonb language sql stable as $$ select coalesce(nullif(current_setting('request.jwt.claims', true), ''), '{}')::jsonb $$;
      grant execute on all functions in schema auth to anon, authenticated;
      create function public.is_staff() returns boolean language sql stable as
        $$ select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) in ('owner', 'staff') $$;
      create function public.accounting_invoices_sync_status() returns jsonb language sql stable as $$ select null::jsonb $$;
      create table public.accounting_provider_modes (domain text primary key, primary_provider text not null);
      insert into public.accounting_provider_modes values ('stock', 'edari'), ('receivables', 'edari'), ('supabase_sync', 'edari'),
        ('reports_profit', 'edari'), ('invoices', 'edari'), ('site', 'ameen'), ('telegram', 'edari');
      create table public.accounting_provider_status (domain text not null, provider text not null, connection text not null,
        last_sync_at timestamptz, last_source_txn_at timestamptz, last_error_at timestamptz, last_error text,
        frozen_since timestamptz, diff_count integer, updated_at timestamptz not null default now(), primary key (domain, provider));
      alter table public.accounting_provider_status enable row level security;
      create table public.inventory_reports (id bigserial primary key, source text, created_at timestamptz default now());
      create schema private;
      create table private.project_task_monitors (task_key text primary key, report_source text, max_age_minutes integer,
        enabled boolean default true, source_table text default 'inventory_reports');
      insert into private.project_task_monitors (task_key, report_source, max_age_minutes) values
        ('ameen-main', 'ameen_sql_agent', 10), ('customer-balances', 'ameen_customer_balances', 10),
        ('customer-movements', 'ameen_customer_movements', 30), ('daily-profit', 'ameen_daily_profit', 15),
        ('customer-invoices', 'ameen_customer_invoices', 90), ('invoice-series', 'ameen_invoice_series', 30);
      insert into private.project_task_monitors (task_key, report_source, max_age_minutes, source_table) values
        ('expense-entries', 'expense_entries', 90, 'expense_entries');
      create table private.seen (task_key text primary key, last_at timestamptz);
      create function private.monitor_project_tasks()
       returns void language plpgsql security definer set search_path to 'private', 'public', 'pg_temp'
      as $f$
      declare cfg record; last_at timestamptz;
      begin
       for cfg in select * from private.project_task_monitors where enabled order by task_key loop
        if cfg.source_table = 'inventory_reports' then
         ${ANCHOR}
        else
         last_at:=null;
        end if;
        insert into private.seen values (cfg.task_key, last_at) on conflict (task_key) do update set last_at = excluded.last_at;
       end loop;
      end;
      $f$;
      insert into public.inventory_reports (source, created_at) values
        ('ameen_sql_agent', '2026-12-13T11:59:26Z'), ('ameen_customer_balances', '2026-12-13T11:59:28Z'),
        ('ameen_daily_profit', '2026-12-13T11:59:31Z'), ('ameen_invoice_series', '2026-12-13T12:08:34Z');
      insert into public.accounting_provider_status (domain, provider, connection, last_sync_at) values
        ('stock', 'edari', 'ok', now() - interval '1 minute'), ('receivables', 'edari', 'ok', now() - interval '1 minute'),
        ('reports_profit', 'edari', 'error', now() - interval '1 minute'), ('stock', 'ameen', 'ok', now()),
        ('telegram', 'edari', 'ok', now());
    `);
    const before = monitorDef();
    runMonitor();
    const oldStock = seen("ameen-main");

    test("قبل 47: المراقب يقرأ وقت التقرير وحده", () => {
      assert.equal(oldStock, "11:59");
    });

    sql(apply47);
    test("بعد 47: الإصدار مسجّل، أربعة أسطر مضافة بعد سطر القراءة وحده، وإعادة التطبيق يرفضها الحارس", () => {
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213130000';"), "1");
      const after = monitorDef();
      assert.equal(after.split("\n").length, before.split("\n").length + 4);
      assert.ok(after.indexOf(ANCHOR) < after.indexOf("cfg.provider_domain"));
      assert.match(sqlError(apply47) || "", /already registered|already exists/);
    });
    test("الربط: خمس مهام بمجالاتها، والبقية بلا مجال", () => {
      assert.equal(sql("select string_agg(task_key || '=' || coalesce(provider_domain, '-'), ',' order by task_key) from private.project_task_monitors;"),
        "ameen-main=stock,customer-balances=receivables,customer-invoices=invoices,customer-movements=receivables,daily-profit=reports_profit,expense-entries=-,invoice-series=-");
    });
    test("المراقب: مجال على الإداري بحالة ok ⇒ آخر مزامنة ناجحة؛ error أو بلا حالة أو بلا مجال ⇒ وقت التقرير كما كان", () => {
      runMonitor();
      const now = sql("select to_char((now() - interval '1 minute') at time zone 'UTC', 'HH24:MI');");
      assert.equal(seen("ameen-main"), now, "stock على الإداري وحالته ok");
      assert.equal(seen("customer-balances"), now);
      assert.equal(seen("daily-profit"), "11:59", "حالة error لا تشهد لشيء");
      assert.equal(seen("customer-movements"), now, "receivables على الإداري (لا تقرير بعد ⇒ آخر مزامنة)");
      assert.equal(seen("invoice-series"), "12:08", "مهمة بلا مجال: كما كانت");
      assert.equal(seen("customer-invoices"), "null", "لا تقرير ولا حالة ⇒ null كما كان");
      assert.equal(seen("expense-entries"), "null", "الجداول المخصّصة لا تُمس");
    });
    test("المراقب: المجال يعود إلى الأمين ⇒ حالة الإداري تُهمل؛ وقت في المستقبل يُهمل", () => {
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'stock';");
      runMonitor();
      assert.equal(seen("ameen-main"), "11:59");
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'stock';");
      sql("update public.accounting_provider_status set last_sync_at = now() + interval '1 hour' where domain = 'receivables';");
      runMonitor();
      assert.equal(seen("customer-balances"), "11:59");
      sql("update public.accounting_provider_status set last_sync_at = now() - interval '1 minute' where domain = 'receivables';");
      sql("update public.accounting_provider_status set last_sync_at = '2026-12-13T09:00:00Z' where domain = 'stock' and provider = 'edari';");
      runMonitor();
      assert.equal(seen("ameen-main"), "11:59", "مزامنة أقدم من التقرير لا تؤخّره");
    });
    test("مؤشر القراءة: الموظف يرى مجالات الإداري وحدها، غير الموظف null، وanon وservice_role لا ينفّذان", () => {
      const v = JSON.parse(sql(`${STAFF}select public.accounting_read_sync_status();`));
      assert.deepEqual(Object.keys(v).sort(), ["receivables", "reports_profit", "stock"]);
      assert.equal(v.stock.provider, "edari");
      assert.equal(v.reports_profit.connection, "error");
      assert.ok(v.stock.lastSyncAt);
      assert.ok(!("telegram" in v), "المُصدِرات خارج القائمة");
      assert.equal(sql(`${PLAIN}select coalesce(public.accounting_read_sync_status()::text, 'NULL');`), "NULL");
      assert.match(sqlError("set role anon; select public.accounting_read_sync_status();") || "", /permission denied/);
      assert.match(sqlError("set role service_role; select public.accounting_read_sync_status();") || "", /permission denied/);
      sql("update public.accounting_provider_modes set primary_provider = 'ameen' where domain = 'stock';");
      assert.ok(!("stock" in JSON.parse(sql(`${STAFF}select public.accounting_read_sync_status();`))), "مجال على الأمين لا يظهر");
      sql("update public.accounting_provider_modes set primary_provider = 'edari' where domain = 'stock';");
    });
    test("التراجع يعيد نص المراقب حرفياً ويحذف الدالة والعمود والإصدار، ويرفض الجلسة المشتركة", () => {
      assert.match(sqlError(apply47 + "\n" + rollback47) || "", /already registered|already exists/);
      const statuses = sql("select count(*) from public.accounting_provider_status;");
      sql(rollback47);
      assert.equal(monitorDef(), before, "نص المراقب حرفياً");
      assert.equal(sql("select count(*) from pg_proc where proname = 'accounting_read_sync_status';"), "0");
      assert.equal(sql("select count(*) from information_schema.columns where table_name = 'project_task_monitors' and column_name = 'provider_domain';"), "0");
      assert.equal(sql("select count(*) from supabase_migrations.schema_migrations where version = '20261213130000';"), "0");
      assert.equal(sql("select count(*) from public.accounting_provider_status;"), statuses);
      assert.match(sqlError(rollback47) || "", /not applied/);
      assert.match(sqlError(rollback47 + "\n" + apply47) || "", /not applied|rollback ran in this same session/);
      runMonitor();
      assert.equal(seen("ameen-main"), "11:59", "السلوك القديم بعد التراجع");
    });
  } catch (error) {
    failed += 1;
    results.push(`  ❌ تهيئة Postgres/التنفيذ: ${error && error.message}`);
  } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "-w", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-edari-read-sync-freshness-sql:");
console.log(results.join("\n"));
if (failed > 0) {
  console.error(`check-edari-read-sync-freshness-sql: فشل ${failed}`);
  process.exit(1);
}
console.log("check-edari-read-sync-freshness-sql: OK");
